"""Closed-loop case lifecycle: Detect → Investigate → Diagnose → Ticket → Resolve → Verify → Closed."""

from __future__ import annotations

from datetime import UTC, datetime
from enum import StrEnum

from pydantic import BaseModel, Field

from warotrans_ai.domain.errors import InvalidTransition
from warotrans_ai.domain.taxonomy import FaultGroup, Severity


class CaseStatus(StrEnum):
    DETECTED = "DETECTED"
    INVESTIGATING = "INVESTIGATING"
    NEEDS_MORE_EVIDENCE = "NEEDS_MORE_EVIDENCE"
    ANALYSIS_INCOMPLETE = "ANALYSIS_INCOMPLETE"
    DIAGNOSED = "DIAGNOSED"
    TICKETED = "TICKETED"
    IN_RESOLUTION = "IN_RESOLUTION"
    VERIFYING = "VERIFYING"
    CLOSED = "CLOSED"
    REOPENED = "REOPENED"
    DISMISSED = "DISMISSED"


LOOP_STAGES = ["DETECT", "INVESTIGATE", "DIAGNOSE", "TICKET", "RESOLVE", "VERIFY", "CLOSED"]

LOOP_STAGE: dict[CaseStatus, str] = {
    CaseStatus.DETECTED: "DETECT",
    CaseStatus.REOPENED: "DETECT",
    CaseStatus.INVESTIGATING: "INVESTIGATE",
    CaseStatus.NEEDS_MORE_EVIDENCE: "INVESTIGATE",
    CaseStatus.ANALYSIS_INCOMPLETE: "INVESTIGATE",
    CaseStatus.DIAGNOSED: "DIAGNOSE",
    CaseStatus.TICKETED: "TICKET",
    CaseStatus.IN_RESOLUTION: "RESOLVE",
    CaseStatus.VERIFYING: "VERIFY",
    CaseStatus.CLOSED: "CLOSED",
    CaseStatus.DISMISSED: "CLOSED",
}

ALLOWED: dict[CaseStatus, set[CaseStatus]] = {
    CaseStatus.DETECTED: {CaseStatus.INVESTIGATING, CaseStatus.DISMISSED},
    CaseStatus.REOPENED: {CaseStatus.INVESTIGATING, CaseStatus.DISMISSED},
    CaseStatus.INVESTIGATING: {CaseStatus.DIAGNOSED, CaseStatus.NEEDS_MORE_EVIDENCE, CaseStatus.ANALYSIS_INCOMPLETE},
    CaseStatus.NEEDS_MORE_EVIDENCE: {CaseStatus.INVESTIGATING, CaseStatus.DISMISSED},
    CaseStatus.ANALYSIS_INCOMPLETE: {CaseStatus.INVESTIGATING, CaseStatus.DISMISSED},
    CaseStatus.DIAGNOSED: {CaseStatus.TICKETED, CaseStatus.INVESTIGATING, CaseStatus.DISMISSED},
    CaseStatus.TICKETED: {CaseStatus.IN_RESOLUTION, CaseStatus.VERIFYING},
    CaseStatus.IN_RESOLUTION: {CaseStatus.VERIFYING},
    CaseStatus.VERIFYING: {CaseStatus.CLOSED, CaseStatus.IN_RESOLUTION},
    CaseStatus.CLOSED: {CaseStatus.REOPENED},
    CaseStatus.DISMISSED: {CaseStatus.REOPENED},
}


class AuditEntry(BaseModel):
    at: datetime
    actor: str
    action: str
    detail: str = ""


class Case(BaseModel):
    id: str
    fingerprint: str
    title: str
    group: FaultGroup
    severity: Severity
    status: CaseStatus = CaseStatus.DETECTED
    robots: list[str] = Field(default_factory=list)
    subjects: list[str] = Field(default_factory=list)
    detector_codes: list[str] = Field(default_factory=list)
    journal_id: str | None = None
    window_from: datetime | None = None
    window_to: datetime | None = None
    occurrences: int = 1
    issue_report_id: str | None = None
    jira_key: str | None = None          # the Jira ticket made from the IssueReport (code faults only)
    jira_url: str | None = None
    version: int = 1
    created_at: datetime
    updated_at: datetime
    audit: list[AuditEntry] = Field(default_factory=list)

    @property
    def loop_stage(self) -> str:
        return LOOP_STAGE[self.status]

    def can(self, target: CaseStatus) -> bool:
        return target in ALLOWED[self.status]

    def transition(self, target: CaseStatus, actor: str, detail: str = "") -> None:
        if not self.can(target):
            raise InvalidTransition(self.status, target)
        now = datetime.now(UTC)
        self.audit.append(AuditEntry(at=now, actor=actor, action=f"{self.status}->{target}", detail=detail))
        self.status = target
        self.version += 1
        self.updated_at = now
