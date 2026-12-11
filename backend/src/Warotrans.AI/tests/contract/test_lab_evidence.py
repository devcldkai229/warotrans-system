"""Evidence added for the 2026-11-25 technical E2E (Fault Injection Lab on the real robot), offline.

Every fault the Lab can inject must leave evidence the detectors read on a REAL journal (before, most detectors only
fired on synthetic scenarios), the lab's own events must never reach the AI, and in a journal with two robots every
finding must name the right robot.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from warotrans_ai.detection.registry import run_detectors
from warotrans_ai.domain.evidence import EvidenceKind
from warotrans_ai.evidence.journal_mapper import build_manifest

T0 = datetime(2026, 11, 25, 9, 0, 0, tzinfo=UTC)
RUN1, RUN2 = "11111111-run1", "22222222-run2"


def at(seconds: float) -> str:
    return (T0 + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z")


_n = 0


def core(etype: str, t: float, status: str | None = None, run: str | None = RUN2, robot: str | None = None,
         **payload: Any) -> dict[str, Any]:
    global _n
    _n += 1
    return {"id": f"ev{_n:04d}", "eventType": etype, "occurredAtUtc": at(t), "sourceSystem": "warotrans-core",
            "runId": run, "severity": "INFO", "category": "FLEET", "message": etype,
            "payload": {"sourceStatusCode": status, "robotCode": robot, "jobNo": "JOB-2", "requestCode": "TR-1",
                        "payload": payload}}


def robot_event(etype: str, t: float, robot: str = "RBT-002", run: str = RUN2, **payload: Any) -> dict[str, Any]:
    global _n
    _n += 1
    return {"id": f"ev{_n:04d}", "eventType": etype, "occurredAtUtc": at(t), "sourceSystem": f"robot:{robot}",
            "runId": run, "severity": "WARNING", "category": "HARDWARE", "message": etype, "payload": payload}


REPLAY = {"journalId": "jjjjjjjj-0001", "requestCode": "TR-1", "fromUtc": at(0), "toUtc": at(900),
          "runs": [{"id": RUN1, "robotCode": "RBT-001", "startedAtUtc": at(0), "endedAtUtc": at(900),
                    "sourceJobNo": "JOB-1", "sourceRunStatus": "COMPLETED"},
                   {"id": RUN2, "robotCode": "RBT-002", "startedAtUtc": at(0), "endedAtUtc": at(900),
                    "sourceJobNo": "JOB-2", "sourceRunStatus": "FAILED"}]}


def manifest(events: list[dict[str, Any]]):  # type: ignore[no-untyped-def]
    return build_manifest(REPLAY["journalId"], REPLAY, events, {}, {})


def codes(events: list[dict[str, Any]]) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for o in run_detectors(manifest(events)):
        out.setdefault(o.code, set()).update(r for r in o.robots if r)
    return out


def test_lab_events_never_reach_the_ai() -> None:
    m = manifest([core("lab.fault-injected", 10, "IOT-02", robot="RBT-002", title="Lidar stopped"),
                  core("lab.fault-cleared", 40, "IOT-02", robot="RBT-002")])
    assert not any("lab" in i.attributes.get("event_type", "") for i in m.items)
    assert all("IOT-02" not in i.summary for i in m.items)


def test_step_events_belong_to_the_robot_of_their_run() -> None:
    m = manifest([core("job.step-status-changed", 5, "EXECUTING", run=RUN1, stepType="MOVE", jobStepId="s1"),
                  core("job.step-status-changed", 6, "EXECUTING", run=RUN2, stepType="MOVE", jobStepId="s2")])
    steps = {i.attributes["id"]: i.robot for i in m.items if i.attributes.get("entity") == "STEP"}
    assert steps == {"s1": "RBT-001", "s2": "RBT-002"}
    assert m.capabilities == {"RBT-001": ["camera", "lidar"], "RBT-002": ["camera", "lidar"]}


def test_lidar_silence_is_a_sensor_stale_of_that_robot() -> None:
    found = codes([robot_event("sensor.stale", 30, sensor="lidar", silentS=5.1, declared=True),
                   robot_event("sensor.recovered", 55, sensor="lidar", silentS=25.0, declared=True)])
    assert found.get("SENSOR_STALE") == {"RBT-002"}


def test_clock_jump_from_anchor_events() -> None:
    found = codes([robot_event("clock.anchor", 60, offsetMs=1.2), robot_event("clock.anchor", 120, offsetMs=45001.2)])
    assert found.get("CLOCK_JUMP") == {"RBT-002"}


def test_fingerprint_refusal_is_a_map_mismatch() -> None:
    found = codes([core("traffic.decision", 30, "plan-rejected", robot="RBT-002", kind="plan-rejected",
                        code="semantic-reject-fingerprint", detail="robot=lab-wrong-bundle host=27e8c7d9af19")])
    assert "MAP_FINGERPRINT_MISMATCH" in found


def test_host_start_mid_trip() -> None:
    found = codes([core("job.status-changed", 5, "RUNNING", jobNo="JOB-2"),
                   core("host.started", 300, "RUNNING", robot="RBT-002", hostStartedAt=at(295))])
    assert "HOST_RESTART_MID_JOB" in found


def test_rejected_scan_is_a_wrong_container_scan() -> None:
    found = codes([core("staff.scan-rejected", 200, "MISMATCH", robot="RBT-002", scannedBarcode="CNT-0002",
                        expectedBarcode="CNT-0001", jobStepId="s3")])
    assert "WRONG_CONTAINER_SCAN" in found


def test_contradicting_late_result_is_a_stale_command_result() -> None:
    found = codes([core("robot.command-lifecycle", 100, "RESULT", robot="RBT-002", commandId="c1",
                        type="NAVIGATE_TO_POSE", outcome="SUCCEEDED"),
                   core("robot.command-lifecycle", 102, "STALE_RESULT", robot="RBT-002", commandId="c1",
                        type="NAVIGATE_TO_POSE", outcome="FAILED")])
    assert found.get("STALE_COMMAND_RESULT") == {"RBT-002"}


def test_nav2_aborts_retried_by_the_gateway_are_a_loop_of_that_robot() -> None:
    events = [robot_event("nav2.goal.aborted", 100 + 3 * k, goalId=f"g{k}") for k in range(4)]
    events.append(robot_event("nav2.goal.aborted", 400, robot="RBT-001", run=RUN1, goalId="other"))
    assert codes(events).get("NAV_ABORT_LOOP") == {"RBT-002"}


def test_a_nav_abort_loop_names_a_goal_far_from_the_step_endpoint() -> None:
    events = [robot_event("nav2.goal.aborted", 100 + 3 * k, goalId=f"g{k}", commandId="c1",
                          goal={"x": 40.0, "y": -30.0, "yaw": 0.0}, endpoint={"x": 1.0, "y": 2.0},
                          goalOffEndpointM=50.2) for k in range(4)]
    loop = [o for o in run_detectors(manifest(events)) if o.code == "NAV_ABORT_LOOP"]
    assert loop and "50.2 m from the step endpoint (1.0, 2.0)" in loop[0].detail


def test_frozen_move_that_times_out_is_move_stuck_of_the_frozen_robot() -> None:
    found = codes([core("job.step-status-changed", 10, "EXECUTING", run=RUN2, stepType="MOVE", jobStepId="s9"),
                   core("robot.command-lifecycle", 370, "RESULT", robot="RBT-002", commandId="c9",
                        type="NAVIGATE_TO_POSE", outcome="FAILED", errorCode="RESULT_TIMEOUT"),
                   core("job.step-status-changed", 371, "FAILED", run=RUN2, stepType="MOVE", jobStepId="s9")])
    assert found.get("MOVE_STUCK") == {"RBT-002"}


def test_the_failure_that_ends_a_frozen_move_does_not_explain_it() -> None:
    # Lab NAV-02: the gateway accepts the MOVE, never drives, and reports FAILED when the freeze ends.
    found = codes([core("job.step-status-changed", 5, "EXECUTING", run=RUN2, stepType="MOVE", jobStepId="s9"),
                   core("robot.command-lifecycle", 370, "RESULT", robot="RBT-002", commandId="c9",
                        type="NAVIGATE_TO_POSE", outcome="FAILED", errorCode="NAVIGATION_FAILED"),
                   core("job.step-status-changed", 372, "FAILED", run=RUN2, stepType="MOVE", jobStepId="s9")])
    assert found.get("MOVE_STUCK") == {"RBT-002"}
    # The gateway's idle gate (no traffic command: COMMAND_FINISHED) all along does not explain it either.
    idle = [robot_event("gate", 10 + 10 * k, open=False, reason="COMMAND_FINISHED", changed=k == 0) for k in range(36)]
    found = codes(idle + [core("job.step-status-changed", 5, "EXECUTING", run=RUN2, stepType="MOVE", jobStepId="s9"),
                          core("job.step-status-changed", 372, "FAILED", run=RUN2, stepType="MOVE", jobStepId="s9")])
    assert found.get("MOVE_STUCK") == {"RBT-002"}
    # A failure early in the step still explains the stop (its own detector reports it).
    early = codes([core("job.step-status-changed", 5, "EXECUTING", run=RUN2, stepType="MOVE", jobStepId="s9"),
                   core("robot.command-lifecycle", 40, "RESULT", robot="RBT-002", commandId="c9",
                        type="NAVIGATE_TO_POSE", outcome="FAILED", errorCode="NAVIGATION_FAILED"),
                   core("job.step-status-changed", 372, "FAILED", run=RUN2, stepType="MOVE", jobStepId="s9")])
    assert "MOVE_STUCK" not in early


def test_items_of_two_robots_stay_apart() -> None:
    m = manifest([core("job.step-status-changed", 5, "EXECUTING", run=RUN1, stepType="MOVE", jobStepId="s1"),
                  robot_event("sensor.stale", 30, sensor="lidar", silentS=6.0, declared=True)])
    by_robot = {i.robot for i in m.items if i.kind in (EvidenceKind.DOMAIN_EVENT, EvidenceKind.ROBOT_STATE)}
    assert by_robot == {"RBT-001", "RBT-002"}


def test_each_run_lists_its_camera_footage() -> None:
    replay = {**REPLAY, "runs": [dict(REPLAY["runs"][1], recordings=[
        {"id": "rec1", "cameraId": "front", "startedAtUtc": at(10), "endedAtUtc": at(300), "hasGaps": True,
         "assets": [{"id": "a1", "status": "READY"}, {"id": "a2", "status": "PROCESSING"}]}])]}
    m = build_manifest(replay["journalId"], replay, [], {}, {})
    video = m.item("video:rec1")
    assert video is not None and video.robot == "RBT-002"
    assert (video.attributes["segments"], video.attributes["playable"], video.attributes["has_gaps"]) == (2, 1, True)
    assert not any("no camera recording" in x for x in m.missing)


def test_gate_closed_with_a_grant_for_minutes_is_a_gate_block() -> None:
    events = [robot_event("gate", 10, open=True, reason="OK", changed=True)]
    events += [robot_event("gate", 17 + 10 * k, open=False, reason="OUTSIDE_RESERVATION", changed=k == 0) for k in range(5)]
    assert codes(events).get("GATE_BLOCK_WITH_GRANT") == {"RBT-002"}
    waiting = [robot_event("gate", 17 + 10 * k, open=False, reason="NO_GRANT", changed=k == 0) for k in range(5)]
    assert "GATE_BLOCK_WITH_GRANT" not in codes(waiting)


def test_a_late_canceled_answering_the_hosts_cancel_is_not_stale() -> None:
    found = codes([core("robot.command-lifecycle", 600, "RESULT", robot="RBT-002", commandId="c2",
                        type="NAVIGATE_TO_POSE", outcome="FAILED", errorCode="RESULT_TIMEOUT"),
                   core("robot.command-lifecycle", 600.1, "STALE_RESULT", robot="RBT-002", commandId="c2",
                        type="NAVIGATE_TO_POSE", outcome="CANCELED")])
    assert "STALE_COMMAND_RESULT" not in found


def test_periodic_samples_do_not_count_as_news() -> None:
    from warotrans_ai.interfaces.worker.main import significant
    events = [{"eventType": "clock.anchor"}, {"eventType": "gate", "payload": {"changed": False}},
              {"eventType": "gate", "payload": {"changed": True}}, {"eventType": "job.status-changed"}]
    assert significant(events) == 2


def test_one_far_off_clock_anchor_in_a_short_trip_is_a_clock_jump() -> None:
    found = codes([robot_event("clock.anchor", 50, offsetMs=45000.0, errorBoundMs=5.0, synchronized=True)])
    assert found.get("CLOCK_JUMP") == {"RBT-002"}
    assert "CLOCK_JUMP" not in codes([robot_event("clock.anchor", 50, offsetMs=12.0, synchronized=True)])


def _decision(t: float, kind: str, code: str, detail: str, robot: str = "RBT-002") -> dict[str, Any]:
    return core("traffic.decision", t, kind, robot=robot, kind=kind, code=code, detail=detail)


def _quarantine_detail(events: list[dict[str, Any]]) -> str:
    hits = [o for o in run_detectors(manifest(events)) if o.code == "ROBOT_QUARANTINED"]
    assert len(hits) == 1
    return hits[0].detail


def test_a_quarantine_ends_at_the_hosts_reconcile_not_at_the_end_of_the_window() -> None:
    # There is no "quarantine-lifted" event: the Host lifts it with recover-online, recover-loc, op-release or a
    # reconcile. Before, every quarantine lasted to the end of the evidence (here 900 s).
    q = _decision(100, "quarantined", "quarantine", "OFFLINE")
    assert "for 45 s; lifted by reconcile" in _quarantine_detail([q, _decision(145, "recovery", "reconcile", "ok")])
    assert "for 60 s; lifted by recover-online" in _quarantine_detail(
        [q, _decision(160, "recovery", "recover-online", "OFFLINE")])
    assert "lifted by reconcile-robot" in _quarantine_detail(
        [q, _decision(140, "released", "reconcile-robot", "executing"),
         _decision(150, "released", "reconcile-robot", "released:c1")])


def test_an_unlifted_quarantine_is_a_lower_bound_and_another_robots_lift_does_not_count() -> None:
    q = _decision(100, "quarantined", "quarantine", "OFFLINE")
    detail = _quarantine_detail([q, _decision(120, "recovery", "recover-online", "", robot="RBT-001")])
    assert "at least 800 s" in detail and "still quarantined" in detail


def test_a_short_quarantine_lifted_in_time_is_not_reported() -> None:
    events = [_decision(100, "quarantined", "quarantine", "LOCALIZATION_LOSS"),
              _decision(110, "recovery", "recover-loc", "")]
    assert "ROBOT_QUARANTINED" not in codes(events)


def test_a_gate_failing_closed_on_link_down_is_not_a_gate_fault() -> None:
    events = [robot_event("gate", 10, open=True, reason="OK", changed=True)]
    events += [robot_event("gate", 17 + 10 * k, open=False, reason="LINK_DOWN", changed=k == 0) for k in range(10)]
    assert "GATE_BLOCK_WITH_GRANT" not in codes(events)


def test_stale_epoch_is_a_gate_fault_only_when_it_lasts_a_minute() -> None:
    short = [robot_event("gate", 17 + 10 * k, open=False, reason="STALE_EPOCH", changed=k == 0) for k in range(3)]
    short.append(robot_event("gate", 50, open=True, reason="OK", changed=True))
    assert "GATE_BLOCK_WITH_GRANT" not in codes(short)
    long = [robot_event("gate", 17 + 10 * k, open=False, reason="STALE_EPOCH", changed=k == 0) for k in range(8)]
    long.append(robot_event("gate", 100, open=True, reason="OK", changed=True))
    assert codes(long).get("GATE_BLOCK_WITH_GRANT") == {"RBT-002"}


def test_lab_breakdown_gate_reason_looks_like_a_real_drive_fault() -> None:
    """PR-01 closes the robot's gate with LAB_DRIVE_FAULT: the AI must see a drive fault, not that it was a lab test."""
    from warotrans_ai.evidence.journal_mapper import map_event

    item = map_event({"id": "g1", "eventType": "gate", "sourceSystem": "robot:RBT-002", "occurredAtUtc": at(5),
                      "message": "gate closed: LAB_DRIVE_FAULT", "payload": {"open": False, "reason": "LAB_DRIVE_FAULT"}})
    assert item is not None
    assert item.attributes["reason"] == "DRIVE_FAULT"
    assert "LAB" not in item.summary
