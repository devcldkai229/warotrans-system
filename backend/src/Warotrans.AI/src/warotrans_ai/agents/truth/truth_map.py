"""Truth Map: every abnormal thing in the evidence, built by code, and how the investigation accounts for each.

Detectors check a few known rules. The Truth Map is wider: every WARNING/ERROR item and every abnormal status
(failed step, paused job, offline robot, quarantine, gate closed while holding a grant, Nav2 abort, clock jump…) becomes
a node; repeats of the same thing on the same robot are folded into one node with a count. The investigation must
account for every node — root cause (explained by a hypothesis), consequence of another node, expected behaviour,
unrelated, or still unexplained. Unaccounted nodes stay UNEXPLAINED and are shown: nothing abnormal is silently dropped.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from enum import StrEnum
from typing import Any

from warotrans_ai.detection.base import Occurrence
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind, EvidenceManifest

MERGE_GAP = timedelta(seconds=120)
MAX_NODES = 45
CAUSE_SLACK = timedelta(seconds=2)      # clock skew allowed between a cause and its consequence

ABNORMAL_STATUS = {"FAILED", "PAUSED", "CANCELLED", "CANCELLING", "RECOVERY_REQUIRED", "REASSIGNING", "BLOCKED"}
ABNORMAL_COMMAND = {"ERROR", "FAILED", "ABORTED", "REJECTED", "TIMEOUT", "EXPIRED", "OFFLINE_ABORT", "STALE_RESULT",
                    "ACK_REJECTED", "ACK_TIMEOUT", "RESULT_TIMEOUT"}
# WARNING-level items that are routine in this system (waiting for traffic, a gate closing after a finished command,
# a planned revoke-and-replan, a goal the Host itself cancelled). They stay in the evidence, not in the Truth Map.
ROUTINE = {("TRAFFIC", "revoked", "revoke-keep-occ"), ("TRAFFIC", "revoked", "revoke-replan-wait"),
           ("ROBOT_STATE", "nav2.goal.canceled", ""), ("ROBOT_STATE", "gate", "COMMAND_FINISHED"),
           ("ROBOT_STATE", "recording.gap", "")}


class Accounting(StrEnum):
    ROOT = "ROOT"                    # explained by a hypothesis (the cause itself or its direct signature)
    CONSEQUENCE = "CONSEQUENCE"      # follows from another node
    EXPECTED = "EXPECTED"            # designed behaviour (waiting, protective stop, an operator's own action)
    SECONDARY_ANOMALY = "SECONDARY_ANOMALY"  # abnormal in its own right, not caused by the root (a slow resume after
                                             # recovery, a policy that did not act): its own owner and fix
    UNRELATED = "UNRELATED"          # abnormal but not part of this incident
    UNEXPLAINED = "UNEXPLAINED"      # nobody accounted for it yet


@dataclass
class Node:
    id: str
    first: datetime
    last: datetime
    robot: str | None
    signature: str
    label: str
    severity: str
    count: int
    evidence_ids: list[str]
    source: str = "evidence"         # evidence | detector | derived (a fact code found by joining items)
    status: Accounting = Accounting.UNEXPLAINED
    hypothesis_id: str = ""
    cause_id: str = ""
    note: str = ""

    def line(self) -> str:
        span = self.first.strftime("%H:%M:%S") + (f"..{self.last.strftime('%H:%M:%S')}" if self.last > self.first else "")
        times = f" x{self.count}" if self.count > 1 else ""
        return (f"{self.id} | {span} | {self.robot or '-'} | {self.severity} | {self.label}{times} "
                f"| evidence {', '.join(self.evidence_ids[:4])}")

    def as_dict(self) -> dict[str, Any]:
        return {"id": self.id, "first": self.first.isoformat(), "last": self.last.isoformat(), "robot": self.robot,
                "signature": self.signature, "label": self.label, "severity": self.severity, "count": self.count,
                "evidence_ids": self.evidence_ids, "source": self.source, "status": self.status.value,
                "hypothesis_id": self.hypothesis_id, "cause_id": self.cause_id, "note": self.note}


@dataclass
class TruthMap:
    nodes: list[Node] = field(default_factory=list)
    omitted: int = 0                 # abnormal groups beyond MAX_NODES (lowest priority, latest)

    def node(self, node_id: str) -> Node | None:
        return next((n for n in self.nodes if n.id == node_id), None)

    def render(self) -> str:
        if not self.nodes:
            return "TRUTH MAP: no abnormal item in the evidence."
        lines = ["TRUTH MAP (abnormal items found by code; D = detector, F = fact derived by joining evidence, "
                 "A = evidence; id | time | robot | severity | what | evidence):"]
        lines += [n.line() for n in self.nodes]
        if self.omitted:
            lines.append(f"(+{self.omitted} lower-priority abnormal groups not listed; search the evidence for them)")
        return "\n".join(lines)

    def coverage(self) -> dict[str, Any]:
        counts: dict[str, int] = {}
        for n in self.nodes:
            counts[n.status.value] = counts.get(n.status.value, 0) + 1
        total = len(self.nodes)
        accounted = total - counts.get("UNEXPLAINED", 0)
        return {"nodes": total, "accounted": accounted, "ratio": round(accounted / total, 3) if total else 1.0,
                "by_status": counts, "omitted": self.omitted}

    def as_dict(self) -> dict[str, Any]:
        return {"nodes": [n.as_dict() for n in self.nodes], "coverage": self.coverage()}


def _sev(item: EvidenceItem) -> str:
    return str(item.attributes.get("severity") or "INFO").upper()


def classify(item: EvidenceItem) -> tuple[str, str] | None:
    """(signature, label) when the item is abnormal, else None."""
    a = item.attributes
    ev = str(a.get("event") or "")
    kind = item.kind.value
    sev = _sev(item)
    if kind == EvidenceKind.TRAJECTORY.value or ev in ("plan", "snapshot", "plan-granted", "route-complete"):
        return None
    if ev == "gate":
        reason = str(a.get("reason") or "")
        head = reason.split(":")[0].split(" ")[0]
        if a.get("open") or not a.get("has_grant") or (kind, ev, head) in ROUTINE:
            return None
        return f"gate:{head}", f"gate closed with a grant: {reason[:60]}"
    if ev == "status":
        status = str(a.get("status") or "")
        if status not in ABNORMAL_STATUS:
            return None
        failure = a.get("failure") or ""
        what = a.get("entity") or "?"
        return f"{what}:{status}:{failure}", f"{what} {a.get('id') or item.subject or ''} → {status}" + (
            f" ({failure})" if failure else "")
    if ev == "command":
        status = str(a.get("status") or "")
        err = str(a.get("error") or a.get("outcome") or "")
        if status in ABNORMAL_COMMAND or (sev in ("ERROR", "CRITICAL") and status == "RESULT"):
            return f"command:{a.get('type')}:{status}:{err}", f"command {a.get('type')} {status} {err}".strip()
        return None
    if ev == "clock-anchor":
        off = abs(float(a.get("offset_ms") or 0))
        if a.get("synchronized") is False or off > 2000:
            return "clock-anchor:off", f"robot clock offset {a.get('offset_ms')} ms, synchronized={a.get('synchronized')}"
        return None
    if ev == "robot.blackbox":          # context for other nodes, not an anomaly of its own
        return None
    if ev == "robot.log":               # the text is untrusted: the label names only the logger and level
        if sev not in ("WARNING", "ERROR", "CRITICAL", "FATAL"):
            return None
        return f"log:{a.get('logger')}:{a.get('level')}", f"robot log {a.get('level')} from {a.get('logger')}"
    code = str(a.get("code") or "")
    if (kind, ev, code) in ROUTINE or (kind, ev, "") in ROUTINE:
        return None
    if ev == "quarantined":
        reason = str(a.get("reason") or a.get("detail") or "")
        return f"quarantined:{reason.split(':')[0]}", f"traffic quarantine: {reason[:60]}"
    if ev in ("offline", "error", "gateway-restarted", "battery-low", "sensor-stale", "host-started", "scan",
              "map-fingerprint", "localization.lost", "localization.jump", "deadlock-retreat", "system.overload"):
        detail = a.get("code") or a.get("sensor") or a.get("reason") or ""
        if ev == "system.overload":
            return "system.overload:", (f"CPU of the robot's Pi overloaded: {a.get('cpu_percent')} % busy"
                                        + (f" ({a.get('busiest')})" if a.get("busiest") else ""))
        return f"{ev}:{detail}", f"{ev} {detail}".strip()
    if sev in ("WARNING", "ERROR", "CRITICAL"):
        label = item.summary if len(item.summary) <= 90 else item.summary[:90] + "…"
        return f"{kind}:{ev}:{code}", label
    return None


def build_truth_map(manifest: EvidenceManifest, occurrences: list[Occurrence]) -> TruthMap:
    groups: list[dict[str, Any]] = []
    open_group: dict[tuple[str | None, str], dict[str, Any]] = {}
    for item in sorted(manifest.items, key=lambda i: i.at):
        c = classify(item)
        if c is None:
            continue
        sig, label = c
        key = (item.robot, sig)
        g = open_group.get(key)
        if g is not None and item.at - g["last"] <= MERGE_GAP:
            g["last"] = item.at
            g["count"] += 1
            if len(g["ids"]) < 6:
                g["ids"].append(item.id)
            if _sev(item) == "ERROR":
                g["sev"] = "ERROR"
            continue
        g = {"first": item.at, "last": item.at, "robot": item.robot, "sig": sig, "label": label, "sev": _sev(item),
             "count": 1, "ids": [item.id]}
        open_group[key] = g
        groups.append(g)
    # Priority: errors first, then warnings; inside each, earliest first (an incident starts with its cause).
    rank = {"CRITICAL": 0, "ERROR": 1, "WARNING": 2}
    keep = sorted(groups, key=lambda g: (rank.get(g["sev"], 3), g["first"]))[:MAX_NODES]
    keep.sort(key=lambda g: g["first"])
    tm = TruthMap(omitted=max(0, len(groups) - MAX_NODES))
    for k, o in enumerate(occurrences, start=1):
        tm.nodes.append(Node(id=f"D{k}", first=o.start, last=o.end, robot=(o.robots or [None])[0],
                             signature=f"detector:{o.code}", label=f"detector {o.code}: {o.detail[:110]}",
                             severity=o.severity.value, count=1, evidence_ids=list(o.evidence_ids[:6]),
                             source="detector"))
    from warotrans_ai.agents.truth.derived import derive_facts

    for k, f in enumerate(derive_facts(manifest), start=1):
        tm.nodes.append(Node(id=f"F{k}", first=f.first, last=f.last, robot=f.robot, signature=f.signature,
                             label=f.label, severity=f.severity, count=f.count, evidence_ids=list(f.evidence_ids[:6]),
                             source="derived"))
    for k, g in enumerate(keep, start=1):
        tm.nodes.append(Node(id=f"A{k}", first=g["first"], last=g["last"], robot=g["robot"], signature=g["sig"],
                             label=g["label"], severity=g["sev"], count=g["count"], evidence_ids=g["ids"]))
    return tm


def apply_accounting(tm: TruthMap, entries: list[Any], hypothesis_ids: set[str]) -> list[str]:
    """Write the model's accounting into the map. Returns problems (for the critic/validator); invalid entries are
    dropped, so their nodes stay UNEXPLAINED."""
    problems: list[str] = []
    for e in entries:
        node = tm.node(e.node_id)
        if node is None:
            problems.append(f"accounting names unknown node {e.node_id}")
            continue
        status = Accounting(e.status) if e.status in Accounting.__members__ else Accounting.UNEXPLAINED
        if status == Accounting.ROOT and e.hypothesis_id not in hypothesis_ids:
            problems.append(f"{node.id} is ROOT of hypothesis {e.hypothesis_id or '?'} which does not exist")
            continue
        if status == Accounting.CONSEQUENCE:
            cause = tm.node(e.cause_node_id)
            if cause is None or cause.id == node.id:
                problems.append(f"{node.id} is a consequence of unknown node {e.cause_node_id or '?'}")
                continue
            # A detector node summarises a span: it may cause what happens inside it, not what ended before it.
            latest = (node.last if cause.source == "detector" else node.first) + CAUSE_SLACK
            if cause.first > latest:
                problems.append(f"{node.id} ({node.first:%H:%M:%S}) cannot be a consequence of {cause.id}, which "
                                f"starts later ({cause.first:%H:%M:%S})")
                continue
        node.status, node.hypothesis_id, node.cause_id, node.note = (
            status, e.hypothesis_id if status == Accounting.ROOT else "",
            e.cause_node_id if status == Accounting.CONSEQUENCE else "", (e.note or "")[:300])
    return problems


# Patrol (proactive search): signatures that are always worth a look, even once. Robot logs count only at ERROR
# level (Nav2 warns all the time), and a few plain ERROR items (a Nav2 abort that the retry fixed) do not.
STRONG = ("JOB:PAUSED", "JOB:FAILED", "JOB:RECOVERY_REQUIRED", "JOB:REASSIGNING", "STEP:FAILED", "quarantined:",
          "offline:", "gateway-restarted:", "sensor-stale:", "host-started:", "scan:", "map-fingerprint:", "error:")
PATROL_MIN_SCORE = 3


def _strong(sig: str) -> bool:
    return sig.startswith(STRONG) or (sig.startswith("log:") and sig.endswith(":ERROR"))


def patrol_findings(tm: TruthMap) -> list[Node]:
    """Abnormal groups no detector rule covers that are serious enough to investigate (a strong signature scores 3,
    each other ERROR item 0.5). Empty when the evidence holds nothing beyond routine noise."""
    found = []
    score = 0.0
    for n in tm.nodes:
        if n.source == "detector":
            continue
        if n.source == "derived" or _strong(n.signature):
            found.append(n)
            score += 3
        elif n.severity == "ERROR":
            found.append(n)
            score += 0.5 * n.count
    return found if score >= PATROL_MIN_SCORE else []
