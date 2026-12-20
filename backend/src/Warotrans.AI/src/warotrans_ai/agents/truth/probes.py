"""Standard probes, run by code before the model's first turn, and the coverage gate before it may finish.

Why: the model decided alone what to look at, and often stopped after one or two rounds without having opened the
evidence of the main errors, compared with the other robots of the same minutes or asked whether the fault recurs. A
good investigator always asks these questions first; code asks them deterministically (no model call, no cost), so the
model's rounds go to the questions that separate its hypotheses.

The probes go through the same ToolBox as the model's calls: the answers are cached, so the model asking the same
thing again gets "already answered", and the trace shows them (marked "probe").
"""

from __future__ import annotations

import json
from datetime import timedelta
from typing import Any

from warotrans_ai.agents.truth.tools import ToolBox
from warotrans_ai.agents.truth.truth_map import Node, TruthMap
from warotrans_ai.domain.evidence import EvidenceManifest

PROBE_CHARS = 3500
MAX_GAP_LINES = 6


def important_nodes(tm: TruthMap) -> list[Node]:
    """The nodes a diagnosis must stand on: errors, code-derived facts and detector violations, in time order."""
    return sorted((n for n in tm.nodes if n.severity in ("ERROR", "CRITICAL") or n.source in ("derived", "detector")),
                  key=lambda n: n.first)


def _probe(box: ToolBox, name: str, args: dict[str, Any]) -> str:
    out: str = box.call(name, json.dumps(args, sort_keys=True))
    if box.trace:
        box.trace[-1]["probe"] = True
    return out if len(out) <= PROBE_CHARS else out[:PROBE_CHARS] + "\n… (cut; ask a narrower question)"


def _hhmmss(t: Any) -> str:
    return t.strftime("%H:%M:%S")


def run_probes(box: ToolBox, tm: TruthMap, manifest: EvidenceManifest) -> str:
    """The standard questions, answered before the model starts. Returns the block for the overview ('' if nothing)."""
    nodes = important_nodes(tm)
    if not nodes:
        return ""
    onset = nodes[0]
    last = max(n.last for n in nodes)
    sections: list[str] = []

    # 1. What happened just before and around the earliest abnormal node: causes come before effects.
    sections.append(f"[P1] Before and around the EARLIEST abnormal node {onset.id} ({onset.label[:90]}), "
                    f"same robot, ±45 s:\n" + _probe(box, "node_context", {"node_id": onset.id, "seconds": 45}))

    # 2. One robot or the whole fleet? Inside the case: every robot's abnormal signals in the incident window.
    a, b = onset.first - timedelta(seconds=60), last + timedelta(seconds=30)
    per_robot: dict[str, dict[str, int]] = {}
    for i in manifest.items:
        sev = str(i.attributes.get("severity") or "").upper()
        if a <= i.at <= b and sev in ("WARNING", "ERROR", "CRITICAL"):
            per_robot.setdefault(i.robot or "(no robot)", {}).setdefault(sev, 0)
            per_robot[i.robot or "(no robot)"][sev] += 1
    if len(manifest.robots) > 1 or len(per_robot) > 1:
        rows = [f"- {r}: " + ", ".join(f"{k} {v}" for k, v in sorted(c.items())) for r, c in sorted(per_robot.items())]
        quiet = [r for r in manifest.robots if r not in per_robot]
        rows += [f"- {r}: no warning or error (worked normally in the same minutes)" for r in quiet]
        sections.append(f"[P2] Robots of this case, {_hhmmss(a)}..{_hhmmss(b)}:\n" + "\n".join(rows))
    if box.fleet is not None:
        sections.append("[P3] Other trips/robots in the same minutes (fleet-wide or this robot only?):\n"
                        + _probe(box, "fleet_window", {"start": a.isoformat(), "end": b.isoformat()}))

    # 3. New or recurring? The earlier trips of every robot that had an error.
    if box.fleet is not None:
        robots = list(dict.fromkeys(n.robot for n in nodes if n.robot))[:2]
        for robot in robots:
            sections.append(f"[P4] Earlier trips of {robot} (6 h): is this new or recurring?\n"
                            + _probe(box, "robot_history", {"robot": robot, "hours": 6}))

    # 4. The backend's own view of the onset (MQTT link, coordinator, timeouts, exceptions).
    if box.fleet is not None and hasattr(box.fleet, "host_logs"):
        sections.append("[P5] Host warnings/errors around the onset:\n" + _probe(box, "host_logs", {
            "start": (onset.first - timedelta(seconds=60)).isoformat(),
            "end": (onset.first + timedelta(seconds=60)).isoformat()}))

    return ("PRE-RUN PROBES (asked by code before you started; their answers are already known, do not repeat them):\n"
            + "\n\n".join(sections))


def coverage_gaps(box: ToolBox, tm: TruthMap) -> list[str]:
    """What a finished investigation must have looked at and this one has not (empty = covered).

    - every error / code-derived / detector node: at least one of its evidence items opened in detail (a timeline,
      node context, search or get_evidence that returned it);
    - the meaning of the error codes looked up, when a knowledge base is there and nothing was looked up yet.
    """
    gaps: list[str] = []
    for n in important_nodes(tm):
        if n.evidence_ids and not set(n.evidence_ids) & box.seen_ids:
            gaps.append(f"open the evidence of {n.id} ({n.label[:90]}): get_evidence {n.evidence_ids[:2]} or "
                        f"node_context {n.id}")
    if box.kb is not None and not any(t.get("tool") == "lookup_knowledge" for t in box.trace) \
            and any(n.severity in ("ERROR", "CRITICAL") for n in tm.nodes):
        gaps.append("lookup_knowledge for the exact error/reason codes of the error nodes: what does the system do "
                    "when it raises them, and what usually causes them?")
    return gaps[:MAX_GAP_LINES]


GATE_MESSAGE = """Before you finish, these are still unchecked:
{gaps}
Check them now (independent calls in one round). Then, for H1 and its strongest competitor, make sure you know at least
one thing that must be true if each one is right and that you looked for it. If none of this can change your
conclusion, reply "DONE: <leading explanation>" again."""
