"""Findings and hypotheses with an explicit certainty ladder. Model confidence never promotes a level."""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum

from pydantic import BaseModel, Field

from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Severity, Subsystem


class Certainty(StrEnum):
    OBSERVED = "OBSERVED"
    RULE_VIOLATION = "RULE_VIOLATION"
    HYPOTHESIS = "HYPOTHESIS"
    SUSPECTED_CODE = "SUSPECTED_CODE"
    VERIFIED_CAUSE = "VERIFIED_CAUSE"
    FIX_VERIFIED = "FIX_VERIFIED"

    @property
    def model_may_emit(self) -> bool:
        """An agent may assert at most these; the higher levels need a human-signed verification."""
        return self in (Certainty.OBSERVED, Certainty.HYPOTHESIS, Certainty.SUSPECTED_CODE)


class Fact(BaseModel):
    claim: str
    evidence_ids: list[str] = Field(min_length=1)
    certainty: Certainty = Certainty.OBSERVED


class Onset(BaseModel):
    """When the abnormal behaviour started, and the evidence that marks it."""

    at: datetime
    evidence_ids: list[str] = Field(min_length=1)
    description: str


class Hypothesis(BaseModel):
    id: str
    title: str
    group: FaultGroup
    subsystem: Subsystem
    mechanism: str                                     # the causal story, testable
    supports: list[str] = Field(default_factory=list)  # evidence ids
    refutes: list[str] = Field(default_factory=list)   # evidence ids that argue against it
    unknowns: list[str] = Field(default_factory=list)
    test_to_confirm: str
    rank: int
    certainty: Certainty = Certainty.HYPOTHESIS


class Diagnosis(BaseModel):
    anomaly: str                                       # what is abnormal
    onset: Onset | None
    facts: list[Fact]
    hypotheses: list[Hypothesis]
    severity: Severity
    owner: Owner
    missing_evidence: list[str] = Field(default_factory=list)
    needs_more_evidence: bool = False
