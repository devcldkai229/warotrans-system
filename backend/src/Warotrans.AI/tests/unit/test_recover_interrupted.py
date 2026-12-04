"""A case left INVESTIGATING by a process that died is recovered by the worker, never stuck for ever (lab 2026-11-25)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from warotrans_ai.application.case_service import CaseService
from warotrans_ai.domain.case import Case, CaseStatus
from warotrans_ai.domain.taxonomy import FaultGroup, Severity


class Repo:
    def __init__(self, cases: list[Case]) -> None:
        self.cases = {c.id: c for c in cases}

    def list_cases(self, status: str | None = None, limit: int = 100) -> list[Case]:
        return [c for c in self.cases.values() if status is None or c.status.value == status]

    def save_case(self, case: Case, expected_version: int | None = None) -> None:
        self.cases[case.id] = case


def _case(cid: str, age: timedelta) -> Case:
    t = datetime.now(UTC) - age
    return Case(id=cid, fingerprint=cid, title="t", group=FaultGroup.B_NAVIGATION_TRAFFIC,
                severity=Severity.S3_FUNCTIONAL, status=CaseStatus.INVESTIGATING, robots=["RBT-002"],
                detector_codes=["SENSOR_STALE"], journal_id="j1", created_at=t, updated_at=t)


def test_only_an_old_investigation_is_marked_interrupted() -> None:
    repo = Repo([_case("old", timedelta(minutes=30)), _case("running", timedelta(seconds=20))])
    done = CaseService(repo, None, None, None).recover_interrupted(timedelta(minutes=10))  # type: ignore[arg-type]
    assert [c.id for c in done] == ["old"]
    assert repo.cases["old"].status == CaseStatus.ANALYSIS_INCOMPLETE
    assert repo.cases["running"].status == CaseStatus.INVESTIGATING
