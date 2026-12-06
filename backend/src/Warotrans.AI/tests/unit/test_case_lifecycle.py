"""Closed-loop case state machine and server-issued approvals."""

from datetime import UTC, datetime, timedelta

import pytest

from warotrans_ai.domain.approval import Approval
from warotrans_ai.domain.case import Case, CaseStatus
from warotrans_ai.domain.errors import ApprovalInvalid, InvalidTransition
from warotrans_ai.domain.taxonomy import FaultGroup, Severity


def _case() -> Case:
    now = datetime.now(UTC)
    return Case(id="case-1", fingerprint="fp", title="t", group=FaultGroup.B_NAVIGATION_TRAFFIC,
                severity=Severity.S3_FUNCTIONAL, created_at=now, updated_at=now)


def test_full_loop_detect_to_closed_and_reopen() -> None:
    c = _case()
    for s in (CaseStatus.INVESTIGATING, CaseStatus.DIAGNOSED, CaseStatus.TICKETED, CaseStatus.IN_RESOLUTION,
              CaseStatus.VERIFYING, CaseStatus.CLOSED, CaseStatus.REOPENED):
        c.transition(s, "tech")
    assert c.loop_stage == "DETECT"
    assert c.version == 8
    assert len(c.audit) == 7


def test_cannot_skip_diagnosis_or_close_without_verification() -> None:
    c = _case()
    with pytest.raises(InvalidTransition):
        c.transition(CaseStatus.TICKETED, "tech")
    c.transition(CaseStatus.INVESTIGATING, "tech")
    c.transition(CaseStatus.DIAGNOSED, "ai")
    with pytest.raises(InvalidTransition):
        c.transition(CaseStatus.CLOSED, "tech")


def _approval(payload: dict[str, object]) -> Approval:
    return Approval(id="a", case_id="case-1", action="CREATE_ISSUE_REPORT", payload=payload,
                    payload_sha256=Approval.hash_payload(payload), approver="tech", expected_case_version=3,
                    expires_at=datetime.now(UTC) + timedelta(minutes=15))


def test_approval_rejects_tampered_payload_stale_case_expiry_and_reuse() -> None:
    p = {"issueType": "ROBOT", "description": "x"}
    a = _approval(p)
    a.check_usable(p, 3)
    with pytest.raises(ApprovalInvalid):
        a.check_usable({**p, "description": "y"}, 3)
    with pytest.raises(ApprovalInvalid):
        a.check_usable(p, 4)
    with pytest.raises(ApprovalInvalid):
        a.check_usable(p, 3, now=datetime.now(UTC) + timedelta(hours=1))
    a.used_at = datetime.now(UTC)
    with pytest.raises(ApprovalInvalid):
        a.check_usable(p, 3)
