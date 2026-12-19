"""A report against the evidence it cites: the mistakes a reader found by hand in the lab report of R191226001."""

from __future__ import annotations

from typing import Any

from test_truth_agent import _acc, _item, manifest

from warotrans_ai.agents.truth.checks import check_report, weight
from warotrans_ai.agents.truth.consistency import (
    fix_destinations,
    is_the_incident_itself,
    proves_the_fix,
    split_criteria,
)
from warotrans_ai.agents.truth.qualify import qualify
from warotrans_ai.agents.truth.schema import AccountStatus, LayerCheckOut, TruthOut
from warotrans_ai.agents.truth.truth_map import build_truth_map
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind, EvidenceManifest
from warotrans_ai.evidence.enrich import enrich

STEP, STATE, LOG, CMD = (EvidenceKind.DOMAIN_EVENT, EvidenceKind.ROBOT_STATE, EvidenceKind.LOG, EvidenceKind.COMMAND)
BLACK_BOX = "\n".join([
    "04:00:50.300 INFO [robot_gateway] [HoldReplan] commandId=c1 held 6s; asking Nav2 for a new path (1/20)",
    "04:00:50.301 INFO [robot_gateway] [Nav2CancelRequested] commandId=c1 reason=REPLAN",
    "04:00:50.330 ERROR [bt_navigator] Failed to get result for follow_path in node halt!"])


def _log(eid: str, sec: float, logger: str, text: str, robot: str = "RBT-001", event: str = "robot.log",
         severity: str = "ERROR") -> EvidenceItem:
    it = _item(eid, sec, LOG, f"{robot} reported {event} ({severity})", event=event, logger=logger, severity=severity)
    it.robot, it.untrusted_text = robot, text
    return it


def _step(eid: str, sec: float, position: int, status: str, target: str | None, step_id: str) -> EvidenceItem:
    it = _item(eid, sec, STEP, f"Step {position}/20 Move to Storage Location of J191226001 {status}", event="status",
               entity="STEP", id=step_id, status=status, position=position, count=20, severity="INFO",
               **({"target": target} if target else {}))
    it.robot, it.subject = "RBT-001", "J191226001"
    return it


def trip() -> EvidenceManifest:
    def state(eid: str, sec: float, summary: str, robot: str = "RBT-001", **a: Any) -> EvidenceItem:
        it = _item(eid, sec, STATE, summary, **a)
        it.robot = robot
        return it

    def command(eid: str, sec: float, status: str) -> EvidenceItem:
        it = _item(eid, sec, CMD, f"NAVIGATE_TO_POSE RBT-001 {status}", event="command", command_id="c1",
                   type="NAVIGATE_TO_POSE", status=status, step_id="s10", severity="INFO")
        it.robot = "RBT-001"
        return it

    m = manifest()
    m.robots = ["RBT-001", "RBT-002"]
    m.items = enrich(sorted([
        _step("s10a", 44, 10, "EXECUTING", None, "s10"), command("k1", 44.1, "ACK_ACCEPTED"),
        _log("nav", 50.333, "bt_navigator", "Failed to get result for follow_path in node halt!"),
        _log("box", 50.335, "", BLACK_BOX, event="robot.blackbox", severity="WARNING"),
        state("cancel", 50.336, "Nav2 goal CANCELED", event="nav2.goal.canceled", command_id="c1", severity="WARNING"),
        state("lost", 57.88, "localization.lost", event="localization.lost", severity="WARNING"),
        _log("ekf", 62.1, "ekf_filter_node", "Failed to meet update rate! Took 0.0417 seconds."),
        _step("s10b", 77, 10, "COMPLETED", "EP-SHELF-A-1", "s10"), command("k2", 77, "RESULT"),
        _log("ctl", 90, "controller_server", "Control loop missed its desired rate of 10.0000 Hz", severity="WARNING"),
        _step("s17", 134, 17, "EXECUTING", "EP-SHELF-B-1", "s17"),
        state("cancel2", 127, "Nav2 goal CANCELED", "RBT-002", event="nav2.goal.canceled", command_id="c9",
              severity="WARNING"),
    ], key=lambda i: i.at))
    return m


def report(m: EvidenceManifest, title: str, anomaly: str, supports: list[str]) -> TruthOut:
    from test_truth_agent import _h1_report

    nodes = build_truth_map(m, []).nodes
    out = _h1_report(title, supports, [_acc(n.id, AccountStatus.ROOT, "H1") for n in nodes])
    out.investigation.anomaly = anomaly
    out.investigation.onset_evidence_ids = ["nav"]
    return out


def by_id(m: EvidenceManifest) -> dict[str, EvidenceItem]:
    return {i.id: i for i in m.items}


def test_a_step_and_its_commands_name_the_destination_saved_later() -> None:
    it = by_id(trip())
    assert it["s10a"].attributes["target"] == "EP-SHELF-A-1" and it["s10a"].summary.endswith("→ EP-SHELF-A-1")
    assert it["k1"].summary.endswith("for Step 10/20 → EP-SHELF-A-1")


def test_a_cancelled_goal_says_who_cancelled_it_and_its_echo_is_no_error() -> None:
    m = trip()
    it = by_id(m)
    assert it["cancel"].attributes["cancel_reason"] == "REPLAN" and "held 6s" in it["cancel"].summary
    assert it["nav"].attributes["echo_of"] == "cancel" and it["nav"].attributes["severity"] == "INFO"
    assert it["nav"].attributes["logged_as"] == "ERROR"
    assert it["cancel2"].attributes["cancel_reason"] == "not recorded"
    labels = " | ".join(n.label for n in build_truth_map(m, []).nodes)
    assert "Step 10/20 → EP-SHELF-A-1" in labels and "REPLAN (held 6s" in labels
    assert "bt_navigator" not in labels                                  # the echo is not a fault of its own
    assert "2 different nodes of RBT-001 missed their own update rate (controller_server, ekf_filter_node)" in labels


def test_the_wrong_shelf_is_corrected_from_the_step_record() -> None:
    m = trip()
    out = report(m, "t", "RBT-001 bị gián đoạn khi thực thi bước MOVE tới EP-SHELF-B-1.", ["nav", "cancel"])
    out.investigation.facts[0].claim = "Step 10/20 đi tới SHELF-B-1. Step 17/20 đi tới SHELF-B-1."
    fixed, notes = fix_destinations(out, m)
    assert "EP-SHELF-A-1" in fixed.investigation.anomaly and "B-1" not in fixed.investigation.anomaly
    assert fixed.investigation.facts[0].claim == "Step 10/20 đi tới SHELF-A-1. Step 17/20 đi tới SHELF-B-1."
    assert len(notes) == 2 and fix_destinations(fixed, m)[1] == []


def test_a_cause_that_shows_after_the_failure_is_refused_even_when_cited_next_to_it() -> None:
    m = trip()
    tm = build_truth_map(m, [])
    late = report(m, "Bất ổn localization/EKF làm Nav2 hủy goal", "x", ["nav", "cancel", "lost", "ekf"])
    found = check_report(late, m, tm)
    assert any("an effect cannot start first" in o.problem and o.target == "H1" for o in found)
    right = report(m, "Gateway hủy goal để xin đường mới (REPLAN)", "x", ["cancel", "box"])
    assert not any("cannot start first" in o.problem for o in check_report(right, m, tm))
    assert weight(check_report(right, m, tm))[0] < weight(found)[0]      # so a revision like this one is kept


def test_another_robot_is_called_fine_only_when_it_was() -> None:
    m = trip()
    out = report(m, "Gateway hủy goal", "RBT-001 dừng lại. RBT-002 vẫn hoàn thành trip bình thường.", ["cancel", "box"])
    assert any("calls RBT-002 fine" in o.problem for o in check_report(out, m, build_truth_map(m, [])))
    out.layers = [LayerCheckOut(layer="BACKEND/TRAFFIC", verdict="RULED_OUT", reason="r", evidence_ids=["cancel2"]),
                  LayerCheckOut(layer="NETWORK", verdict="RULED_OUT", reason="r", evidence_ids=["k2"])]
    qualify(out, m, "vi")
    assert "RBT-002 không hoàn toàn bình thường" in out.investigation.facts[-1].claim
    assert [la.verdict for la in out.layers] == ["NOT_CHECKABLE", "RULED_OUT"]
    m.items = [i for i in m.items if i.id != "cancel2"]
    assert not any("calls RBT-002 fine" in o.problem for o in check_report(out, m, build_truth_map(m, [])))


def test_fixed_means_the_next_trips_not_knowing_the_cause() -> None:
    cause = ["Có đủ chuỗi log để xác định rõ sự kiện nào đến trước.", "Có thể kết luận H1 hay H2 mạnh hơn."]
    assert split_criteria([*cause, "10 chuyến tiếp theo không có goal bị hủy"]) == (
        ["10 chuyến tiếp theo không có goal bị hủy"], cause)
    assert not proves_the_fix(cause)
    assert is_the_incident_itself("14:19:44..14:20:17 UTC") and not is_the_incident_itself("24 giờ hoặc 10 chuyến")
    m = trip()
    out = report(m, "Gateway hủy goal", "x", ["cancel", "box"])
    assert out.resolution is not None
    out.resolution.verification.pass_criteria = cause
    out.resolution.verification.monitoring_window = "14:19:44..14:20:17 UTC"
    qualify(out, m, "vi")
    ver = out.resolution.verification
    assert ver.pass_criteria == ["Trong 10 chuyến tiếp theo của RBT-001 trên cùng tuyến, không lặp lại: "
                                 "`nav2.goal.canceled`."]
    assert "Có thể kết luận H1" in ver.method and "10 chuyến" in ver.monitoring_window
