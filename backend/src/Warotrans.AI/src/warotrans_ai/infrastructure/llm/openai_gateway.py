"""OpenAI structured-output gateway: schema-bound responses, retries, usage → cost, budget enforcement."""

from __future__ import annotations

import time
from typing import TypeVar

import openai
from pydantic import BaseModel

from warotrans_ai.application.budget_guard import Ledger, RunBudget, SpendLedger
from warotrans_ai.config.pricing import cost_usd
from warotrans_ai.config.settings import Settings
from warotrans_ai.domain.errors import BudgetExceeded

T = TypeVar("T", bound=BaseModel)


class ModelUnavailable(Exception):
    code = "model_unavailable"


class OpenAIGateway:
    def __init__(self, settings: Settings, ledger: Ledger | None = None) -> None:
        if settings.openai_api_key is None:
            raise ModelUnavailable("OPENAI_API_KEY is not set")
        self._client = openai.OpenAI(api_key=settings.openai_api_key.get_secret_value(), timeout=60, max_retries=0)
        self._model = settings.model_fast
        self._ledger = ledger or SpendLedger(settings.spend_ledger, settings.total_usd_budget)

    def structured(self, *, system: str, user: str, schema: type[T], purpose: str, budget: RunBudget,
                   model: str | None = None) -> T:
        model = model or self._model
        self._ledger.ensure_available()
        budget.check()
        last: Exception | None = None
        for attempt in range(3):
            try:
                resp = self._client.chat.completions.parse(
                    model=model,
                    messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
                    response_format=schema,
                    temperature=0,
                )
            except (openai.RateLimitError, openai.APIConnectionError, openai.APITimeoutError,
                    openai.InternalServerError) as exc:
                last = exc
                time.sleep(1.5 * (2 ** attempt))
                continue
            usage = resp.usage
            tin, tout = (usage.prompt_tokens, usage.completion_tokens) if usage else (0, 0)
            usd = cost_usd(model, tin, tout)
            budget.charge(model, tin, tout, usd, purpose)
            self._ledger.record(model, tin, tout, usd, purpose)
            parsed = resp.choices[0].message.parsed
            if parsed is None:
                raise ModelUnavailable(f"{purpose}: model refused or returned no structured output")
            budget.check()
            return parsed
        raise ModelUnavailable(f"{purpose}: {last}")


__all__ = ["BudgetExceeded", "ModelUnavailable", "OpenAIGateway"]
