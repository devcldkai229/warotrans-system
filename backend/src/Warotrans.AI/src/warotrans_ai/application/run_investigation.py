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
from warotrans_ai.application.local_clock import LocalClock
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
    # Truth agent (engine "truth-agent-v1"); empty for the 2026-11 pipeline.
    engine: str = "pipeline-v1"
    truth_map: dict[str, Any] | None = None
    layers: list[dict[str, Any]] = Field(default_factory=list)
    critique: dict[str, Any] | None = None
    knowledge_refs: list[str] = Field(default_factory=list)
    tool_trace: list[dict[str, Any]] = Field(default_factory=list)
    exploration: dict[str, Any] | None = None
    measurements: list[dict[str, Any]] = Field(default_factory=list)   # intervals measured by code (UTC ISO)
    hypothesis_status: dict[str, str] = Field(default_factory=dict)    # H1 → POSSIBLE | SUPPORTED | CONTRADICTED
    predictions: list[dict[str, Any]] = Field(default_factory=list)    # "if H, the evidence must show X" + outcome
    causal_chain: list[dict[str, Any]] = Field(default_factory=list)   # trigger → mechanism → effects → impact
    depth: dict[str, Any] | None = None                                # proximate / underlying cause, why not prevented


def run_investigation(manifest: EvidenceManifest, gateway: ModelGateway, *, max_usd: float = 0.10,
                      max_tokens: int = 0, checkpointer: Any = None, language: str = "en",
                      utc_offset: float = 0.0) -> InvestigationResult:
    started = time.monotonic()
    occurrences = run_detectors(manifest)
    budget = RunBudget(max_usd=max_usd, max_tokens=max_tokens)
    run_id = f"run-{uuid.uuid4().hex[:12]}"
    graph = build_graph(gateway, checkpointer)
    config = {"configurable": {"thread_id": run_id}}
    state: dict[str, Any] = {"manifest": manifest, "occurrences": occurrences, "budget": budget, "loops": 0,
                             "issues": [], "feedback": {}, "language": language}
    try:
        final = graph.invoke(state, config=config)
        status = final.get("status", "ANALYSIS_INCOMPLETE")
    except BudgetExceeded as exc:
        final, status = {**state, "issues": [f"budget: {exc}"]}, "ANALYSIS_INCOMPLETE"
    viz = final.get("visualizations", [])
    # Text for people quotes the readers' clock; the model wrote the evidence's UTC times (see local_clock).
    local = LocalClock(manifest.window_from, manifest.window_to, utc_offset)
    return InvestigationResult(
        run_id=run_id, manifest_id=manifest.id, manifest_sha256=manifest.sha256(), status=status,
        detectors=[local.model(DetectorHit.of(o)) for o in occurrences],
        investigation=local.model(final.get("investigation")), diagnosis=local.model(final.get("diagnosis")),
        resolution=local.model(final.get("resolution")),
        visualizations=_VIZ.dump_python(viz, mode="json") if viz else [], issues=final.get("issues", []),
        cost_usd=round(budget.spent_usd, 6), tokens=budget.tokens, seconds=round(time.monotonic() - started, 2),
        model_calls=budget.calls, finished_at=datetime.now(UTC),
    )


def run_truth_investigation(manifest: EvidenceManifest, gateway: Any, *, knowledge: Any = None, fleet: Any = None,
                            max_usd: float = 0.0, max_tokens: int = 0, language: str = "en",
                            utc_offset: float = 0.0, max_turns: int = 7, max_tool_calls: int = 25,
                            max_seconds: float = 120.0, critic_model: str | None = None,
                            max_recheck_turns: int = 0) -> InvestigationResult:
    """The truth agent (agents.truth): tools over the evidence, Truth Map accounting, one critic pass."""
    from warotrans_ai.agents.truth.runner import run_truth_agent  # noqa: PLC0415

    started = time.monotonic()
    occurrences = run_detectors(manifest)
    budget = RunBudget(max_usd=max_usd, max_tokens=max_tokens)
    run_id = f"run-{uuid.uuid4().hex[:12]}"
    local = LocalClock(manifest.window_from, manifest.window_to, utc_offset)
    try:
        tr = run_truth_agent(manifest, occurrences, gateway, budget, knowledge=knowledge, fleet=fleet,
                             language=language, max_turns=max_turns, max_tool_calls=max_tool_calls,
                             max_seconds=max_seconds, critic_model=critic_model,
                             max_recheck_turns=max_recheck_turns)
    except BudgetExceeded as exc:
        return InvestigationResult(
            run_id=run_id, manifest_id=manifest.id, manifest_sha256=manifest.sha256(), status="ANALYSIS_INCOMPLETE",
            detectors=[local.model(DetectorHit.of(o)) for o in occurrences], issues=[f"budget: {exc}"],
            cost_usd=round(budget.spent_usd, 6), tokens=budget.tokens, seconds=round(time.monotonic() - started, 2),
            model_calls=budget.calls, finished_at=datetime.now(UTC), engine="truth-agent-v1")
    out = tr.out
    viz = tr.visualizations
    return InvestigationResult(
        run_id=run_id, manifest_id=manifest.id, manifest_sha256=manifest.sha256(), status=tr.status,
        detectors=[local.model(DetectorHit.of(o)) for o in occurrences],
        investigation=local.model(out.investigation) if out else None,
        diagnosis=local.model(out.diagnosis) if out else None,
        resolution=local.model(out.resolution) if out and out.resolution else None,
        visualizations=_VIZ.dump_python(viz, mode="json") if viz else [], issues=tr.issues,
        cost_usd=round(budget.spent_usd, 6), tokens=budget.tokens, seconds=round(time.monotonic() - started, 2),
        model_calls=budget.calls, finished_at=datetime.now(UTC), engine="truth-agent-v1",
        truth_map=local.data(tr.truth_map.as_dict()) if tr.truth_map else None,
        layers=[local.data(x.model_dump(mode="json")) for x in (out.layers if out else [])],
        critique=local.data(tr.critique.model_dump(mode="json")) if tr.critique else None,
        knowledge_refs=list(dict.fromkeys(k.removeprefix("knowledge:") for k in [*(out.knowledge_used if out else []), *tr.knowledge_refs])),
        tool_trace=tr.trace,
        measurements=tr.measurements, hypothesis_status=tr.hypothesis_status,
        predictions=[local.data(p.model_dump(mode="json")) for p in (out.predictions if out else [])],
        causal_chain=[local.data(c.model_dump(mode="json")) for c in sorted(out.causal_chain if out else [],
                                                                             key=lambda c: c.order)],
        depth=local.data(out.depth.model_dump(mode="json")) if out and out.depth else None,
        exploration={"rounds": tr.rounds, "stop_reason": tr.stop_reason, "rewrites": tr.rewrites,
                     "probes": tr.probes, "coverage_nudges": tr.coverage_nudges, "unchecked": tr.unchecked,
                     "rechecks": tr.rechecks,
                     "revision_rejected": tr.revision_rejected,
                     "reranked": tr.reranked,
                     "resolution_by_code": tr.resolution_by_code,
                     "knowledge_mode": getattr(knowledge, "mode", None)})
