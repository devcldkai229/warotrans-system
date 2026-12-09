"""Spend ledger and budget caps. Every model call is appended; a run or the whole budget stops when exceeded."""

from __future__ import annotations

import json
import threading
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol

from warotrans_ai.domain.errors import BudgetExceeded

_LOCK = threading.Lock()


@dataclass
class RunBudget:
    max_usd: float
    max_tokens: int
    spent_usd: float = 0.0
    tokens: int = 0
    calls: list[dict[str, object]] = field(default_factory=list)

    def charge(self, model: str, input_tokens: int, output_tokens: int, usd: float, purpose: str) -> None:
        self.spent_usd += usd
        self.tokens += input_tokens + output_tokens
        self.calls.append({"model": model, "in": input_tokens, "out": output_tokens, "usd": round(usd, 6),
                           "purpose": purpose})

    def check(self) -> None:
        # 0 (or less) = no cap (owner, 2026-12-09: the run must never stop on a token or USD limit).
        if self.max_usd > 0 and self.spent_usd > self.max_usd:
            raise BudgetExceeded(f"run spent {self.spent_usd:.4f} USD > {self.max_usd}")
        if self.max_tokens > 0 and self.tokens > self.max_tokens:
            raise BudgetExceeded(f"run used {self.tokens} tokens > {self.max_tokens}")


class Ledger(Protocol):
    """Where model spend is kept: a JSONL file (SpendLedger) or the database (infrastructure.db.DbSpendLedger)."""

    def total(self) -> float: ...

    def ensure_available(self) -> None: ...

    def record(self, model: str, input_tokens: int, output_tokens: int, usd: float, purpose: str) -> None: ...


def make_ledger(spend_store: str, path: Path, total_budget_usd: float, engine: object | None = None) -> Ledger:
    """The configured ledger (AI_SPEND_STORE): "db" needs the database engine, anything else is the JSONL file."""
    if spend_store.strip().lower() == "db":
        if engine is None:
            raise ValueError("AI_SPEND_STORE=db needs AI_DB_URL")
        from warotrans_ai.infrastructure.db.spend_ledger import DbSpendLedger  # noqa: PLC0415 (infrastructure, on demand)

        return DbSpendLedger(engine, total_budget_usd)  # type: ignore[arg-type]
    return SpendLedger(path, total_budget_usd)


class SpendLedger:
    """Append-only JSONL of all model spend; the total is checked before each call."""

    def __init__(self, path: Path, total_budget_usd: float) -> None:
        self.path = path
        self.total_budget_usd = total_budget_usd
        path.parent.mkdir(parents=True, exist_ok=True)

    def total(self) -> float:
        if not self.path.exists():
            return 0.0
        with self.path.open(encoding="utf-8") as f:
            return sum(float(json.loads(line)["usd"]) for line in f if line.strip())

    def ensure_available(self) -> None:
        if self.total() >= self.total_budget_usd:
            raise BudgetExceeded(f"total model budget {self.total_budget_usd} USD reached")

    def record(self, model: str, input_tokens: int, output_tokens: int, usd: float, purpose: str) -> None:
        line = {"at": datetime.now(UTC).isoformat(), "model": model, "in": input_tokens, "out": output_tokens,
                "usd": usd, "purpose": purpose}
        with _LOCK, self.path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(line) + "\n")
