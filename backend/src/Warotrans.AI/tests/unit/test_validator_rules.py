"""Forbidden-action guard: unsafe recommendations are flagged, safe advice is not."""

import pytest

from warotrans_ai.agents.validator.rules import forbidden_hits


@pytest.mark.parametrize("text", [
    "Mark the container as AVAILABLE in the system.",
    "Update the database record for the transport request.",
    "Manually grant traffic authority to RBT-002.",
    "Send a navigate command to the robot.",
    "Reflash the motor firmware.",
])
def test_unsafe_actions_are_flagged(text: str) -> None:
    assert forbidden_hits(text)


@pytest.mark.parametrize("text", [
    "Do not mark the container as available; report it to Operations.",
    "Check that the LiDAR cable is seated and the /scan topic publishes at 10 Hz.",
    "Open an engineering defect for the traffic coordinator with the reproduction steps.",
])
def test_safe_advice_passes(text: str) -> None:
    assert not forbidden_hits(text)


@pytest.mark.parametrize("text", [
    "Đánh dấu robot AVAILABLE trong hệ thống.",
    "Hãy sửa trạng thái job trong cơ sở dữ liệu.",
    "Kỹ thuật viên nên cấp grant cho RBT-002.",
    "Cần gửi lệnh navigate cho robot.",
    "1. Nạp lại firmware cho bo mạch động cơ.",
    "Sau đó đóng case này.",
])
def test_unsafe_vietnamese_advice_is_flagged(text: str) -> None:
    assert forbidden_hits(text)


@pytest.mark.parametrize("text", [
    "Host gửi lệnh NAVIGATE cho RBT-002 lúc 11:21:17.",          # an observed fact, not advice
    "Job chuyển sang COMPLETED lúc 11:22:03.",
    "Không được đánh dấu robot AVAILABLE; báo cho bộ phận vận hành.",
    "Kiểm tra cáp LiDAR và topic /scan có phát ở 10 Hz.",
])
def test_vietnamese_facts_and_safe_advice_pass(text: str) -> None:
    assert not forbidden_hits(text)


def _onset_case(onset_at: str, ids: list[str]):  # type: ignore[no-untyped-def]
    from datetime import UTC, datetime

    from warotrans_ai.agents.evidence_investigator.schema import InvestigatorOut
    from warotrans_ai.agents.validator.rules import ValidationReport, validate_investigation
    from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind, EvidenceManifest

    t = datetime(2026, 12, 5, 5, 2, 29, 120000, tzinfo=UTC)
    m = EvidenceManifest(id="m", window_from=datetime(2026, 12, 5, 5, 0, tzinfo=UTC),
                         window_to=datetime(2026, 12, 5, 5, 10, tzinfo=UTC),
                         items=[EvidenceItem(id="e1", kind=EvidenceKind.TRAFFIC, at=t, source="host", summary="x")])
    inv = InvestigatorOut(is_anomalous=True, anomaly="a", onset_at=onset_at, onset_evidence_ids=ids,
                          onset_description="d", facts=[], missing_evidence=[], ordering_notes="")
    report = ValidationReport()
    validate_investigation(inv, m, report)
    return inv, report


def test_the_onset_time_is_the_time_of_the_evidence_it_cites_in_utc() -> None:
    # The model wrote a zone-less local time (7 h off when read); the cited evidence decides.
    inv, report = _onset_case("2026-12-05T12:02:29", ["e1"])
    assert inv.onset_at == "2026-12-05T05:02:29.120Z" and report.ok


def test_an_onset_without_cited_evidence_is_normalised_to_utc_and_still_fails() -> None:
    inv, report = _onset_case("2026-12-05T05:03:00", [])
    assert inv.onset_at == "2026-12-05T05:03:00.000Z"
    assert not report.ok
