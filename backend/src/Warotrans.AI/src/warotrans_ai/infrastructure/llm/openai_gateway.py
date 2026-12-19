"""OpenAI gateway: schema-bound responses and tool-calling turns, retries, usage → cost, budget enforcement.

Two transports, one interface:
- reasoning models (gpt-5*, o*) go through the Responses API. Chat completions refuse function tools together with a
  reasoning effort, and the Responses API can hand the model's own reasoning back to it on the next turn (encrypted
  reasoning items, `store=False`: nothing is kept at OpenAI), so a long investigation keeps its line of thought.
- other models (gpt-4.1*) go through chat completions, as before.
Callers always speak chat-style messages (role system/user/assistant/tool, assistant `tool_calls`). An assistant turn
from the Responses API also carries `_items`: the raw output items (reasoning, function calls), replayed verbatim on
the next call; the chat-completions transport drops that private key.
"""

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
_PRIVATE = "_items"


class ModelUnavailable(Exception):
    code = "model_unavailable"


def is_reasoning_model(model: str) -> bool:
    return model.startswith(("gpt-5", "o1", "o3", "o4"))


def to_responses_input(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Chat-style messages → Responses API input items. Raw items of an earlier Responses turn are replayed as they
    came (the model's reasoning stays attached to its function calls)."""
    items: list[dict[str, Any]] = []
    for m in messages:
        role = m.get("role")
        if role == "tool":
            items.append({"type": "function_call_output", "call_id": m["tool_call_id"],
                          "output": str(m.get("content", ""))})
        elif role == "assistant" and m.get(_PRIVATE):
            items.extend(m[_PRIVATE])
        elif role == "assistant":
            if m.get("content"):
                items.append({"role": "assistant", "content": m["content"]})
            for c in m.get("tool_calls") or []:
                items.append({"type": "function_call", "call_id": c["id"], "name": c["function"]["name"],
                              "arguments": c["function"].get("arguments") or "{}"})
        else:
            items.append({"role": role or "user", "content": str(m.get("content", ""))})
    return items


def to_responses_tools(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Chat-completions function tools → Responses API function tools (flat; not strict: arguments are optional)."""
    out = []
    for t in tools:
        fn = t.get("function", t)
        out.append({"type": "function", "name": fn["name"], "description": fn.get("description", ""),
                    "parameters": fn.get("parameters", {"type": "object", "properties": {}}), "strict": False})
    return out


def _chat_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{k: v for k, v in m.items() if k != _PRIVATE} for m in messages]


class OpenAIGateway:
    def __init__(self, settings: Settings, ledger: Ledger | None = None) -> None:
        if settings.openai_api_key is None:
            raise ModelUnavailable("OPENAI_API_KEY is not set")
        self._client = openai.OpenAI(api_key=settings.openai_api_key.get_secret_value(),
                                     timeout=settings.model_timeout_seconds, max_retries=0)
        self._model = settings.model_reasoning.strip() or settings.model_fast
        self._effort = settings.reasoning_effort.strip() or "medium"
        self._ledger = ledger or SpendLedger(settings.spend_ledger, settings.total_usd_budget)

    @property
    def model(self) -> str:
        return self._model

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
            except openai.BadRequestError as exc:      # a request the model refuses: not worth retrying
                raise ModelUnavailable(f"{purpose}: {str(exc)[:300]}") from exc
            tin, tout, cached = _usage(resp)
            usd = cost_usd(model, tin, tout, cached)
            budget.charge(model, tin, tout, usd, purpose)
            self._ledger.record(model, tin, tout, usd, purpose)
            return resp
        raise ModelUnavailable(f"{purpose}: {last}")

    def _reasoning(self, effort: str | None) -> dict[str, Any]:
        return {"reasoning": {"effort": effort or self._effort}}

    # ------------------------------------------------------------------ structured output
    def structured(self, *, system: str, user: str, schema: type[T], purpose: str, budget: RunBudget,
                   model: str | None = None, effort: str | None = None) -> T:
        return self.structured_chat(messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
                                    schema=schema, purpose=purpose, budget=budget, model=model, effort=effort)

    def structured_chat(self, *, messages: list[dict[str, Any]], schema: type[T], purpose: str, budget: RunBudget,
                        model: str | None = None, effort: str | None = None) -> T:
        model = model or self._model
        if is_reasoning_model(model):
            resp = self._call(purpose, budget, model, lambda: self._client.responses.parse(
                model=model, input=to_responses_input(messages), text_format=schema, store=False,  # type: ignore[arg-type]
                **self._reasoning(effort)))
            parsed = resp.output_parsed
        else:
            resp = self._call(purpose, budget, model, lambda: self._client.chat.completions.parse(
                model=model, messages=_chat_messages(messages), response_format=schema, temperature=0))  # type: ignore[arg-type]
            parsed = resp.choices[0].message.parsed
        if parsed is None:
            raise ModelUnavailable(f"{purpose}: model refused or returned no structured output")
        budget.check()
        return parsed  # type: ignore[no-any-return]

    # ------------------------------------------------------------------ tool calling
    def tool_turn(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], purpose: str,
                  budget: RunBudget, model: str | None = None, effort: str | None = None) -> dict[str, Any]:
        """One assistant turn that may call tools. Returns the assistant message as a plain dict (role, content,
        tool_calls) ready to append to `messages`; the caller runs the tools."""
        model = model or self._model
        if is_reasoning_model(model):
            resp = self._call(purpose, budget, model, lambda: self._client.responses.create(
                model=model, input=to_responses_input(messages), tools=to_responses_tools(tools),  # type: ignore[arg-type]
                parallel_tool_calls=True, store=False, include=["reasoning.encrypted_content"],
                **self._reasoning(effort)))
            raw = [i.model_dump(exclude_none=True) for i in resp.output]
            out: dict[str, Any] = {"role": "assistant", "content": resp.output_text or "", _PRIVATE: raw}
            calls = [i for i in raw if i.get("type") == "function_call"]
            if calls:
                out["tool_calls"] = [{"id": c["call_id"], "type": "function",
                                      "function": {"name": c["name"], "arguments": c.get("arguments") or "{}"}}
                                     for c in calls]
            return out
        resp = self._call(purpose, budget, model, lambda: self._client.chat.completions.create(  # type: ignore[call-overload]
            model=model, messages=_chat_messages(messages), tools=tools, tool_choice="auto",
            parallel_tool_calls=True, temperature=0))
        msg = resp.choices[0].message
        out = {"role": "assistant", "content": msg.content or ""}
        if msg.tool_calls:
            out["tool_calls"] = [{"id": c.id, "type": "function",
                                  "function": {"name": c.function.name, "arguments": c.function.arguments}}
                                 for c in msg.tool_calls]
        return out


def _usage(resp: Any) -> tuple[int, int, int]:
    """(input, output, cached input) tokens of either API's response."""
    u = getattr(resp, "usage", None)
    if u is None:
        return 0, 0, 0
    if hasattr(u, "input_tokens"):              # Responses API
        details = getattr(u, "input_tokens_details", None)
        return int(u.input_tokens or 0), int(u.output_tokens or 0), int(getattr(details, "cached_tokens", 0) or 0)
    details = getattr(u, "prompt_tokens_details", None)
    return int(u.prompt_tokens or 0), int(u.completion_tokens or 0), int(getattr(details, "cached_tokens", 0) or 0)


__all__ = ["BudgetExceeded", "ModelUnavailable", "OpenAIGateway", "is_reasoning_model", "to_responses_input",
           "to_responses_tools"]
