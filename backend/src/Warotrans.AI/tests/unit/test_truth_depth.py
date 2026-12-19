"""Deeper investigation: pre-run probes, the coverage gate, and the depth checks (predictions, causal chain, why)."""

from __future__ import annotations

import json
from datetime import timedelta
from typing import Any

from test_truth_agent import T0, FakeGateway, _acc, _item, _report, manifest

from warotrans_ai.agents.diagnostician.schema import HypothesisOut
from warotrans_ai.agents.truth.checks import check_report, rerank
from warotrans_ai.agents.truth.probes import coverage_gaps, run_probes
from warotrans_ai.agents.truth.qualify import hypothesis_status
from warotrans_ai.agents.truth.runner import run_truth_agent
from warotrans_ai.agents.truth.schema import (
    AccountStatus,
    CausalLinkOut,
    CausalRole,
    PredictionOut,
    PredictionOutcome,
)
from warotrans_ai.agents.truth.tools import ToolBox
from warotrans_ai.agents.truth.truth_map import build_truth_map
from warotrans_ai.application.budget_guard import RunBudget
from warotrans_ai.domain.evidence import EvidenceKind, EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Subsystem


class FakeFleet:
    def __init__(self) -> None:
        self.asked: list[str] = []

    def window(self, a: Any, b: Any, robots: Any) -> list[dict[str, Any]]:
        self.asked.append("window")
        return [{"id": "x1", "at": "04:00:12", "robot": "RBT-001", "request": "R1", "type": "robot.offline",
                 "severity": "ERROR", "message": "offline too"}]

    def robot_history(self, robot: str, before: Any, hours: float) -> list[dict[str, Any]]:
        self.asked.append(f"history:{robot}")
        return [{"started": "03:00", "request": "R0", "status": "COMPLETED", "abnormal": "offline x2"}]

    def host_logs(self, a: Any, b: Any, contains: Any) -> list[dict[str, Any]]:
        self.asked.append("hostlogs")
        return [{"at": "2026-12-05T04:00:10.000", "level": "WARNING", "category": "Mqtt", "message": "client lost"}]


def two_robot_manifest(late_error: bool = False) -> EvidenceManifest:
    m = manifest()
    m.robots = ["RBT-001", "RBT-002"]
    if late_error:   # an error far from the onset: the onset probe does not open it
        m.items.append(_item("late", 200, EvidenceKind.ROBOT_STATE, "drive fault", event="error", code="DRIVE_FAULT",
                             severity="ERROR"))
    return m


def test_probes_answer_the_standard_questions_before_the_model_starts() -> None:
    m = two_robot_manifest()
    tm = build_truth_map(m, [])
    fleet = FakeFleet()
    box = ToolBox(m, tm, None, fleet)  # type: ignore[arg-type]
    block = run_probes(box, tm, m)
    assert "[P1]" in block and "EARLIEST abnormal node" in block and "e2" in block
    assert "[P2]" in block and "RBT-001: no warning or error" in block      # the other robot worked normally
    assert "[P3]" in block and "[P4]" in block and "[P5]" in block
    assert fleet.asked[0] == "window" and "history:RBT-002" in fleet.asked and "hostlogs" in fleet.asked
    assert all(t.get("probe") for t in box.trace)
    # The model asking the same probe again gets no new answer.
    again = box.call("node_context", json.dumps({"node_id": tm.nodes[0].id, "seconds": 45}, sort_keys=True))
    assert "already called" in again


def test_no_probe_without_an_abnormal_node() -> None:
    m = EvidenceManifest(id="ok", window_from=T0, window_to=T0 + timedelta(minutes=1), robots=["RBT-002"], items=[
        _item("i1", 1, EvidenceKind.DOMAIN_EVENT, "step done", event="status", entity="STEP", status="COMPLETED",
              severity="INFO")])
    tm = build_truth_map(m, [])
    assert run_probes(ToolBox(m, tm), tm, m) == ""


def test_coverage_gaps_name_the_error_evidence_never_opened() -> None:
    m = two_robot_manifest(late_error=True)
    tm = build_truth_map(m, [])
    box = ToolBox(m, tm)
    run_probes(box, tm, m)
    gaps = coverage_gaps(box, tm)
    assert any("late" in g for g in gaps)                                   # the drive fault 200 s later
    box.call("get_evidence", json.dumps({"ids": ["late"]}))
    assert not any("late" in g for g in coverage_gaps(box, tm))


class FinishingGateway(FakeGateway):
    """Says DONE at once (no tool call); after being sent back it opens what it was told, then finishes."""

    def __init__(self) -> None:
        super().__init__(critic_verdict="ACCEPT")
        self.prompts: list[str] = []

    def tool_turn(self, *, messages: list[dict[str, Any]], tools: Any, purpose: str, budget: RunBudget,
                  model: str | None = None) -> dict[str, Any]:
        self.turns += 1
        self.purposes.append(purpose)
        self.prompts.append(str(messages[-1].get("content")))
        if self.turns == 2:
            return {"role": "assistant", "content": "", "tool_calls": [{
                "id": "c2", "type": "function",
                "function": {"name": "get_evidence", "arguments": json.dumps({"ids": ["late"]})}}]}
        return {"role": "assistant", "content": "DONE: link lost"}


def test_the_coverage_gate_sends_an_early_finish_back_once() -> None:
    gw = FinishingGateway()
    run = run_truth_agent(two_robot_manifest(late_error=True), [], gw, RunBudget(max_usd=1, max_tokens=10**7),
                          max_turns=5)
    assert run.coverage_nudges == 1
    assert "still unchecked" in gw.prompts[1] and "late" in gw.prompts[1]
    assert gw.turns == 3 and run.stop_reason == "agent finished"
    assert not run.unchecked                                                 # it opened the drive fault


def test_the_gate_never_loops() -> None:
    class Stubborn(FinishingGateway):
        def tool_turn(self, **kw: Any) -> dict[str, Any]:
            self.turns += 1
            self.prompts.append(str(kw["messages"][-1].get("content")))
            return {"role": "assistant", "content": "DONE: link lost"}

    gw = Stubborn()
    run = run_truth_agent(two_robot_manifest(late_error=True), [], gw, RunBudget(max_usd=1, max_tokens=10**7),
                          max_turns=7)
    assert gw.turns == 3 and run.coverage_nudges == 2           # sent back twice at most, then it stops
    assert run.unchecked and any("coverage" in i for i in run.issues)      # reported, not looped on


def _two_hypotheses(violated: bool) -> Any:
    r = _report(["e2", "e3"])
    r.diagnosis.hypotheses.append(HypothesisOut(
        id="H2", rank=2, title="gateway crashed", group=FaultGroup.D_CONNECTIVITY_INFRA, subsystem=Subsystem.NAV2,
        mechanism="m2", supports=["e2", "e4"], refutes=[], unknowns=[], test_to_confirm="t2"))
    r.predictions = [
        PredictionOut(hypothesis_id="H1", expectation="other robots lose the link in the same minute",
                      outcome=PredictionOutcome.VIOLATED if violated else PredictionOutcome.CONFIRMED,
                      evidence_ids=["e4"]),
        PredictionOut(hypothesis_id="H2", expectation="the gate reports LINK_DOWN", outcome=PredictionOutcome.CONFIRMED,
                      evidence_ids=["e4"])]
    return r


def test_a_violated_prediction_blocks_h1_and_the_code_promotes_the_competitor() -> None:
    m = manifest()
    tm = build_truth_map(m, [])
    out = _two_hypotheses(violated=True)
    problems = [o for o in check_report(out, m, tm) if o.target == "H1"]
    assert any("prediction is violated" in o.problem for o in problems)
    assert hypothesis_status(out, m)["H1"] == "CONTRADICTED"
    ranked, note = rerank(out, m, tm)
    assert "re-ranked" in note and ranked.diagnosis.hypotheses[0].title == "gateway crashed"
    assert {p.hypothesis_id for p in ranked.predictions if p.expectation.startswith("the gate")} == {"H1"}
    fine, note2 = rerank(_two_hypotheses(violated=False), m, tm)
    assert note2 == "" and fine.diagnosis.hypotheses[0].title == "link lost"


def test_depth_checks_need_checked_predictions_a_forward_chain_and_the_why() -> None:
    m = manifest()
    tm = build_truth_map(m, [])
    good = _report(["e2", "e3"])
    assert not [o for o in check_report(good, m, tm) if o.target in ("predictions", "causal_chain", "depth")]

    shallow = _report(["e2", "e3"])
    shallow.predictions = [PredictionOut(hypothesis_id="H1", expectation="x", outcome=PredictionOutcome.NOT_TESTABLE,
                                         evidence_ids=[])]
    shallow.causal_chain = []
    shallow.depth = None
    problems = " | ".join(o.problem for o in check_report(shallow, m, tm))
    assert "no prediction checked" in problems and "no causal chain" in problems and "proximate cause" in problems

    backwards = _report(["e2", "e3"])
    backwards.causal_chain = [
        CausalLinkOut(order=1, role=CausalRole.TRIGGER, what="third offline", evidence_ids=["r2"], inferred=False),
        CausalLinkOut(order=2, role=CausalRole.EFFECT, what="robot offline", evidence_ids=["e2"], inferred=False),
        CausalLinkOut(order=3, role=CausalRole.IMPACT, what="unshown", evidence_ids=[], inferred=False)]
    problems = " | ".join(o.problem for o in check_report(backwards, m, tm))
    assert "runs back in time" in problems and "cites no evidence" in problems

    unsupported = _report(["e2", "e3"])
    unsupported.predictions[0].evidence_ids = ["made-up"]
    assert any("CONFIRMED with no valid evidence" in o.problem for o in check_report(unsupported, m, tm))


def test_no_depth_demand_without_an_anomaly() -> None:
    m = manifest()
    tm = build_truth_map(m, [])
    calm = _report(["e2", "e3"])
    calm.investigation.is_anomalous = False
    calm.predictions, calm.causal_chain, calm.depth = [], [], None
    calm.accounting = [_acc("A1", AccountStatus.EXPECTED)]
    assert not [o for o in check_report(calm, m, tm) if o.target in ("predictions", "causal_chain", "depth")]
