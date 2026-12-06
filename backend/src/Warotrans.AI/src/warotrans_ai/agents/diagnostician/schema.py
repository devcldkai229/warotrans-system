"""Output contract of the Diagnostician."""

from __future__ import annotations

from pydantic import BaseModel

from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Severity, Subsystem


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
