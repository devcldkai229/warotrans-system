"""LangGraph state for one investigation run."""

from __future__ import annotations

from typing import Any, TypedDict

from warotrans_ai.agents.diagnostician.schema import DiagnosticianOut
from warotrans_ai.agents.evidence_investigator.schema import InvestigatorOut
from warotrans_ai.agents.resolution_planner.schema import ResolutionOut
from warotrans_ai.application.budget_guard import RunBudget
from warotrans_ai.detection.base import Occurrence
from warotrans_ai.domain.evidence import EvidenceManifest


class InvestigationState(TypedDict, total=False):
    manifest: EvidenceManifest
    occurrences: list[Occurrence]
    budget: RunBudget
    route: list[str]
    investigation: InvestigatorOut
    diagnosis: DiagnosticianOut
    resolution: ResolutionOut
    visualizations: list[Any]
    feedback: dict[str, str]
    loops: int
    issues: list[str]
    language: str             # language of the text people read (en, vi)
    status: str               # DIAGNOSED | NEEDS_MORE_EVIDENCE | NO_ANOMALY | ANALYSIS_INCOMPLETE
