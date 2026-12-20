"""Output contracts of the truth agent (strict JSON-schema compatible)."""

from __future__ import annotations

from enum import StrEnum

from pydantic import BaseModel

from warotrans_ai.agents.report_schema import DiagnosticianOut, InvestigatorOut, ResolutionOut
from warotrans_ai.domain.taxonomy import Owner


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


class PredictionOutcome(StrEnum):
    CONFIRMED = "CONFIRMED"          # the evidence shows what the hypothesis predicts (cite it)
    VIOLATED = "VIOLATED"            # the evidence shows the opposite (cite it): the hypothesis cannot be H1
    NOT_TESTABLE = "NOT_TESTABLE"    # the system did not record what would decide it (say what is missing)


class PredictionOut(BaseModel):
    """A consequence the hypothesis REQUIRES, written as a test: "if H is true, the evidence must show X" — and what
    the evidence actually shows. Predictions that could fail are what separate a diagnosis from a story."""
    hypothesis_id: str               # H1, H2 …
    expectation: str                 # what must appear (or must not appear) if the hypothesis is true
    outcome: PredictionOutcome
    evidence_ids: list[str]          # the items that confirm or violate it ([] for NOT_TESTABLE)


class CausalRole(StrEnum):
    TRIGGER = "TRIGGER"              # the first thing that went wrong (the root cause's first trace)
    MECHANISM = "MECHANISM"          # how it propagated (one step of the failure path)
    EFFECT = "EFFECT"                # what the system did / suffered because of it
    CONTAINMENT = "CONTAINMENT"      # a protection or recovery that acted (or should have and did not)
    IMPACT = "IMPACT"                # the business outcome (job failed, containers late, request partial …)


class CausalLinkOut(BaseModel):
    """One step of the failure path, from the trigger to the business impact, in time order."""
    order: int                       # 1, 2, 3 …
    role: CausalRole
    what: str                        # one sentence: what happened at this step
    evidence_ids: list[str]          # the items that show this step
    inferred: bool                   # true when no item shows the step directly (it is reasoned, not observed)


class RootCauseDepthOut(BaseModel):
    """Why, not only what: the answer to the next "why?" after the proximate cause, and what failed to stop it."""
    proximate_cause: str             # what directly produced the failure (e.g. "the right wheel stalled")
    underlying_cause: str            # why that happened (or "unknown: <the data that would tell>")
    contributing_factors: list[str]  # conditions that made it worse or more likely
    why_not_prevented: str           # why no check, protection or recovery prevented or shortened it


class IncidentOut(BaseModel):
    """Another incident of the same window that the main one (H1) did not cause: its own cause, owner and fix."""
    title: str                       # what went wrong, one short line
    hypothesis_id: str               # the hypothesis that explains it (H2, H3 …); '' when none does
    node_ids: list[str]              # its Truth Map nodes (they give its time and robots)
    cause: str                       # its own cause, or "unknown: <the data that would tell>"
    why_independent: str             # why the main incident did not cause it
    owner: Owner
    next_action: str                 # the first concrete check or fix for this incident


class TruthOut(BaseModel):
    investigation: InvestigatorOut
    diagnosis: DiagnosticianOut
    resolution: ResolutionOut | None       # null when nothing needs doing (no anomaly / evidence insufficient)
    layers: list[LayerCheckOut]            # differential diagnosis: every layer gets a verdict
    accounting: list[AccountOut]           # one entry per Truth Map node
    knowledge_used: list[str]              # knowledge card ids actually relied on
    predictions: list[PredictionOut]       # testable consequences of H1 and H2, each checked against the evidence
    causal_chain: list[CausalLinkOut]      # trigger → mechanism → effects → containment → impact ([] when no anomaly)
    depth: RootCauseDepthOut | None        # null when there is no anomaly
    separate_incidents: list[IncidentOut]  # other, independent incidents of the window ([] when only one)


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
