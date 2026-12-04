"""Spend ledger and budget caps. Every model call is appended; a run or the whole budget stops when exceeded."""

from __future__ import annotations

import json
import threading
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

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
        if self.spent_usd > self.max_usd:
            raise BudgetExceeded(f"run spent {self.spent_usd:.4f} USD > {self.max_usd}")
        if self.tokens > self.max_tokens:
            raise BudgetExceeded(f"run used {self.tokens} tokens > {self.max_tokens}")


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
