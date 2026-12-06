"""Output contracts of the truth agent (strict JSON-schema compatible)."""

from __future__ import annotations

from enum import StrEnum

from pydantic import BaseModel

from warotrans_ai.agents.diagnostician.schema import DiagnosticianOut
from warotrans_ai.agents.evidence_investigator.schema import InvestigatorOut
from warotrans_ai.agents.resolution_planner.schema import ResolutionOut


class AccountStatus(StrEnum):
    ROOT = "ROOT"
    CONSEQUENCE = "CONSEQUENCE"
    EXPECTED = "EXPECTED"
    SECONDARY_ANOMALY = "SECONDARY_ANOMALY"
    UNRELATED = "UNRELATED"
    UNEXPLAINED = "UNEXPLAINED"


class AccountOut(BaseModel):
    node_id: str                 # D1 / A3 … from the Truth Map
    status: AccountStatus
    hypothesis_id: str           # for ROOT: H1 …; else ''
    cause_node_id: str           # for CONSEQUENCE: the node it follows from; else ''
    note: str                    # one short sentence


class LayerCheckOut(BaseModel):
    layer: str                   # network | robot hardware | robot software | backend/traffic | map/config |
                                 # human operations | environment/obstacle
    verdict: str                 # SUPPORTED | RULED_OUT | NOT_CHECKABLE
    reason: str
    evidence_ids: list[str]


class TruthOut(BaseModel):
    investigation: InvestigatorOut
    diagnosis: DiagnosticianOut
    resolution: ResolutionOut | None       # null when nothing needs doing (no anomaly / evidence insufficient)
    layers: list[LayerCheckOut]            # differential diagnosis: every layer gets a verdict
    accounting: list[AccountOut]           # one entry per Truth Map node
    knowledge_used: list[str]              # knowledge card ids actually relied on


class ObjectionSeverity(StrEnum):
    MAJOR = "MAJOR"              # changes the conclusion: wrong cause, unsupported claim, contradicted by evidence
    MINOR = "MINOR"              # wording, completeness; does not change the conclusion


class ObjectionOut(BaseModel):
    severity: ObjectionSeverity
    target: str                  # e.g. "H1", "onset", "A4", "resolution"
    problem: str
    evidence_ids: list[str]
    fix: str


class CritiqueOut(BaseModel):
    # Written before the verdict, so the reviewer has to argue against H1 before it can accept it.
    strongest_alternative: str           # the best competing explanation, from a different layer than H1
    alternative_layer: str
    discriminating_evidence: str         # what in the evidence (ids) separates H1 from the alternative, or "none"
    objections: list[ObjectionOut]
    verdict: str                         # ACCEPT | REVISE
