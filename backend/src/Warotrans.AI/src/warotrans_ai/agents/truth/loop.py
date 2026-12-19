"""A bounded tool loop over the read-only ToolBox, shared by the critic re-check and the case chat.

Hard limits in code: at most `max_rounds` model turns, `max_calls` tool calls and MAX_CALLS_PER_ROUND per turn; two
rounds in a row that bring nothing new end it. A turn without tool calls ends it. Every round is closed (each call
gets its tool answer) so the conversation can continue with a structured answer.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from warotrans_ai.agents.truth.tools import TOOLS, ToolBox
from warotrans_ai.application.budget_guard import RunBudget
from warotrans_ai.domain.errors import BudgetExceeded

MAX_CALLS_PER_ROUND = 10


@dataclass
class LoopResult:
    rounds: int = 0
    calls: int = 0
    stop_reason: str = "max rounds"


def tool_rounds(gateway: Any, messages: list[dict[str, Any]], box: ToolBox, budget: RunBudget, *, max_rounds: int,
                purpose: str, max_calls: int = 40, tools: list[dict[str, Any]] | None = None,
                effort: str | None = None) -> LoopResult:
    """Runs the loop, appending every turn and tool answer to `messages` (in place)."""
    res = LoopResult()
    stale = 0
    for turn in range(max_rounds):
        try:
            extra = {"effort": effort} if effort else {}
            msg = gateway.tool_turn(messages=messages, tools=tools or TOOLS, purpose=f"{purpose}-{turn + 1}",
                                    budget=budget, **extra)
        except BudgetExceeded:
            res.stop_reason = "budget"
            break
        messages.append(msg)
        res.rounds = turn + 1
        calls = msg.get("tool_calls") or []
        if not calls:
            res.stop_reason = "finished"
            break
        new_info = False
        for k, call in enumerate(calls):
            fn = call["function"]
            if k >= MAX_CALLS_PER_ROUND or res.calls >= max_calls:
                out = "not run: tool call limit reached; finish with what you have"
            else:
                res.calls += 1
                out = box.call(fn["name"], fn.get("arguments") or "{}")
                new_info = new_info or box.last_new
            messages.append({"role": "tool", "tool_call_id": call["id"], "content": out})
        if res.calls >= max_calls:
            res.stop_reason = "tool call limit"
            break
        stale = 0 if new_info else stale + 1
        if stale >= 2:
            res.stop_reason = "no progress"
            break
    return res
