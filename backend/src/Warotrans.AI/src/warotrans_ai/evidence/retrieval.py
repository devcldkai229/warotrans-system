"""Retrieval over one case manifest: BM25 + metadata filters. No vector database, no hosted search service."""

from __future__ import annotations

import re
from datetime import datetime, timedelta

from rank_bm25 import BM25Okapi

from warotrans_ai.domain.evidence import EvidenceItem, EvidenceManifest

_TOKEN = re.compile(r"[A-Za-z0-9_\-.:]+")
_TIME = re.compile(r"\b(\d{1,2}):(\d{2})(?::(\d{2}))?\b")


def _tokens(text: str) -> list[str]:
    return [t.lower() for t in _TOKEN.findall(text)]


class ManifestRetriever:
    def __init__(self, manifest: EvidenceManifest) -> None:
        self.manifest = manifest
        self.items = sorted(manifest.items, key=lambda i: i.at)
        self._bm25 = BM25Okapi([_tokens(i.search_text()) for i in self.items]) if self.items else None

    def search(self, query: str, k: int = 12, robot: str | None = None) -> list[EvidenceItem]:
        if not self._bm25:
            return []
        scores = self._bm25.get_scores(_tokens(query))
        ranked = sorted(zip(self.items, scores, strict=True), key=lambda p: p[1], reverse=True)
        picked = [i for i, s in ranked if s > 0 and (robot is None or i.robot in (None, robot))][:k]
        # A time in the question ("10:42") pulls the items around that moment as well.
        moment = self._time_in(query)
        if moment is not None:
            around = [i for i in self.items if abs(i.at - moment) <= timedelta(seconds=45)]
            seen: set[str] = set()
            picked = [i for i in [*around[:8], *picked] if not (i.id in seen or seen.add(i.id))][:k]
        return picked or self.items[:k]

    def _time_in(self, query: str) -> datetime | None:
        m = _TIME.search(query)
        if not m or not self.items:
            return None
        base = self.items[0].at
        try:
            return base.replace(hour=int(m.group(1)), minute=int(m.group(2)), second=int(m.group(3) or 0), microsecond=0)
        except ValueError:
            return None
