"""Several independent incidents in one window (prod 2026-12-20, J201226014), and the grant of a closed command."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from test_truth_agent import _acc, _item, _report

from warotrans_ai.agents.truth.checks import check_report
from warotrans_ai.agents.truth.derived import grants_of_closed_commands
from warotrans_ai.agents.truth.incidents import cannot_cause, family_of, separate_incidents
from warotrans_ai.agents.truth.runner import open_unseen
from warotrans_ai.agents.truth.schema import AccountStatus, CausalLinkOut, CausalRole, IncidentOut
from warotrans_ai.agents.truth.tools import ToolBox
from warotrans_ai.agents.truth.truth_map import build_truth_map
from warotrans_ai.application.case_service import CaseService
from warotrans_ai.detection.registry import run_detectors
from warotrans_ai.domain.case import Case
from warotrans_ai.domain.evidence import EvidenceKind, EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Severity

STATE = EvidenceKind.ROBOT_STATE
COMMAND = EvidenceKind.COMMAND if hasattr(EvidenceKind, "COMMAND") else EvidenceKind.DOMAIN_EVENT


def _cmd(eid: str, at: float, kind: str, status: str, cid: str, **a: Any) -> Any:
    return _item(eid, at, COMMAND, f"{kind} {status}", event="command", type=kind, status=status, command_id=cid,
                 severity="INFO", **a)


def _gate(eid: str, at: float, reason: str, is_open: bool = False, grant: bool = True) -> Any:
    return _item(eid, at, STATE, f"gate {reason}", event="gate", open=is_open, reason=reason, has_grant=grant,
                 severity="WARNING")


def three_incidents() -> EvidenceManifest:
    """The deadlock (grant of a cancelled move kept 100 s), then a map mismatch, then a drive fault."""
    from test_truth_agent import T0
    items = [
        _cmd("m-issued", 1, "NAVIGATE_TO_POSE", "ISSUED", "6018adb2-160c"),
        _cmd("c-issued", 8, "CANCEL", "ISSUED", "f477230d-9118"),
        _cmd("c-result", 8.2, "CANCEL", "RESULT", "f477230d-9118", outcome="SUCCEEDED"),
        _item("retreat", 8.3, EvidenceKind.TRAFFIC, "backs off", event="deadlock-retreat", code="deadlock-retreat",
              severity="WARNING"),
        *[_gate(f"g{k}", 14 + 10 * k, "NOT_CURRENT_COMMAND") for k in range(10)],
        _gate("g-open", 115, "OK", is_open=True, grant=False),
        _item("map1", 130, EvidenceKind.TRAFFIC, "fingerprint", event="map-fingerprint",
              code="semantic-reject-fingerprint", severity="ERROR"),
        _item("drive", 200, STATE, "drive fault", event="error", code="ROBOT_DRIVE_FAULT", severity="ERROR"),
    ]
    from datetime import timedelta
    return EvidenceManifest(id="m3", window_from=T0, window_to=T0 + timedelta(minutes=5), robots=["RBT-002"], items=items)


def _told_as_one_chain(m: EvidenceManifest) -> tuple[Any, Any]:
    tm = build_truth_map(m, [])
    node = {n.signature: n.id for n in tm.nodes}
    fact, mapn = node["derived:grant-of-closed-command"], node["map-fingerprint:semantic-reject-fingerprint"]
    drive, gate = node["error:ROBOT_DRIVE_FAULT"], node["gate:NOT_CURRENT_COMMAND"]
    out = _report(["m-issued", "g0"])
    out.accounting = [_acc(fact, AccountStatus.ROOT, "H1"), _acc(gate, AccountStatus.ROOT, "H1"),
                      _acc(mapn, AccountStatus.CONSEQUENCE, cause=gate), _acc(drive, AccountStatus.CONSEQUENCE, cause=mapn)]
    out.causal_chain = [
        CausalLinkOut(order=1, role=CausalRole.TRIGGER, what="retreat", evidence_ids=["retreat"], inferred=False),
        CausalLinkOut(order=2, role=CausalRole.MECHANISM, what="gate", evidence_ids=["g0"], inferred=False),
        CausalLinkOut(order=3, role=CausalRole.EFFECT, what="map refused", evidence_ids=["map1"], inferred=False),
        CausalLinkOut(order=4, role=CausalRole.IMPACT, what="drive fault", evidence_ids=["drive"], inferred=False)]
    return out, tm


def test_the_grant_of_a_cancelled_command_is_named_with_its_command() -> None:
    (fact,) = grants_of_closed_commands(three_incidents())
    assert fact.robot == "RBT-002" and "6018adb2" in fact.label and "was cancelled" in fact.label
    assert "has no result of its own" in fact.label and "for 101 s" in fact.label
    assert fact.evidence_ids == ["m-issued", "c-result", "g0"]


def test_a_grant_refused_for_a_few_seconds_is_normal() -> None:
    m = three_incidents()
    m.items = [i for i in m.items if i.id not in {f"g{k}" for k in range(1, 10)}]
    next(i for i in m.items if i.id == "g-open").at = next(i for i in m.items if i.id == "g0").at.replace(second=30)
    assert grants_of_closed_commands(m) == []


def test_a_deadlock_cannot_cause_a_map_mismatch_nor_a_drive_fault() -> None:
    m = three_incidents()
    out, tm = _told_as_one_chain(m)
    problems = [(o.target, o.problem) for o in check_report(out, m, tm)]
    chain = [p for t, p in problems if t == "causal_chain" and "separate incident" in p]
    assert len(chain) == 2 and "map bundle mismatch" in chain[0] and "drive fault" in chain[1]
    assert sum("which cannot cause it" in p for _, p in problems) == 2


def test_the_code_lists_the_incidents_the_report_did_not_separate() -> None:
    m = three_incidents()
    out, tm = _told_as_one_chain(m)
    rows = separate_incidents(out, m, tm, "vi")
    assert [(r["number"], r["owner"], r["source"]) for r in rows] == [(2, "DEVELOPER", "code"), (3, "TECHNICIAN", "code")]
    assert rows[1]["evidence_ids"] == ["drive"] and rows[1]["robots"] == ["RBT-002"]


def test_an_incident_the_report_separated_is_kept_once_and_passes_the_checks() -> None:
    m = three_incidents()
    out, tm = _told_as_one_chain(m)
    ids = {n.signature: n.id for n in tm.nodes}
    mapn, drive = ids["map-fingerprint:semantic-reject-fingerprint"], ids["error:ROBOT_DRIVE_FAULT"]
    out.accounting = [a for a in out.accounting if a.node_id not in (mapn, drive)] + [
        _acc(mapn, AccountStatus.UNRELATED), _acc(drive, AccountStatus.UNRELATED)]
    out.causal_chain = out.causal_chain[:2]
    out.separate_incidents = [
        IncidentOut(title="map", hypothesis_id="H2", node_ids=[mapn], cause="c", why_independent="w",
                    owner=Owner.DEVELOPER, next_action="n"),
        IncidentOut(title="invented", hypothesis_id="", node_ids=["A99"], cause="c", why_independent="w",
                    owner=Owner.DEVELOPER, next_action="n")]
    assert not [o for o in check_report(out, m, tm) if "separate incident" in o.problem or "earliest error" in o.problem]
    rows = separate_incidents(out, m, tm)
    assert [(r["title"], r["source"]) for r in rows] == [("map", "ai"), ("The robot reported a drive fault", "code")]


def test_one_incident_stays_one() -> None:
    m = three_incidents()
    m.items = [i for i in m.items if i.id != "map1"]
    tm = build_truth_map(m, run_detectors(m))
    out = _report(["drive", "g0"])                # H1 is the drive fault itself
    assert separate_incidents(out, m, tm) == []


def test_families_say_only_what_is_certain() -> None:
    assert cannot_cause("TRAFFIC", "MAP") and cannot_cause("MAP", "DRIVE")
    assert not cannot_cause("HOST", "MAP") and not cannot_cause("", "DRIVE") and not cannot_cause("DRIVE", "TRAFFIC")
    assert family_of("quarantined:NAVIGATE", "traffic quarantine: NAVIGATE:ROBOT_DRIVE_FAULT") == "DRIVE"
    assert family_of("log:robot_gateway:ERROR", "robot log ERROR from robot_gateway") == ""


def test_tools_take_evidence_ids_and_node_ids_alike() -> None:
    m = three_incidents()
    tm = build_truth_map(m, [])
    box = ToolBox(m, tm)
    assert "ROBOT_DRIVE_FAULT" in box.call("node_context", json.dumps({"node_id": "drive"}))     # evidence of a node
    assert "m-issued" in box.call("node_context", json.dumps({"node_id": "m-issued", "seconds": 5}))   # plain item
    node = next(n.id for n in tm.nodes if n.signature.startswith("map-fingerprint"))
    assert "map1 |" in box.call("get_evidence", json.dumps({"ids": [node]}))
    assert "no Truth Map node" in box.call("node_context", json.dumps({"node_id": "A99"}))


def test_what_nobody_opened_is_opened_by_code_before_the_report() -> None:
    m = three_incidents()
    tm = build_truth_map(m, [])
    box = ToolBox(m, tm)
    box.seen_ids.update({"map1", "m-issued"})
    text, opened = open_unseen(box, tm)
    drive = next(n.id for n in tm.nodes if n.signature == "error:ROBOT_DRIVE_FAULT")
    assert drive in opened and "drive |" in text and "drive" in box.seen_ids
    assert open_unseen(box, tm) == ("", [])


def test_the_case_is_named_after_its_main_cause() -> None:
    class Repo:
        def latest_run(self, _: str) -> dict[str, Any]:
            return {"diagnosis": {"hypotheses": [{"rank": 2, "title": "second", "group": "C_HARDWARE"},
                                                 {"rank": 1, "title": "grant not released", "group": "B_NAVIGATION_TRAFFIC"}]}}
    now = datetime.now(UTC)
    case = Case(id="c", fingerprint="f", title="The robot reported a drive or safety fault", group=FaultGroup.C_HARDWARE,
                severity=Severity.S2_BUSINESS, robots=[], subjects=[], detector_codes=["ROBOT_REPORTED_FAULT"],
                window_from=now, window_to=now, created_at=now, updated_at=now)
    svc = CaseService.__new__(CaseService)
    svc.repo = Repo()  # type: ignore[assignment]
    svc._name_after_cause(case)
    assert case.title == "grant not released" and case.group == FaultGroup.B_NAVIGATION_TRAFFIC
    assert case.audit[-1].action == "RENAMED" and "drive or safety" in case.audit[-1].detail


def test_the_image_names_its_knowledge_folder(monkeypatch: pytest.MonkeyPatch) -> None:
    from warotrans_ai.knowledge.cards import _find_root, load_cards
    assert len(load_cards()) > 50
    monkeypatch.setenv("AI_KNOWLEDGE_DIR", "/app/knowledge")
    assert _find_root() == Path("/app/knowledge")
    docker = (Path(__file__).resolve().parents[2] / "infrastructure/ecs/Dockerfile").read_text(encoding="utf-8")
    assert "COPY knowledge ./knowledge" in docker and "AI_KNOWLEDGE_DIR=/app/knowledge" in docker
