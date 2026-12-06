"""The spend ledger in the database (table ai.model_spend): the total budget survives restarts and is shared by the API
and the worker. Same contract as application.budget_guard.SpendLedger (the JSONL file of the laptop)."""

from __future__ import annotations

from datetime import UTC, datetime

from sqlalchemy import func, select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from warotrans_ai.domain.errors import BudgetExceeded
from warotrans_ai.infrastructure.db.models import SpendRow


class DbSpendLedger:
    def __init__(self, engine: Engine, total_budget_usd: float) -> None:
        self.engine = engine
        self.total_budget_usd = total_budget_usd

    def total(self) -> float:
        with Session(self.engine) as s:
            return float(s.scalar(select(func.coalesce(func.sum(SpendRow.usd), 0.0))) or 0.0)

    def ensure_available(self) -> None:
        if self.total() >= self.total_budget_usd:
            raise BudgetExceeded(f"total model budget {self.total_budget_usd} USD reached")

    def record(self, model: str, input_tokens: int, output_tokens: int, usd: float, purpose: str) -> None:
        with Session(self.engine) as s, s.begin():
            s.add(SpendRow(at=datetime.now(UTC), model=model[:80], input_tokens=input_tokens,
                           output_tokens=output_tokens, usd=usd, purpose=purpose[:80]))
