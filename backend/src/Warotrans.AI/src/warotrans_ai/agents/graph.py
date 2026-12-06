"""LangGraph wiring: investigator → diagnostician → resolution planner → visualizer → validator (→ one repair loop)."""

from __future__ import annotations

from typing import Any

from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.graph import END, StateGraph

from warotrans_ai.agents import router
from warotrans_ai.agents.diagnostician import agent as diagnostician
from warotrans_ai.agents.diagnostician.schema import DiagnosticianOut
from warotrans_ai.agents.evidence_investigator import agent as investigator
from warotrans_ai.agents.resolution_planner import agent as resolution
from warotrans_ai.agents.state import InvestigationState
from warotrans_ai.agents.validator import rules
from warotrans_ai.agents.visualizer import agent as visualizer
from warotrans_ai.application.ports import ModelGateway
from warotrans_ai.domain.taxonomy import Owner, Severity

MAX_REPAIR_LOOPS = 1
ORDER = ["investigator", "diagnostician", "resolution", "visualizer"]


def _no_diagnosis() -> DiagnosticianOut:
    return DiagnosticianOut(hypotheses=[], severity=Severity.S4_DEGRADATION, owner=Owner.TECHNICIAN,
                            needs_more_evidence=False, reasoning_summary="No anomaly in the evidence.")


def build_graph(gateway: ModelGateway, checkpointer: BaseCheckpointSaver[Any] | None = None) -> Any:
    g: StateGraph[InvestigationState] = StateGraph(InvestigationState)

    g.add_node("investigator", lambda s: investigator.run(s, gateway))
    g.add_node("diagnostician", lambda s: diagnostician.run(s, gateway))
    g.add_node("no_diagnosis", lambda s: {"diagnosis": _no_diagnosis()})
    g.add_node("resolution", lambda s: resolution.run(s, gateway))
    g.add_node("visualizer", lambda s: visualizer.run(s, gateway))
    g.add_node("validate", _validate)

    g.set_entry_point("investigator")
    g.add_conditional_edges("investigator", router.after_investigation,
                            {"diagnostician": "diagnostician", "visualizer_only": "no_diagnosis"})
    g.add_edge("no_diagnosis", "visualizer")
    g.add_conditional_edges("diagnostician", router.after_diagnosis,
                            {"resolution": "resolution", "visualizer": "visualizer"})
    g.add_edge("resolution", "visualizer")
    g.add_edge("visualizer", "validate")
    g.add_conditional_edges("validate", _after_validate, {**{n: n for n in ORDER}, "end": END})
    return g.compile(checkpointer=checkpointer)


def _validate(state: InvestigationState) -> dict[str, object]:
    manifest = state["manifest"]
    report = rules.ValidationReport()
    rules.validate_investigation(state["investigation"], manifest, report)
    if "diagnosis" in state:
        rules.validate_diagnosis(state["diagnosis"], manifest, report)
    if "resolution" in state:
        rules.validate_resolution(state["resolution"], manifest, report)
    viz = rules.validate_visualizations(list(state.get("visualizations", [])), manifest, report)
    diag = state.get("diagnosis")
    inv = state["investigation"]
    if not inv.is_anomalous and not state["occurrences"]:
        status = "NO_ANOMALY"
    elif diag is not None and diag.needs_more_evidence and not diag.hypotheses:
        status = "NEEDS_MORE_EVIDENCE"
    else:
        status = "DIAGNOSED"
    loops = state.get("loops", 0)
    repair = (not report.ok) and loops < MAX_REPAIR_LOOPS
    return {"visualizations": viz, "issues": [*state.get("issues", []), *report.issues],
            "feedback": report.feedback if repair else {}, "status": status, "loops": loops + (1 if repair else 0)}


def _after_validate(state: InvestigationState) -> str:
    feedback = state.get("feedback") or {}
    if not feedback:
        return "end"
    first = next((n for n in ORDER if n in feedback), "end")
    if first == "resolution" and "resolution" not in state:
        return "end"
    return first
