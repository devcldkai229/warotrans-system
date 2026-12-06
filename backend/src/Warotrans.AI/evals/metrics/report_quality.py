"""Report quality, scored by code on a saved investigation body (no model, no ground truth needed).

Complements the H1 grading (right cause or not) with the generic quality rules of the hardening addendum
(2026-12-06), so every fault kind is measured the same way:
- absence_rule_outs: layers RULED_OUT with no evidence (absence of a signal is not proof);
- anomaly_without_plan: an anomaly and no resolution;
- self_refutes: an item cited both for and against the same hypothesis;
- single_hypothesis: an anomaly explained by fewer than two hypotheses;
- untargeted_steps: checklist steps that name no hypothesis (H1, H2 …);
- unexplained_nodes: Truth Map nodes nobody accounted for;
- confirmed_claims: a hypothesis status of CONFIRMED (only a person's test confirms).

Usage: python -m evals.metrics.report_quality <bodies.jsonl>…   (lines {"journal", "fault", "body"}; later files win)
"""

from __future__ import annotations

import json
import re
import sys
from collections import Counter
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

_HYP_REF = re.compile(r"\bH\d\b")


@dataclass
class Quality:
    absence_rule_outs: int = 0
    anomaly_without_plan: bool = False
    self_refutes: int = 0
    single_hypothesis: bool = False
    untargeted_steps: int = 0
    steps: int = 0
    unexplained_nodes: int = 0
    confirmed_claims: int = 0

    def clean(self) -> bool:
        return not (self.absence_rule_outs or self.anomaly_without_plan or self.self_refutes or self.single_hypothesis
                    or self.untargeted_steps or self.unexplained_nodes or self.confirmed_claims)


def score(body: dict[str, Any]) -> Quality:
    q = Quality()
    q.absence_rule_outs = sum(1 for la in body.get("layers") or []
                              if str(la.get("verdict", "")).upper() == "RULED_OUT" and not la.get("evidence_ids"))
    anomalous = bool((body.get("investigation") or {}).get("is_anomalous"))
    res = body.get("resolution")
    q.anomaly_without_plan = anomalous and res is None
    hs = (body.get("diagnosis") or {}).get("hypotheses") or []
    q.self_refutes = sum(len(set(h.get("supports") or []) & set(h.get("refutes") or [])) for h in hs)
    q.single_hypothesis = anomalous and len(hs) < 2
    steps = ((res or {}).get("technician") or {}).get("checklist") or []
    q.steps = len(steps)
    q.untargeted_steps = sum(1 for s in steps if not _HYP_REF.search(str(s.get("instruction", ""))))
    q.unexplained_nodes = sum(1 for n in (body.get("truth_map") or {}).get("nodes") or []
                              if n.get("status") == "UNEXPLAINED")
    q.confirmed_claims = sum(1 for v in (body.get("hypothesis_status") or {}).values() if v == "CONFIRMED")
    return q


def summarize(bodies: list[dict[str, Any]]) -> dict[str, Any]:
    """Counts over many reports: how many reports show each problem (and the totals)."""
    c: Counter[str] = Counter()
    for body in bodies:
        q = score(body)
        c["reports"] += 1
        c["clean_reports"] += q.clean()
        for k, v in asdict(q).items():
            if isinstance(v, bool):
                c[k] += v
            elif k != "steps":
                c[f"reports_with_{k}"] += bool(v)
                c[f"total_{k}"] += v
        c["total_steps"] += q.steps
    return dict(c)


def load_latest(paths: list[str]) -> list[dict[str, Any]]:
    latest: dict[str, dict[str, Any]] = {}
    for path in paths:
        for line in Path(path).read_text(encoding="utf-8").splitlines():
            if line.strip():
                row = json.loads(line)
                latest[str(row.get("journal"))] = row
    return list(latest.values())


if __name__ == "__main__":
    rows = load_latest(sys.argv[1:])
    print(json.dumps(summarize([r["body"] for r in rows]), indent=2))
