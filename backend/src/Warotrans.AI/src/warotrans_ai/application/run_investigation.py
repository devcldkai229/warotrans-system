"""Use case: run one investigation over a frozen manifest and return a serializable result."""

from __future__ import annotations

import time
import uuid
from datetime import UTC, datetime
from typing import Any

from pydantic import BaseModel, Field, TypeAdapter

from warotrans_ai.agents.diagnostician.schema import DiagnosticianOut
from warotrans_ai.agents.evidence_investigator.schema import InvestigatorOut
from warotrans_ai.agents.graph import build_graph
from warotrans_ai.agents.resolution_planner.schema import ResolutionOut
from warotrans_ai.application.budget_guard import RunBudget
from warotrans_ai.application.ports import ModelGateway
from warotrans_ai.detection.base import Occurrence
from warotrans_ai.detection.registry import run_detectors
from warotrans_ai.domain.errors import BudgetExceeded
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.domain.visualization import VisualizationSpec

_VIZ = TypeAdapter(list[VisualizationSpec])


class DetectorHit(BaseModel):
    code: str
    title: str
    group: str
    subsystem: str
    severity: str
    start: datetime
    end: datetime
    robots: list[str]
    evidence_ids: list[str]
    detail: str

    @classmethod
    def of(cls, o: Occurrence) -> DetectorHit:
        return cls(code=o.code, title=o.title, group=o.group.value, subsystem=o.subsystem.value,
                   severity=o.severity.value, start=o.start, end=o.end, robots=o.robots,
                   evidence_ids=o.evidence_ids, detail=o.detail)


class InvestigationResult(BaseModel):
    run_id: str
    manifest_id: str
    manifest_sha256: str
    status: str
    detectors: list[DetectorHit]
    investigation: InvestigatorOut | None = None
    diagnosis: DiagnosticianOut | None = None
    resolution: ResolutionOut | None = None
    visualizations: list[Any] = Field(default_factory=list)
    issues: list[str] = Field(default_factory=list)
    cost_usd: float = 0.0
    tokens: int = 0
    seconds: float = 0.0
    model_calls: list[dict[str, object]] = Field(default_factory=list)
    finished_at: datetime


def run_investigation(manifest: EvidenceManifest, gateway: ModelGateway, *, max_usd: float = 0.10,
                      max_tokens: int = 60_000, checkpointer: Any = None) -> InvestigationResult:
    started = time.monotonic()
    occurrences = run_detectors(manifest)
    budget = RunBudget(max_usd=max_usd, max_tokens=max_tokens)
    run_id = f"run-{uuid.uuid4().hex[:12]}"
    graph = build_graph(gateway, checkpointer)
    config = {"configurable": {"thread_id": run_id}}
    state: dict[str, Any] = {"manifest": manifest, "occurrences": occurrences, "budget": budget, "loops": 0,
                             "issues": [], "feedback": {}}
    try:
        final = graph.invoke(state, config=config)
        status = final.get("status", "ANALYSIS_INCOMPLETE")
    except BudgetExceeded as exc:
        final, status = {**state, "issues": [f"budget: {exc}"]}, "ANALYSIS_INCOMPLETE"
    viz = final.get("visualizations", [])
    return InvestigationResult(
        run_id=run_id, manifest_id=manifest.id, manifest_sha256=manifest.sha256(), status=status,
        detectors=[DetectorHit.of(o) for o in occurrences], investigation=final.get("investigation"),
        diagnosis=final.get("diagnosis"), resolution=final.get("resolution"),
        visualizations=_VIZ.dump_python(viz, mode="json") if viz else [], issues=final.get("issues", []),
        cost_usd=round(budget.spent_usd, 6), tokens=budget.tokens, seconds=round(time.monotonic() - started, 2),
        model_calls=budget.calls, finished_at=datetime.now(UTC),
    )
