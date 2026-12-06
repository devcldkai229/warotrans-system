"""OpenAI gateway: schema-bound responses and tool-calling turns, retries, usage → cost, budget enforcement."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any, TypeVar

import openai
from pydantic import BaseModel

from warotrans_ai.application.budget_guard import Ledger, RunBudget, SpendLedger
from warotrans_ai.config.pricing import cost_usd
from warotrans_ai.config.settings import Settings
from warotrans_ai.domain.errors import BudgetExceeded

T = TypeVar("T", bound=BaseModel)
# Transient provider errors are retried at most this many times (then the run degrades instead of looping).
PROVIDER_RETRIES = 2


class ModelUnavailable(Exception):
    code = "model_unavailable"


class OpenAIGateway:
    def __init__(self, settings: Settings, ledger: Ledger | None = None) -> None:
        if settings.openai_api_key is None:
            raise ModelUnavailable("OPENAI_API_KEY is not set")
        self._client = openai.OpenAI(api_key=settings.openai_api_key.get_secret_value(), timeout=120, max_retries=0)
        self._model = settings.model_fast
        self._ledger = ledger or SpendLedger(settings.spend_ledger, settings.total_usd_budget)

    # ------------------------------------------------------------------ plumbing
    def _call(self, purpose: str, budget: RunBudget, model: str, fn: Callable[[], Any]) -> Any:
        self._ledger.ensure_available()
        budget.check()
        last: Exception | None = None
        for attempt in range(PROVIDER_RETRIES + 1):
            try:
                resp = fn()
            except (openai.RateLimitError, openai.APIConnectionError, openai.APITimeoutError,
                    openai.InternalServerError) as exc:
                last = exc
                time.sleep(1.5 * (2 ** attempt))
                continue
            usage = resp.usage
            tin, tout = (usage.prompt_tokens, usage.completion_tokens) if usage else (0, 0)
            details = getattr(usage, "prompt_tokens_details", None) if usage else None
            cached = int(getattr(details, "cached_tokens", 0) or 0)
            usd = cost_usd(model, tin, tout, cached)
            budget.charge(model, tin, tout, usd, purpose)
            self._ledger.record(model, tin, tout, usd, purpose)
            return resp
        raise ModelUnavailable(f"{purpose}: {last}")

    # ------------------------------------------------------------------ structured output
    def structured(self, *, system: str, user: str, schema: type[T], purpose: str, budget: RunBudget,
                   model: str | None = None) -> T:
        return self.structured_chat(messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
                                    schema=schema, purpose=purpose, budget=budget, model=model)

    def structured_chat(self, *, messages: list[dict[str, Any]], schema: type[T], purpose: str, budget: RunBudget,
                        model: str | None = None) -> T:
        model = model or self._model
        resp = self._call(purpose, budget, model, lambda: self._client.chat.completions.parse(
            model=model, messages=messages, response_format=schema, **_sampling(model)))
        parsed = resp.choices[0].message.parsed
        if parsed is None:
            raise ModelUnavailable(f"{purpose}: model refused or returned no structured output")
        budget.check()
        return parsed

    # ------------------------------------------------------------------ tool calling
    def tool_turn(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], purpose: str,
                  budget: RunBudget, model: str | None = None) -> dict[str, Any]:
        """One assistant turn that may call tools. Returns the assistant message as a plain dict (role, content,
        tool_calls) ready to append to `messages`; the caller runs the tools."""
        model = model or self._model
        resp = self._call(purpose, budget, model, lambda: self._client.chat.completions.create(
            model=model, messages=messages, tools=tools, tool_choice="auto", parallel_tool_calls=True,
            **_sampling(model)))
        msg = resp.choices[0].message
        out: dict[str, Any] = {"role": "assistant", "content": msg.content or ""}
        if msg.tool_calls:
            out["tool_calls"] = [{"id": c.id, "type": "function",
                                  "function": {"name": c.function.name, "arguments": c.function.arguments}}
                                 for c in msg.tool_calls]
        return out


def _sampling(model: str) -> dict[str, Any]:
    """Reasoning models (gpt-5*, o*) reject temperature; they get a low reasoning effort to bound cost and time."""
    if model.startswith(("gpt-5", "o1", "o3", "o4")):
        return {"reasoning_effort": "low"}
    return {"temperature": 0}


__all__ = ["BudgetExceeded", "ModelUnavailable", "OpenAIGateway"]
