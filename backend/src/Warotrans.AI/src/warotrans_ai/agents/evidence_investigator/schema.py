"""Output contract of the Evidence Investigator (LLM-facing: no constraints the strict JSON schema mode rejects)."""

from __future__ import annotations

from pydantic import BaseModel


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
