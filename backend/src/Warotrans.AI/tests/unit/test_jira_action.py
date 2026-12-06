"""Only code faults go to Jira, once per case, through the Host (the AI never holds the Jira credential)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import pytest

from warotrans_ai.application.case_service import CaseService, available_actions
from warotrans_ai.domain.case import Case, CaseStatus
from warotrans_ai.domain.errors import DomainError
from warotrans_ai.domain.taxonomy import FaultGroup, Severity


class FakeRepo:
    def __init__(self, case: Case, run: dict[str, Any]) -> None:
        self.case, self.run, self.approvals = case, run, {}

    def get_case(self, _id: str) -> Case:
        return self.case

    def save_case(self, case: Case, expected_version: int | None = None) -> None:
        self.case = case

    def latest_run(self, _id: str) -> dict[str, Any]:
        return self.run

    def latest_manifest(self, _id: str):  # type: ignore[no-untyped-def]
        raise LookupError

    def save_approval(self, a) -> None:  # type: ignore[no-untyped-def]
        self.approvals[a.id] = a

    def get_approval(self, i: str):  # type: ignore[no-untyped-def]
        return self.approvals[i]


class FakeHost:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def export_issue_to_jira(self, bearer: str, issue_id: str, body: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((issue_id, body))
        return {"key": "WTCP-7", "url": "https://x.atlassian.net/browse/WTCP-7"}


def _svc(owner: str, ticketed: bool = True) -> tuple[CaseService, FakeHost]:
    now = datetime.now(UTC)
    case = Case(id="case-9", fingerprint="fp", title="Nav2 aborts", group=FaultGroup.B_NAVIGATION_TRAFFIC,
                severity=Severity.S3_FUNCTIONAL, status=CaseStatus.TICKETED if ticketed else CaseStatus.DIAGNOSED,
                robots=["RBT-001", "RBT-002"], detector_codes=["NAV_ABORT_LOOP"], journal_id="j1",
                issue_report_id="iss-1" if ticketed else None, created_at=now, updated_at=now)
    run = {"diagnosis": {"owner": owner, "hypotheses": [{"title": "Goal sent outside the map"}]},
           "resolution": {"owner": owner}}
    host = FakeHost()
    return CaseService(FakeRepo(case, run), None, None, host), host  # type: ignore[arg-type]


def test_code_fault_goes_to_jira_once_through_the_host() -> None:
    svc, host = _svc("DEVELOPER")
    assert "PUSH_JIRA" in available_actions(svc.repo.get_case("case-9"), "TECHNICIAN")
    proposal = svc.propose_jira("case-9", "http://web")
    p = proposal["payload"]
    assert p["issueId"] == "iss-1"
    assert p["summary"].startswith("[RBT-001/RBT-002] Goal sent outside the map")
    assert p["links"] == {"AI case": "http://web/tech/incidents/case-9", "Replay": "http://web/tech/journals/j1"}
    a = svc.approve("case-9", "EXPORT_TO_JIRA", p, "tech", proposal["caseVersion"])
    case = svc.execute("case-9", a.id, p, "token", "tech")
    assert (case.jira_key, len(host.calls)) == ("WTCP-7", 1)
    assert "PUSH_JIRA" not in available_actions(case, "TECHNICIAN")
    with pytest.raises(DomainError):
        svc.propose_jira("case-9")


def test_non_code_fault_stays_an_issue_report() -> None:
    svc, _ = _svc("TECHNICIAN")
    with pytest.raises(DomainError, match="not a code fault"):
        svc.propose_jira("case-9")


def test_jira_needs_the_issue_report_first() -> None:
    svc, _ = _svc("DEVELOPER", ticketed=False)
    with pytest.raises(DomainError, match="IssueReport first"):
        svc.propose_jira("case-9")
