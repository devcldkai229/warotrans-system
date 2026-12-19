"""One Transport Request, two robots, several trips (2026-12-06 check): both robots' evidence and video reach the AI,
a knock-on from one robot to the other is a CONSEQUENCE, an independent fault of the second robot stays visible."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from warotrans_ai.agents.diagnostician.schema import DiagnosticianOut, HypothesisOut
from warotrans_ai.agents.evidence_investigator.schema import FactOut, InvestigatorOut
from warotrans_ai.agents.truth.checks import blocking_failures, check_report
from warotrans_ai.agents.truth.derived import intervals
from warotrans_ai.agents.truth.schema import AccountOut, AccountStatus, TruthOut
from warotrans_ai.agents.truth.truth_map import apply_accounting, build_truth_map
from warotrans_ai.detection.registry import run_detectors
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind, EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Severity, Subsystem
from warotrans_ai.evidence.journal_mapper import build_manifest

T0 = datetime(2026, 12, 6, 2, 0, 0, tzinfo=UTC)


def _iso(sec: float) -> str:
    return (T0 + timedelta(seconds=sec)).isoformat().replace("+00:00", "Z")


def _run(run_id: str, robot: str, job: str, start: float, end: float) -> dict[str, Any]:
    return {"id": run_id, "robotCode": robot, "sourceJobNo": job, "sourceRunStatus": "COMPLETED", "mapVersion": "V032",
            "startedAtUtc": _iso(start), "endedAtUtc": _iso(end), "trajectoryAvailable": False, "planCount": 0,
            "timeSyncErrorBoundMs": 40,
            "recordings": [{"id": f"rec-{run_id}", "cameraId": "front", "startedAtUtc": _iso(start + 1),
                            "endedAtUtc": _iso(end), "hasGaps": False,
                            "assets": [{"status": "READY"}, {"status": "READY"}]}]}


def test_every_trip_of_both_robots_brings_its_own_video_to_the_ai() -> None:
    replay = {"journalId": "j-2r", "requestCode": "R061226001", "fromUtc": _iso(0), "toUtc": _iso(900),
              "runs": [_run("r1", "RBT-001", "J1", 0, 300), _run("r2", "RBT-002", "J2", 5, 320),
                       _run("r3", "RBT-001", "J3", 310, 600), _run("r4", "RBT-002", "J4", 330, 650)]}
    m = build_manifest("j-2r", replay, [], {}, {})
    assert m.robots == ["RBT-001", "RBT-002"]
    videos = [i for i in m.items if i.attributes.get("event") == "recording"]
    assert sorted((v.robot, v.attributes["run_id"]) for v in videos) == [
        ("RBT-001", "r1"), ("RBT-001", "r3"), ("RBT-002", "r2"), ("RBT-002", "r4")]
    assert all(v.attributes["playable"] == 2 for v in videos)
    assert not any("no camera recording" in x for x in m.missing)


def _item(i: str, sec: float, kind: EvidenceKind, robot: str, summary: str, **attrs: Any) -> EvidenceItem:
    return EvidenceItem(id=i, kind=kind, at=T0 + timedelta(seconds=sec), source="host", summary=summary, robot=robot,
                        attributes=attrs)


def two_robot_incident() -> EvidenceManifest:
    """RBT-001 drops off the network holding its cells; RBT-002 waits behind it (knock-on); later RBT-002's lidar
    stalls on its own (independent)."""
    items = [
        _item("t1", 0, EvidenceKind.TRAJECTORY, "RBT-001", "RBT-001 trip J1", event="run"),
        _item("t2", 2, EvidenceKind.TRAJECTORY, "RBT-002", "RBT-002 trip J2", event="run"),
        _item("o1", 10, EvidenceKind.ROBOT_STATE, "RBT-001", "RBT-001 offline", event="offline", severity="ERROR"),
        _item("w1", 20, EvidenceKind.TRAFFIC, "RBT-002", "RBT-002 waits for cells", event="snapshot",
              waiting_reason="Capacity", blocking_owner="RBT-001", severity="WARNING"),
        _item("w2", 290, EvidenceKind.TRAFFIC, "RBT-002", "RBT-002 moves", event="snapshot", waiting_reason=None),
        _item("o2", 300, EvidenceKind.ROBOT_STATE, "RBT-001", "RBT-001 online", event="online", severity="INFO"),
        _item("s1", 400, EvidenceKind.ROBOT_STATE, "RBT-002", "RBT-002 lidar stale", event="sensor-stale",
              sensor="scan", silent_s=5, severity="ERROR"),
        _item("s2", 470, EvidenceKind.ROBOT_STATE, "RBT-002", "RBT-002 lidar back", event="sensor-recovered",
              sensor="scan", silent_s=70, severity="INFO"),
    ]
    return EvidenceManifest(id="m-2r", window_from=T0, window_to=T0 + timedelta(minutes=12),
                            robots=["RBT-001", "RBT-002"], capabilities={"RBT-001": ["scan"], "RBT-002": ["scan"]},
                            items=items)


def _hyp(hid: str, rank: int, supports: list[str]) -> HypothesisOut:
    return HypothesisOut(id=hid, rank=rank, title=f"{hid}", group=FaultGroup.D_CONNECTIVITY_INFRA,
                         subsystem=Subsystem.MQTT_LINK, mechanism="m", supports=supports, refutes=[], unknowns=[],
                         test_to_confirm="read the Pi journal")


def _report(accounting: list[AccountOut]) -> TruthOut:
    return TruthOut(
        investigation=InvestigatorOut(is_anomalous=True, anomaly="a", onset_at="", onset_evidence_ids=["o1"],
                                      onset_description="", facts=[FactOut(claim="offline", evidence_ids=["o1"])],
                                      missing_evidence=[], ordering_notes=""),
        diagnosis=DiagnosticianOut(hypotheses=[_hyp("H1", 1, ["o1", "o2"]), _hyp("H2", 2, ["w1", "w2"])],
                                   severity=Severity.S3_FUNCTIONAL, owner=Owner.TECHNICIAN,
                                   needs_more_evidence=False, reasoning_summary="r"),
        resolution=None, layers=[], accounting=accounting, knowledge_used=[], predictions=[], causal_chain=[], depth=None)


def test_both_robots_faults_and_the_knock_on_are_all_detected_and_measured() -> None:
    m = two_robot_incident()
    occ = {o.code: o for o in run_detectors(m)}
    assert {"ROBOT_OFFLINE_DURING_TRIP", "TRAFFIC_WAIT_TOO_LONG", "SENSOR_STALE"} <= set(occ)
    assert occ["ROBOT_OFFLINE_DURING_TRIP"].robots == ["RBT-001"]
    assert set(occ["TRAFFIC_WAIT_TOO_LONG"].robots) == {"RBT-001", "RBT-002"}      # who waited and behind whom
    assert occ["SENSOR_STALE"].robots == ["RBT-002"]
    tm = build_truth_map(m, list(occ.values()))
    assert {n.robot for n in tm.nodes if n.source == "detector"} == {"RBT-001", "RBT-002"}
    spans = {(iv.what, iv.subject) for iv in intervals(m)}
    assert any(s == "RBT-001" for _w, s in spans)


def test_a_knock_on_to_the_other_robot_is_a_consequence_and_its_own_fault_a_secondary_anomaly() -> None:
    m = two_robot_incident()
    occ = run_detectors(m)
    tm = build_truth_map(m, occ)
    node = {n.signature.split(":", 1)[1]: n for n in tm.nodes if n.source == "detector"}
    offline, wait, lidar = node["ROBOT_OFFLINE_DURING_TRIP"], node["TRAFFIC_WAIT_TOO_LONG"], node["SENSOR_STALE"]

    def acc(node_id: str, status: AccountStatus, hyp: str = "", cause: str = "") -> AccountOut:
        return AccountOut(node_id=node_id, status=status, hypothesis_id=hyp, cause_node_id=cause, note="")

    def rest(n: Any) -> AccountOut:      # the raw evidence groups: RBT-001's are H1, RBT-002's follow the wait/lidar
        if n.robot == "RBT-001":
            return acc(n.id, AccountStatus.ROOT, hyp="H1")
        return acc(n.id, AccountStatus.CONSEQUENCE, cause=offline.id if n.first <= wait.last else lidar.id)

    accounting = [rest(n) for n in tm.nodes if n.id not in (offline.id, wait.id, lidar.id)]
    good = _report([*accounting, acc(offline.id, AccountStatus.ROOT, hyp="H1"),
                    acc(wait.id, AccountStatus.CONSEQUENCE, cause=offline.id),      # RBT-002 held behind RBT-001
                    acc(lidar.id, AccountStatus.SECONDARY_ANOMALY)])                 # RBT-002's own lidar fault
    assert apply_accounting(tm, good.accounting, {"H1", "H2"}) == []
    assert not any("longest rule violation" in o.problem for o in check_report(good, m, tm))
    assert not blocking_failures(good, m, tm)

    # The wait cannot be the consequence of something that started after it (the lidar, 380 s later).
    wrong = _report([*accounting, acc(offline.id, AccountStatus.ROOT, hyp="H1"),
                     acc(wait.id, AccountStatus.CONSEQUENCE, cause=lidar.id),
                     acc(lidar.id, AccountStatus.SECONDARY_ANOMALY)])
    problems = apply_accounting(build_truth_map(m, occ), wrong.accounting, {"H1", "H2"})
    assert any(f"cannot be a consequence of {lidar.id}" in p for p in problems)
