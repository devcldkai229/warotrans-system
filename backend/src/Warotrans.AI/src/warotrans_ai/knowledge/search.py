"""Hybrid knowledge search.

Three rankings are fused with Reciprocal Rank Fusion (RRF, k=60):
1. exact keys   — a reason code, config key or event type named in the query (`semantic-reject-fingerprint`,
                  `Traffic:LookaheadCells`) finds its card first; embeddings blur such identifiers;
2. lexical      — Postgres full-text (pgvector store) or BM25 in memory (fallback);
3. semantic     — pgvector cosine distance over OpenAI embeddings (only with the store and an embedder).
The in-memory index needs no database, no network and no model: offline tests and a down database still work.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass

from rank_bm25 import BM25Okapi

from warotrans_ai.knowledge.cards import Card

RRF_K = 60
_TOKEN = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_\-.:/]*")


def tokens(text: str) -> list[str]:
    out = []
    for t in _TOKEN.findall(text):
        t = t.lower().strip(".:/-")
        if not t:
            continue
        out.append(t)
        if any(c in t for c in "-.:_/"):           # "reconcile-robot" also matches "reconcile" and "robot"
            out += [p for p in re.split(r"[-.:_/]+", t) if p]
    return out


def norm_key(key: str) -> str:
    return key.strip().lower().replace("__", ":")


@dataclass
class Hit:
    card: Card
    score: float
    via: list[str]

    def render(self, max_chars: int = 1400) -> str:
        body = self.card.body if len(self.card.body) <= max_chars else self.card.body[:max_chars] + " …"
        src = f"\nsources: {', '.join(self.card.sources[:4])}" if self.card.sources else ""
        return f"[knowledge:{self.card.id}] {self.card.title}\n{body}{src}"


def rrf(rankings: dict[str, list[str]], k: int = RRF_K) -> list[tuple[str, float, list[str]]]:
    scores: dict[str, float] = {}
    via: dict[str, list[str]] = {}
    for name, ids in rankings.items():
        for rank, cid in enumerate(ids):
            scores[cid] = scores.get(cid, 0.0) + 1.0 / (k + rank + 1)
            via.setdefault(cid, []).append(name)
    return sorted(((cid, s, via[cid]) for cid, s in scores.items()), key=lambda x: -x[1])


def exact_key_ranking(cards: Iterable[Card], query: str) -> list[str]:
    """Cards one of whose keys appears in the query (longest keys first: the most specific match)."""
    q = query.lower()
    qtokens = set(tokens(query))
    found: list[tuple[int, str]] = []
    for c in cards:
        best = 0
        for key in c.keys:
            k = norm_key(key)
            if len(k) < 3:
                continue
            hit = (k in qtokens) if re.fullmatch(r"[a-z0-9]+", k) else (k in q)
            if hit:
                best = max(best, len(k))
        if best:
            found.append((best, c.id))
    return [cid for _, cid in sorted(found, key=lambda x: -x[0])]


class LexicalIndex:
    """In-memory BM25 + exact keys over all cards."""

    def __init__(self, cards: list[Card]) -> None:
        self.cards = cards
        self.by_id = {c.id: c for c in cards}
        self._bm25 = BM25Okapi([tokens(c.text()) for c in cards]) if cards else None

    def bm25_ranking(self, query: str, limit: int = 20) -> list[str]:
        if not self._bm25:
            return []
        scores = self._bm25.get_scores(tokens(query))
        ranked = sorted(zip(self.cards, scores, strict=True), key=lambda p: -p[1])
        return [c.id for c, s in ranked[:limit] if s > 0]

    def search(self, query: str, k: int = 4, curated_boost: bool = True) -> list[Hit]:
        rankings = {"keys": exact_key_ranking(self.cards, query), "bm25": self.bm25_ranking(query)}
        return fuse(rankings, self.by_id, k, curated_boost)


def fuse(rankings: dict[str, list[str]], by_id: dict[str, Card], k: int, curated_boost: bool = True) -> list[Hit]:
    fused = rrf(rankings)
    hits = []
    for cid, score, via in fused:
        card = by_id.get(cid)
        if card is None:
            continue
        # Curated cards explain; generated ones locate. On a tie the explanation is more useful.
        hits.append(Hit(card, score * (1.15 if curated_boost and card.origin == "curated" else 1.0), via))
    hits.sort(key=lambda h: -h.score)
    return hits[:k]
