"""pgvector store of the knowledge cards (container warotrans-ai-knowledge, schema `kb`).

One row per card: keys (exact lookup), a generated tsvector (full-text) and the embedding (cosine). Re-importing is
idempotent: a card whose text did not change keeps its embedding, so only new or changed cards are embedded.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from typing import Any

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine

from warotrans_ai.knowledge.cards import Card
from warotrans_ai.knowledge.search import Hit, exact_key_ranking, fuse

DIM = 1536

DDL = [
    "CREATE EXTENSION IF NOT EXISTS vector",
    "CREATE SCHEMA IF NOT EXISTS kb",
    f"""CREATE TABLE IF NOT EXISTS kb.cards (
        id text PRIMARY KEY,
        title text NOT NULL,
        kind text NOT NULL,
        subsystem text NOT NULL,
        keys text[] NOT NULL,
        keys_text text NOT NULL,
        body text NOT NULL,
        sources jsonb NOT NULL,
        origin text NOT NULL,
        content_sha text NOT NULL,
        embedding_model text,
        embedding vector({DIM}),
        tsv tsvector GENERATED ALWAYS AS (
            setweight(to_tsvector('simple'::regconfig, coalesce(title, '')), 'A') ||
            setweight(to_tsvector('simple'::regconfig, coalesce(keys_text, '')), 'A') ||
            setweight(to_tsvector('english'::regconfig, coalesce(body, '')), 'B')) STORED,
        updated_at timestamptz NOT NULL DEFAULT now())""",
    "CREATE INDEX IF NOT EXISTS cards_tsv ON kb.cards USING gin (tsv)",
    "CREATE INDEX IF NOT EXISTS cards_keys ON kb.cards USING gin (keys)",
    "CREATE TABLE IF NOT EXISTS kb.meta (key text PRIMARY KEY, value text NOT NULL)",
]

Embed = Callable[[Sequence[str]], list[list[float]]]


def _vec(v: Sequence[float]) -> str:
    return "[" + ",".join(f"{x:.7f}" for x in v) + "]"


def _sync_url(url: str) -> str:
    return url if "+psycopg" in url else url.replace("postgresql://", "postgresql+psycopg://", 1)


class PgKnowledgeStore:
    def __init__(self, url: str, engine: Engine | None = None) -> None:
        self.engine = engine or create_engine(_sync_url(url), pool_pre_ping=True, pool_size=2, max_overflow=2,
                                              connect_args={"connect_timeout": 3})

    def ensure_schema(self) -> None:
        with self.engine.begin() as cx:
            for stmt in DDL:
                cx.execute(text(stmt))

    # ------------------------------------------------------------------ import
    def import_cards(self, cards: list[Card], embed: Embed | None, model: str, version: str) -> dict[str, int]:
        """Upsert all cards; embed only those whose text changed. Cards no longer present are deleted."""
        self.ensure_schema()
        with self.engine.begin() as cx:
            rows = cx.execute(text("SELECT id, content_sha, embedding IS NOT NULL, embedding_model FROM kb.cards"))
            have = {r[0]: (r[1], bool(r[2]), r[3]) for r in rows}
        todo = [c for c in cards if have.get(c.id, ("", False, None)) != (c.sha(), True, model)]
        vectors: dict[str, list[float]] = {}
        if embed is not None and todo:
            for i in range(0, len(todo), 64):
                batch = todo[i:i + 64]
                for card, vec in zip(batch, embed([c.text()[:8000] for c in batch]), strict=True):
                    vectors[card.id] = vec
        with self.engine.begin() as cx:
            for c in cards:
                vec = vectors.get(c.id)
                keep_old = c.id in have and have[c.id][0] == c.sha() and vec is None
                cx.execute(text("""
                    INSERT INTO kb.cards (id, title, kind, subsystem, keys, keys_text, body, sources, origin, content_sha,
                                          embedding_model, embedding, updated_at)
                    VALUES (:id, :title, :kind, :subsystem, :keys, :keys_text, :body, CAST(:sources AS jsonb), :origin, :sha,
                            :model, CAST(:emb AS vector), now())
                    ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, kind = EXCLUDED.kind,
                        subsystem = EXCLUDED.subsystem, keys = EXCLUDED.keys, keys_text = EXCLUDED.keys_text, body = EXCLUDED.body,
                        sources = EXCLUDED.sources, origin = EXCLUDED.origin, content_sha = EXCLUDED.content_sha,
                        embedding_model = CASE WHEN :keep THEN kb.cards.embedding_model ELSE EXCLUDED.embedding_model END,
                        embedding = CASE WHEN :keep THEN kb.cards.embedding ELSE EXCLUDED.embedding END,
                        updated_at = now()"""),
                    {"id": c.id, "title": c.title, "kind": c.kind, "subsystem": c.subsystem, "keys": c.keys, "keys_text": " ".join(c.keys),
                     "body": c.body, "sources": json.dumps(c.sources), "origin": c.origin, "sha": c.sha(),
                     "model": model if vec is not None else None, "emb": _vec(vec) if vec is not None else None,
                     "keep": keep_old})
            gone = [cid for cid in have if cid not in {c.id for c in cards}]
            if gone:
                cx.execute(text("DELETE FROM kb.cards WHERE id = ANY(:ids)"), {"ids": gone})
            cx.execute(text("INSERT INTO kb.meta (key, value) VALUES ('version', :v) "
                            "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"), {"v": version})
        return {"cards": len(cards), "embedded": len(vectors), "deleted": len(gone)}

    # ------------------------------------------------------------------ read
    def all_cards(self) -> list[Card]:
        with self.engine.connect() as cx:
            rows = cx.execute(text("SELECT id, title, kind, subsystem, keys, body, sources, origin FROM kb.cards"))
            return [Card(id=r[0], title=r[1], kind=r[2], subsystem=r[3], keys=list(r[4]), body=r[5],
                         sources=list(r[6] or []), origin=r[7]) for r in rows]

    def stats(self) -> dict[str, Any]:
        with self.engine.connect() as cx:
            n, e = cx.execute(text("SELECT count(*), count(embedding) FROM kb.cards")).one()
            v = cx.execute(text("SELECT value FROM kb.meta WHERE key = 'version'")).scalar()
        return {"cards": int(n), "embedded": int(e), "version": v}

    def search(self, query: str, query_vector: list[float] | None, cards: list[Card], k: int = 4) -> list[Hit]:
        by_id = {c.id: c for c in cards}
        rankings: dict[str, list[str]] = {"keys": exact_key_ranking(cards, query)}
        with self.engine.connect() as cx:
            rows = cx.execute(text("""
                SELECT id FROM kb.cards, websearch_to_tsquery('simple', :q) qs, websearch_to_tsquery('english', :q) qe
                WHERE tsv @@ (qs || qe)
                ORDER BY ts_rank_cd(tsv, qs || qe) DESC LIMIT 20"""), {"q": _or_query(query)})
            rankings["fulltext"] = [r[0] for r in rows]
            if query_vector is not None:
                rows = cx.execute(text("SELECT id FROM kb.cards WHERE embedding IS NOT NULL "
                                       "ORDER BY embedding <=> CAST(:v AS vector) LIMIT 20"), {"v": _vec(query_vector)})
                rankings["vector"] = [r[0] for r in rows]
        return fuse(rankings, by_id, k)


def _or_query(query: str) -> str:
    """websearch syntax with OR between words: a question rarely contains every word of the card."""
    words = [w for w in "".join(ch if ch.isalnum() or ch in "-_." else " " for ch in query).split() if len(w) > 1]
    return " or ".join(words[:24]) or query
