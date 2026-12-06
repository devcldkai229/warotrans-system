"""Resolution Planner node: Technician ticket or Engineering defect, with a measurable verification plan."""

from __future__ import annotations

from pathlib import Path

from warotrans_ai.agents.context import state_rules
from warotrans_ai.agents.resolution_planner.schema import ResolutionOut
from warotrans_ai.agents.state import InvestigationState
from warotrans_ai.application.ports import ModelGateway

PROMPT = (Path(__file__).with_name("prompt.md")).read_text(encoding="utf-8")


def run(state: InvestigationState, gateway: ModelGateway) -> dict[str, object]:
    user = ("INVESTIGATOR FINDINGS:\n" + state["investigation"].model_dump_json(indent=1)
            + "\n\nDIAGNOSIS:\n" + state["diagnosis"].model_dump_json(indent=1)
            + "\n\nROBOTS: " + ", ".join(state["manifest"].robots))
    feedback = state.get("feedback", {}).get("resolution", "")
    if feedback:
        user += f"\n\nYOUR PREVIOUS OUTPUT WAS REJECTED BY THE VALIDATOR. Fix: {feedback}"
    out = gateway.structured(system=state_rules(state) + "\n" + PROMPT, user=user, schema=ResolutionOut,
                             purpose="resolution", budget=state["budget"])
    return {"resolution": out}
