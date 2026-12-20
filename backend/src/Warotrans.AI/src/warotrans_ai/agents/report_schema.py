"""What an investigation report holds (LLM-facing: no constraints the strict JSON schema mode rejects)."""

from __future__ import annotations

from pydantic import BaseModel

from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Severity, Subsystem


class FactOut(BaseModel):
    claim: str
    evidence_ids: list[str]


class InvestigatorOut(BaseModel):
    is_anomalous: bool
    anomaly: str                 # what is abnormal, one or two sentences
    onset_at: str                # ISO-8601 time when it started ('' if no anomaly)
    onset_evidence_ids: list[str]
    onset_description: str
    facts: list[FactOut]
    missing_evidence: list[str]
    ordering_notes: str          # e.g. clock uncertainty making order ambiguous ('' if none)


class HypothesisOut(BaseModel):
    id: str                      # H1, H2, …
    rank: int                    # 1 = most likely
    title: str
    group: FaultGroup
    subsystem: Subsystem
    mechanism: str               # causal story, testable
    supports: list[str]          # evidence ids for it
    refutes: list[str]           # evidence ids against it (may be empty)
    unknowns: list[str]
    test_to_confirm: str         # a concrete test (harness re-run, lab check, code reproduction)


class DiagnosticianOut(BaseModel):
    hypotheses: list[HypothesisOut]
    severity: Severity
    owner: Owner                 # who acts first: TECHNICIAN, DEVELOPER or OPERATIONS_STAFF
    needs_more_evidence: bool
    reasoning_summary: str       # short, high-level, no hidden chain of thought


class StepOut(BaseModel):
    order: int
    instruction: str
    safety_precondition: str
    expected_observation: str


class VerificationOut(BaseModel):
    method: str
    pass_criteria: list[str]
    monitoring_window: str


class TechnicianOut(BaseModel):
    title: str
    robot: str
    checklist: list[StepOut]
    escalate_if: str


class EngineeringOut(BaseModel):
    title: str
    suspected_module: str
    expected_behaviour: str
    observed_behaviour: str
    reproduction: list[str]
    regression_test: str
    evidence_ids: list[str]


class ResolutionOut(BaseModel):
    owner: Owner
    severity: Severity
    summary: str
    technician: TechnicianOut | None
    engineering: EngineeringOut | None
    verification: VerificationOut
