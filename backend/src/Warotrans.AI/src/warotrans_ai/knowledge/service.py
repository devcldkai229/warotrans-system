"""KnowledgeBase: the one entry point the agents use. pgvector hybrid search when configured and reachable;
otherwise the in-memory index over the same cards (offline, never fails a run)."""

from __future__ import annotations

import logging
from collections.abc import Sequence
from typing import Any

from warotrans_ai.application.budget_guard import Ledger
from warotrans_ai.config.pricing import cost_usd
from warotrans_ai.knowledge.cards import Card, load_cards
from warotrans_ai.knowledge.search import Hit, LexicalIndex

log = logging.getLogger(__name__)


class OpenAIEmbedder:
    """Embeddings with every call written to the spend ledger (text-embedding-3-small: 0.02 USD / 1M tokens)."""

    def __init__(self, api_key: str, model: str, ledger: Ledger | None = None) -> None:
        import openai  # noqa: PLC0415

        self._client = openai.OpenAI(api_key=api_key, timeout=30, max_retries=1)
        self.model = model
        self._ledger = ledger

    def __call__(self, texts: Sequence[str]) -> list[list[float]]:
        if self._ledger is not None:
            self._ledger.ensure_available()
        resp = self._client.embeddings.create(model=self.model, input=list(texts))
        tokens = resp.usage.prompt_tokens if resp.usage else 0
        if self._ledger is not None:
            self._ledger.record(self.model, tokens, 0, cost_usd(self.model, tokens, 0), "knowledge-embed")
        return [d.embedding for d in resp.data]


class KnowledgeBase:
    def __init__(self, cards: list[Card] | None = None, store: Any = None, embedder: Any = None) -> None:
        self.cards = cards if cards is not None else load_cards()
        self.by_id = {c.id: c for c in self.cards}
        self.lexical = LexicalIndex(self.cards)
        self.store = store
        self.embedder = embedder
        self.mode = "pgvector" if store is not None else "memory"

    @classmethod
    def from_settings(cls, settings: Any, ledger: Ledger | None = None) -> KnowledgeBase:
        cards = load_cards()
        if not getattr(settings, "knowledge_db_url", ""):
            return cls(cards)
        try:
            from warotrans_ai.knowledge.store import PgKnowledgeStore  # noqa: PLC0415

            store = PgKnowledgeStore(settings.knowledge_db_url)
            if store.stats()["cards"] == 0:
                log.warning("knowledge store is empty: run `warotrans-ai knowledge import`; using in-memory search")
                return cls(cards)
            embedder = None
            if settings.openai_api_key is not None:
                embedder = OpenAIEmbedder(settings.openai_api_key.get_secret_value(), settings.embedding_model, ledger)
            return cls(cards, store, embedder)
        except Exception as exc:  # noqa: BLE001 - knowledge must never stop an investigation
            log.warning("knowledge store unavailable (%s): using in-memory search", type(exc).__name__)
            return cls(cards)

    def search(self, query: str, k: int = 4) -> list[Hit]:
        if self.store is not None:
            try:
                vector = self.embedder([query])[0] if self.embedder is not None else None
                return self.store.search(query, vector, self.cards, k)
            except Exception as exc:  # noqa: BLE001
                log.warning("knowledge store search failed (%s): in-memory search", type(exc).__name__)
        return self.lexical.search(query, k)

    def get(self, card_id: str) -> Card | None:
        return self.by_id.get(card_id)
