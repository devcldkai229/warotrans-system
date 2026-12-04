"""Deterministic routing (no model): which nodes a run needs."""

from __future__ import annotations

from warotrans_ai.agents.state import InvestigationState


def plan_route(state: InvestigationState) -> list[str]:
    """Investigator always runs; the rest depends on whether there is anything to explain."""
    return ["investigator", "diagnostician", "resolution", "visualizer"]


def after_investigation(state: InvestigationState) -> str:
    inv = state["investigation"]
    if not inv.is_anomalous and not state["occurrences"]:
        return "visualizer_only"      # healthy: no diagnosis, no ticket; still give the Technician a chart
    return "diagnostician"


def after_diagnosis(state: InvestigationState) -> str:
    diag = state["diagnosis"]
    return "visualizer" if diag.needs_more_evidence and not diag.hypotheses else "resolution"
