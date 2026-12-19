"""Generic report hardening (addendum 2026-12-06): code-measured intervals, a slow resume as a secondary anomaly,
absence-only rule-outs, self-refuting citations, a plan for every anomaly, epistemic status, blind knowledge."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from warotrans_ai.agents.diagnostician.schema import DiagnosticianOut, HypothesisOut
from warotrans_ai.agents.evidence_investigator.schema import FactOut, InvestigatorOut
from warotrans_ai.agents.truth.derived import intervals, measured_block, resume_delayed
from warotrans_ai.agents.truth.qualify import (
    drop_self_refutes,
    fallback_resolution,
    hypothesis_status,
    qualify,
    qualify_layers,
)
from warotrans_ai.agents.truth.runner import _validate, overview
from warotrans_ai.agents.truth.schema import LayerCheckOut, TruthOut
from warotrans_ai.agents.truth.truth_map import Accounting, build_truth_map
from warotrans_ai.agents.validator import rules
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind, EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Severity, Subsystem
from warotrans_ai.knowledge.cards import LAB_HINT, load_cards

T0 = datetime(2026, 12, 5, 4, 0, 0, tzinfo=UTC)


def _item(i: str, sec: float, kind: EvidenceKind, summary: str, robot: str = "RBT-001", **attrs: Any) -> EvidenceItem:
    return EvidenceItem(id=i, kind=kind, at=T0 + timedelta(seconds=sec), source="host", summary=summary,
                        robot=robot, attributes=attrs)


def _job(i: str, sec: float, status: str) -> EvidenceItem:
    return _item(i, sec, EvidenceKind.DOMAIN_EVENT, f"job {status}", event="status", entity="JOB", id="JOB-7",
                 status=status, severity="WARNING" if status != "RUNNING" else "INFO")


def healed_manifest(sensor: bool = False, resume_at: float = 600) -> EvidenceManifest:
    """A fault that heals (link loss, or a sensor stall), then the job stays halted until `resume_at`."""
    if sensor:
        fault = [_item("s1", 10, EvidenceKind.ROBOT_STATE, "lidar stale", event="sensor-stale", sensor="scan",
                       severity="ERROR"),
                 _item("s2", 70, EvidenceKind.ROBOT_STATE, "lidar back", event="sensor-recovered", sensor="scan",
                       severity="INFO")]
    else:
        fault = [_item("o1", 10, EvidenceKind.ROBOT_STATE, "robot offline", event="offline", severity="ERROR"),
                 _item("q1", 11, EvidenceKind.TRAFFIC, "quarantined", event="quarantined", reason="OFFLINE",
                       severity="ERROR"),
                 _item("o2", 80, EvidenceKind.ROBOT_STATE, "robot online", event="online", severity="INFO"),
                 _item("q2", 81, EvidenceKind.TRAFFIC, "recovered", event="released", code="recover-online",
                       severity="INFO")]
    items = [*fault, _job("j1", 12, "PAUSED"), _job("j2", 140, "RECOVERY_REQUIRED"), _job("j3", resume_at, "RUNNING"),
             _item("x1", 300, EvidenceKind.ROBOT_STATE, "other robot fine", robot="RBT-002", event="heartbeat",
                   severity="INFO")]
    return EvidenceManifest(id="m", window_from=T0, window_to=T0 + timedelta(minutes=15),
                            robots=["RBT-001", "RBT-002"], items=items)


def test_intervals_measure_each_span_apart() -> None:
    ivs = {iv.what: iv for iv in intervals(healed_manifest())}
    assert ivs["offline"].seconds(T0) == 70
    assert ivs["quarantine"].end_id == "q2"
    job = ivs["job-halted"]
    assert job.path == ["PAUSED", "RECOVERY_REQUIRED", "RUNNING"] and job.seconds(T0) == 588
    text = measured_block(healed_manifest())
    assert "offline RBT-001" in text and "= 70 s" in text and "9 min 48 s" in text


def test_a_job_left_halted_after_any_healed_fault_is_a_secondary_anomaly() -> None:
    for m in (healed_manifest(), healed_manifest(sensor=True)):
        facts = resume_delayed(m)
        assert len(facts) == 1 and facts[0].signature == "derived:resume-delayed"
        assert "JOB JOB-7 stayed PAUSED → RECOVERY_REQUIRED" in facts[0].label
    assert resume_delayed(healed_manifest(resume_at=120)) == []       # resumed within the grace: nothing to say


def test_the_slow_resume_is_on_the_truth_map_but_need_not_be_the_root() -> None:
    tm = build_truth_map(healed_manifest(), [])
    f = [n for n in tm.nodes if n.signature == "derived:resume-delayed"]
    assert f and Accounting.SECONDARY_ANOMALY.value == "SECONDARY_ANOMALY"
    assert "MEASURED INTERVALS" in overview(healed_manifest(), [], tm)


def _hyp(hid: str, rank: int, supports: list[str], refutes: list[str] | None = None, test: str = "check it") -> Any:
    return HypothesisOut(id=hid, rank=rank, title=f"{hid} title", group=FaultGroup.D_CONNECTIVITY_INFRA,
                         subsystem=Subsystem.NAV2, mechanism="m", supports=supports, refutes=refutes or [],
                         unknowns=[], test_to_confirm=test)


def _out(hyps: list[Any], layers: list[LayerCheckOut] | None = None, anomalous: bool = True) -> TruthOut:
    return TruthOut(
        investigation=InvestigatorOut(is_anomalous=anomalous, anomaly="a", onset_at="", onset_evidence_ids=["o1"],
                                      onset_description="", facts=[FactOut(claim="offline", evidence_ids=["o1"])],
                                      missing_evidence=[], ordering_notes=""),
        diagnosis=DiagnosticianOut(hypotheses=hyps, severity=Severity.S3_FUNCTIONAL, owner=Owner.TECHNICIAN,
                                   needs_more_evidence=False, reasoning_summary="r"),
        resolution=None, layers=layers or [], accounting=[], knowledge_used=[], predictions=[], causal_chain=[], depth=None)


def test_a_layer_ruled_out_without_evidence_is_only_not_checkable() -> None:
    out = _out([_hyp("H1", 1, ["o1", "q1"])], layers=[
        LayerCheckOut(layer="robot hardware", verdict="RULED_OUT", reason="no sign of a motor fault", evidence_ids=[]),
        LayerCheckOut(layer="network", verdict="SUPPORTED", reason="offline", evidence_ids=["o1"]),
        LayerCheckOut(layer="backend/traffic", verdict="RULED_OUT", reason="other robot fine", evidence_ids=["x1"])])
    notes = qualify_layers(out, "vi")
    verdicts = {la.layer: la.verdict for la in out.layers}
    assert verdicts == {"robot hardware": "NOT_CHECKABLE", "network": "SUPPORTED", "backend/traffic": "RULED_OUT"}
    assert out.layers[0].reason.startswith("Không có bằng chứng loại trừ") and len(notes) == 1


def test_an_item_cannot_argue_for_and_against_the_same_hypothesis() -> None:
    out = _out([_hyp("H1", 1, ["o1", "q1"], refutes=["q1", "x1"])])
    assert drop_self_refutes(out) and out.diagnosis.hypotheses[0].refutes == ["x1"]


def test_epistemic_status_is_computed_never_confirmed() -> None:
    m = healed_manifest()
    out = _out([_hyp("H1", 1, ["o1", "q1", "o2"]), _hyp("H2", 2, ["x1"]), _hyp("H3", 3, ["o1"], refutes=["x1", "o2"])])
    status = hypothesis_status(out, m)
    assert status == {"H1": "SUPPORTED", "H2": "POSSIBLE", "H3": "CONTRADICTED"}
    assert hypothesis_status(out, m, blocked_h1=True)["H1"] == "POSSIBLE"
    assert "CONFIRMED" not in status.values()


def test_an_anomaly_without_a_plan_fails_validation_and_gets_a_targeted_one() -> None:
    m = healed_manifest()
    out = _out([_hyp("H1", 1, ["o1", "q1"], test="read the Pi journal for the Wi-Fi disconnect reason"),
                _hyp("H2", 2, ["o1"], test="check whether other robots lost the broker at the same time")])
    assert not _validate(out, m).ok
    notes, built = qualify(out, m, "en")
    assert built and out.resolution is not None and notes
    steps = out.resolution.technician.checklist  # type: ignore[union-attr]
    assert [s.instruction[:4] for s in steps] == ["(H1)", "(H2)"]
    report = rules.ValidationReport()
    rules.validate_resolution(out.resolution, m, report)
    assert report.ok and out.resolution.verification.pass_criteria


def test_no_plan_is_invented_when_there_is_no_anomaly() -> None:
    m = healed_manifest()
    out = _out([_hyp("H1", 1, ["o1"])], anomalous=False)
    assert _validate(out, m).ok and fallback_resolution(out, m) is None


def test_loaded_knowledge_carries_no_fault_injection_hint() -> None:
    cards = load_cards()
    assert len(cards) > 100
    leaks = [c.id for c in cards if LAB_HINT.search(c.text())]
    assert leaks == []


def test_the_longest_rule_violation_cannot_be_set_aside_for_a_louder_short_signal() -> None:
    from warotrans_ai.agents.truth.checks import blocking_failures, check_report, rerank
    from warotrans_ai.agents.truth.schema import AccountOut, AccountStatus
    from warotrans_ai.detection.base import Occurrence

    items = [_item("w1", 0, EvidenceKind.TRAFFIC, "held behind owner X", event="snapshot", severity="WARNING"),
             _item("w2", 195, EvidenceKind.TRAFFIC, "still held", event="snapshot", severity="WARNING"),
             _item("p1", 100, EvidenceKind.ROBOT_STATE, "gate POSE_UNKNOWN", event="gate", reason="POSE_UNKNOWN",
                   severity="ERROR"),
             _item("p2", 124, EvidenceKind.ROBOT_STATE, "localization lost", event="localization.lost",
                   severity="ERROR")]
    m = EvidenceManifest(id="t", window_from=T0, window_to=T0 + timedelta(minutes=5), robots=["RBT-001"], items=items)
    occ = Occurrence(code="TRAFFIC_WAIT_TOO_LONG", title="t", group=FaultGroup.B_NAVIGATION_TRAFFIC,
                     subsystem=Subsystem.NAV2, severity=Severity.S3_FUNCTIONAL, start=T0,
                     end=T0 + timedelta(seconds=195),
                     robots=["RBT-001"], subjects=[], evidence_ids=["w1", "w2"], detail="held 195 s behind X")
    tm = build_truth_map(m, [occ])
    d = next(n for n in tm.nodes if n.source == "detector")
    out = _out([_hyp("H1", 1, ["p1", "p2"]), _hyp("H2", 2, ["w1", "w2"])])
    out.accounting = [AccountOut(node_id=d.id, status=AccountStatus.SECONDARY_ANOMALY, hypothesis_id="",
                                 cause_node_id="", note="")]
    assert any("longest rule violation" in o.problem for o in check_report(out, m, tm))
    assert blocking_failures(out, m, tm)
    promoted, note = rerank(out, m, tm)
    assert note and promoted.diagnosis.hypotheses[0].supports == ["w1", "w2"]
    # Explained as the root by H1: no objection.
    out2 = _out([_hyp("H1", 1, ["w1", "w2"])])
    assert not any("longest rule violation" in o.problem for o in check_report(out2, m, tm))


def test_a_hypothesis_the_models_own_citations_favour_outright_goes_first() -> None:
    """PR-01 (twice): H1 "drive software" cited a subset of what H2 "drive hardware" cited, with no less against it."""
    from warotrans_ai.agents.truth.checks import rerank

    m = healed_manifest()
    tm = build_truth_map(m, [])
    out = _out([_hyp("H1", 1, ["o1", "q1"], refutes=["x1"]), _hyp("H2", 2, ["o1", "q1", "o2", "x1"])])
    promoted, note = rerank(out, m, tm)
    assert note and "cites every item" in note
    assert promoted.diagnosis.hypotheses[0].supports == ["o1", "q1", "o2", "x1"]
    # Different evidence, or more against it: the model's order stands.
    for h2 in (_hyp("H2", 2, ["o1", "o2"]), _hyp("H2", 2, ["o1", "q1", "o2"], refutes=["q2"])):
        same, none = rerank(_out([_hyp("H1", 1, ["o1", "q1"], refutes=["x1"]), h2]), m, tm)
        assert none == "" and same.diagnosis.hypotheses[0].supports == ["o1", "q1"]


def test_a_held_state_keeps_its_measured_span_when_one_item_records_it() -> None:
    """TRA-01 2026-12-06: one "waits: Capacity" snapshot held RBT-002 for 195 s; the node said 0 s, so the
    longest-violation check never saw it and a 24 s POSE_UNKNOWN stayed H1."""
    from warotrans_ai.agents.truth.checks import check_report
    from warotrans_ai.detection.rules.traffic import TrafficWaitTooLong

    items = [_item("w1", 0, EvidenceKind.TRAFFIC, "waits", robot="RBT-002", event="snapshot",
                   waiting_reason="Capacity", blocking_owner_id="1ab0-not-a-robot"),
             _item("w2", 195, EvidenceKind.TRAFFIC, "moves", robot="RBT-002", event="snapshot", waiting_reason=None),
             _item("p1", 100, EvidenceKind.ROBOT_STATE, "gate POSE_UNKNOWN", robot="RBT-002", event="gate",
                   reason="POSE_UNKNOWN", severity="ERROR"),
             _item("p2", 124, EvidenceKind.ROBOT_STATE, "localization lost", robot="RBT-002",
                   event="localization.lost", severity="ERROR")]
    m = EvidenceManifest(id="t", window_from=T0, window_to=T0 + timedelta(minutes=5), robots=["RBT-002"], items=items)
    occ = TrafficWaitTooLong().detect(m)
    assert len(occ) == 1 and (occ[0].end - occ[0].start).total_seconds() == 195
    tm = build_truth_map(m, occ)
    out = _out([_hyp("H1", 1, ["p1", "p2"]), _hyp("H2", 2, ["w1", "w2"])])
    assert any("longest rule violation" in o.problem for o in check_report(out, m, tm))


def test_a_violation_that_began_before_h1s_evidence_is_not_its_consequence() -> None:
    from warotrans_ai.agents.truth.checks import blocking_failures, check_report
    from warotrans_ai.agents.truth.schema import AccountOut, AccountStatus
    from warotrans_ai.detection.rules.traffic import TrafficWaitTooLong

    items = [_item("w1", 0, EvidenceKind.TRAFFIC, "waits", robot="RBT-002", event="snapshot",
                   waiting_reason="Capacity", blocking_owner_id="1ab0-not-a-robot"),
             _item("w2", 195, EvidenceKind.TRAFFIC, "moves", robot="RBT-002", event="snapshot", waiting_reason=None),
             _item("p1", 100, EvidenceKind.ROBOT_STATE, "gate POSE_UNKNOWN", robot="RBT-002", event="gate",
                   reason="POSE_UNKNOWN", severity="ERROR"),
             _item("p2", 124, EvidenceKind.ROBOT_STATE, "localization lost", robot="RBT-002",
                   event="localization.lost", severity="ERROR")]
    m = EvidenceManifest(id="t", window_from=T0, window_to=T0 + timedelta(minutes=5), robots=["RBT-002"], items=items)
    tm = build_truth_map(m, TrafficWaitTooLong().detect(m))
    d = next(n for n in tm.nodes if n.source == "detector")
    out = _out([_hyp("H1", 1, ["p1", "p2"]), _hyp("H2", 2, ["w1", "w2"])])
    out.accounting = [AccountOut(node_id=d.id, status=AccountStatus.CONSEQUENCE, hypothesis_id="H1",
                                 cause_node_id="", note="")]
    assert blocking_failures(out, m, tm)
    # H1 whose evidence starts with the hold: a consequence is possible, no objection.
    out2 = _out([_hyp("H1", 1, ["w1", "p1", "p2"])])
    out2.accounting = list(out.accounting)
    assert not any("longest rule violation" in o.problem for o in check_report(out2, m, tm))
