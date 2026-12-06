"""Diagnostician node: ranked, falsifiable hypotheses by fault group and subsystem."""

from __future__ import annotations

from pathlib import Path

from warotrans_ai.agents.context import render_manifest, state_rules
from warotrans_ai.agents.diagnostician.schema import DiagnosticianOut
from warotrans_ai.agents.state import InvestigationState
from warotrans_ai.application.ports import ModelGateway

PROMPT = (Path(__file__).with_name("prompt.md")).read_text(encoding="utf-8")


def run(state: InvestigationState, gateway: ModelGateway) -> dict[str, object]:
    inv = state["investigation"]
    user = (render_manifest(state["manifest"], state["occurrences"])
            + "\n\nINVESTIGATOR FINDINGS:\n" + inv.model_dump_json(indent=1))
    feedback = state.get("feedback", {}).get("diagnostician", "")
    if feedback:
        user += f"\n\nYOUR PREVIOUS OUTPUT WAS REJECTED BY THE VALIDATOR. Fix: {feedback}"
    out = gateway.structured(system=state_rules(state) + "\n" + PROMPT, user=user, schema=DiagnosticianOut,
                             purpose="diagnostician", budget=state["budget"])
    return {"diagnosis": out}
