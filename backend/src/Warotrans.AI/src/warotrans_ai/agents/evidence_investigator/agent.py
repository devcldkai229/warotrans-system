"""Evidence Investigator node: what is abnormal and since when."""

from __future__ import annotations

from pathlib import Path

from warotrans_ai.agents.context import render_manifest, state_rules
from warotrans_ai.agents.evidence_investigator.schema import InvestigatorOut
from warotrans_ai.agents.state import InvestigationState
from warotrans_ai.application.ports import ModelGateway

PROMPT = (Path(__file__).with_name("prompt.md")).read_text(encoding="utf-8")


def run(state: InvestigationState, gateway: ModelGateway) -> dict[str, object]:
    feedback = state.get("feedback", {}).get("investigator", "")
    user = render_manifest(state["manifest"], state["occurrences"])
    if feedback:
        user += f"\n\nYOUR PREVIOUS OUTPUT WAS REJECTED BY THE VALIDATOR. Fix: {feedback}"
    out = gateway.structured(system=state_rules(state) + "\n" + PROMPT, user=user, schema=InvestigatorOut,
                             purpose="investigator", budget=state["budget"])
    return {"investigation": out}
