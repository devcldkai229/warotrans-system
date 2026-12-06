"""The offline report-quality metric scores the generic rules the same way for every fault kind."""

from __future__ import annotations

from evals.metrics.report_quality import score, summarize


def _body(**over: object) -> dict[str, object]:
    body: dict[str, object] = {
        "investigation": {"is_anomalous": True},
        "diagnosis": {"hypotheses": [{"id": "H1", "supports": ["a", "b"], "refutes": []},
                                     {"id": "H2", "supports": ["c"], "refutes": ["a"]}]},
        "resolution": {"technician": {"checklist": [{"instruction": "(H1) read the Pi journal"},
                                                    {"instruction": "(H2) compare with RBT-002"}]}},
        "layers": [{"layer": "network", "verdict": "SUPPORTED", "evidence_ids": ["a"]},
                   {"layer": "robot hardware", "verdict": "NOT_CHECKABLE", "evidence_ids": []}],
        "truth_map": {"nodes": [{"status": "ROOT"}, {"status": "SECONDARY_ANOMALY"}]},
        "hypothesis_status": {"H1": "SUPPORTED", "H2": "POSSIBLE"},
    }
    body.update(over)
    return body


def test_a_well_formed_report_is_clean() -> None:
    assert score(_body()).clean()


def test_each_generic_problem_is_counted() -> None:
    bad = _body(resolution=None,
                layers=[{"layer": "robot hardware", "verdict": "RULED_OUT", "evidence_ids": []}],
                diagnosis={"hypotheses": [{"id": "H1", "supports": ["a"], "refutes": ["a"]}]},
                truth_map={"nodes": [{"status": "UNEXPLAINED"}]}, hypothesis_status={"H1": "CONFIRMED"})
    q = score(bad)
    assert (q.absence_rule_outs, q.anomaly_without_plan, q.self_refutes, q.single_hypothesis, q.unexplained_nodes,
            q.confirmed_claims) == (1, True, 1, True, 1, 1)
    s = summarize([_body(), bad])
    assert s["reports"] == 2 and s["clean_reports"] == 1 and s["anomaly_without_plan"] == 1


def test_steps_that_name_no_hypothesis_are_untargeted() -> None:
    q = score(_body(resolution={"technician": {"checklist": [{"instruction": "inspect the motors"}]}}))
    assert q.untargeted_steps == 1 and q.steps == 1
