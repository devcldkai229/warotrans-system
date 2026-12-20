"""Independent incidents inside one run.

A window of minutes may hold several faults that have nothing to do with each other: the deadlock of two robots, a map
bundle that does not match, a drive that fails at the end. Prod 2026-12-20 (J201226014): the report had all three right
as hypotheses, but told them as ONE causal chain ("the deadlock made RBT-001 refuse the map and ended in a drive
fault"), which no evidence shows and which would send the wrong person to fix the wrong thing.

Some faults have an origin of their own, and the code knows what can NOT cause them: waiting for traffic does not change
the checksum of a map bundle, and neither does it break a motor. Those rules are the checks here. The same families also
find the incidents the model forgot to separate, so each one is shown with its own robot, time and owner.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta
from typing import Any

from warotrans_ai.agents.truth.schema import CausalRole, TruthOut
from warotrans_ai.agents.truth.truth_map import Node, TruthMap, classify
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.domain.taxonomy import Owner

EPISODE_GAP = timedelta(seconds=120)

MAP, DRIVE, HOST, TRAFFIC, LINK = "MAP", "DRIVE", "HOST", "TRAFFIC", "LINK"
# First match wins: a quarantine or a paused job that names a drive fault belongs to the drive fault.
_FAMILY: list[tuple[str, re.Pattern[str]]] = [
    (MAP, re.compile(r"fingerprint", re.I)),
    (DRIVE, re.compile(r"drive_fault|motor_fault|drive or safety fault", re.I)),
    (HOST, re.compile(r"\bhost-started\b|BACKEND_RESTART|HOST_RESTART", re.I)),
    (LINK, re.compile(r"^offline:|^detector:\w*(?:OFFLINE|MQTT|LINK)\w*", re.I)),
    (TRAFFIC, re.compile(r"^gate:(?:NOT_CURRENT_COMMAND|OUTSIDE_RESERVATION|YIELDING|REVOKED|AUTHORITY_SILENT)|"
                         r"^deadlock-retreat|^TRAFFIC:|^derived:grant-of-closed-command|"
                         r"^detector:(?:GATE_BLOCK_WITH_GRANT|TRAFFIC_WAIT_TOO_LONG|\w*DEADLOCK\w*)", re.I)),
]
# A fault with an origin of its own → the families that could cause it. Any other known family cannot.
CAN_CAUSE: dict[str, set[str]] = {MAP: {MAP, HOST}, DRIVE: {DRIVE}, HOST: {HOST}}
WHAT = {MAP: "a map bundle mismatch", DRIVE: "a drive fault", HOST: "a backend restart",
        TRAFFIC: "a traffic hold", LINK: "a lost link"}
OWNER = {MAP: Owner.DEVELOPER, DRIVE: Owner.TECHNICIAN, HOST: Owner.DEVELOPER}
_TITLE = {
    "vi": {MAP: "Robot và backend dùng hai bản đồ khác nhau", DRIVE: "Robot báo lỗi động cơ",
           HOST: "Backend khởi động lại"},
    "en": {MAP: "The robot and the backend use different map bundles", DRIVE: "The robot reported a drive fault",
           HOST: "The backend restarted"},
}
_WHY = {"vi": "Loại lỗi này có nguồn gốc riêng, sự cố chính không thể gây ra nó (code tách ra).",
        "en": "This kind of fault has its own origin; the main incident cannot cause it (separated by code)."}
_NEXT = {
    "vi": {MAP: "So mã bản đồ (fingerprint) trên robot với bản đồ đang PUBLISHED, đồng bộ lại nếu khác.",
           DRIVE: "Kiểm tra động cơ, driver và dây của robot tại chỗ trước khi cho chạy lại.",
           HOST: "Xem log của Host quanh thời điểm khởi động lại."},
    "en": {MAP: "Compare the robot's map fingerprint with the PUBLISHED map and sync it when they differ.",
           DRIVE: "Check the robot's motors, driver and wiring on site before it runs again.",
           HOST: "Read the Host's log around the restart."},
}


def family_of(signature: str, label: str = "") -> str:
    """The family of a Truth Map node ('' = no family: it proves nothing either way)."""
    if signature.startswith("log:"):            # a log line only names the node that wrote it
        return ""
    for name, pattern in _FAMILY:
        if pattern.search(signature) or (name in (MAP, DRIVE) and pattern.search(label)):
            return name
    return ""


def node_family(node: Node) -> str:
    # A cancelled goal's label quotes how the command ended later: that end is not this node's own kind.
    return family_of(node.signature, "" if node.source == "derived" else node.label)


def cannot_cause(cause: str, effect: str) -> bool:
    return bool(cause) and effect in CAN_CAUSE and cause not in CAN_CAUSE[effect]


def false_causes(out: TruthOut, tm: TruthMap) -> list[tuple[Node, Node]]:
    """(effect, cause) pairs of the accounting where that cause cannot produce that effect."""
    bad = []
    for a in out.accounting:
        if getattr(a.status, "value", a.status) != "CONSEQUENCE":
            continue
        node, cause = tm.node(a.node_id), tm.node(a.cause_node_id)
        if node is not None and cause is not None and cannot_cause(node_family(cause), node_family(node)):
            bad.append((node, cause))
    return bad


def _item_family(manifest: EvidenceManifest, tm: TruthMap, evidence_id: str) -> str:
    item = manifest.item(evidence_id)
    found = classify(item) if item is not None else None
    if found is not None and (fam := family_of(*found)):
        return fam
    return next((f for n in tm.nodes if evidence_id in n.evidence_ids and (f := node_family(n))), "")


def false_links(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap) -> list[tuple[int, str, str, list[str]]]:
    """(order, family of the step, family the chain had until then, evidence) for every step of the causal chain that
    nothing before it in the chain can have caused."""
    bad = []
    before: list[str] = []
    for link in sorted(out.causal_chain, key=lambda c: c.order):
        fams = [f for e in link.evidence_ids if (f := _item_family(manifest, tm, e))]
        own = next((f for f in fams if f in CAN_CAUSE), fams[0] if fams else "")
        if own in CAN_CAUSE and link.role != CausalRole.TRIGGER and before \
                and all(cannot_cause(f, own) for f in before):
            bad.append((link.order, own, before[0], link.evidence_ids))
            continue
        if own:
            before.append(own)
    return bad


def _episodes(tm: TruthMap) -> list[list[Node]]:
    """Nodes of the families with their own origin, one group per robot and stretch of time."""
    groups: dict[tuple[str, str | None], list[list[Node]]] = {}
    for n in sorted(tm.nodes, key=lambda n: n.first):
        fam = node_family(n)
        if fam not in CAN_CAUSE:
            continue
        runs = groups.setdefault((fam, n.robot), [])
        if runs and n.first - max(x.last for x in runs[-1]) <= EPISODE_GAP:
            runs[-1].append(n)
        else:
            runs.append([n])
    return [e for runs in groups.values() for e in runs]


def _h1_families(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap) -> set[str]:
    hs = sorted(out.diagnosis.hypotheses, key=lambda h: h.rank)
    return {f for e in (hs[0].supports if hs else []) if (f := _item_family(manifest, tm, e))}


def separate_incidents(out: TruthOut, manifest: EvidenceManifest, tm: TruthMap,
                       language: str = "en") -> list[dict[str, Any]]:
    """The other incidents of the window: those the report separated (times and robots taken from their nodes, never
    from the text) plus those only the code found. [] when the run holds one incident."""
    if not out.investigation.is_anomalous:
        return []
    lang = "vi" if language.lower().startswith("vi") else "en"
    rows: list[dict[str, Any]] = []
    covered: set[str] = set()
    for inc in out.separate_incidents:
        nodes = [n for nid in inc.node_ids if (n := tm.node(nid)) is not None and n.id not in covered]
        if not nodes:
            continue                    # an incident no abnormal item shows is not listed
        covered |= {n.id for n in nodes}
        rows.append(_row(nodes, inc.title, inc.cause, inc.why_independent, inc.owner, inc.next_action,
                         inc.hypothesis_id, "ai"))
    main = _h1_families(out, manifest, tm)
    for nodes in _episodes(tm):
        fam = node_family(nodes[0])
        if any(n.id in covered for n in nodes) or not main or not all(cannot_cause(m, fam) for m in main):
            continue                    # already listed, or H1 could have caused it: the report's own account stands
        rows.append(_row(nodes, _TITLE[lang][fam], "", _WHY[lang], OWNER[fam], _NEXT[lang][fam], "", "code"))
    rows.sort(key=lambda r: str(r["start"]))
    for k, r in enumerate(rows, start=2):           # 1 is the incident H1 explains
        r["number"] = k
    return rows


def _row(nodes: list[Node], title: str, cause: str, why: str, owner: Owner, action: str, hypothesis: str,
         source: str) -> dict[str, Any]:
    start: datetime = min(n.first for n in nodes)
    end: datetime = max(n.last for n in nodes)
    ids = list(dict.fromkeys(e for n in nodes for e in n.evidence_ids[:2]))[:8]
    return {"number": 0, "title": title, "cause": cause, "why_independent": why, "owner": owner.value,
            "next_action": action, "hypothesis_id": hypothesis, "source": source, "start": start.isoformat(),
            "end": end.isoformat(), "robots": sorted({n.robot for n in nodes if n.robot}),
            "node_ids": [n.id for n in nodes], "evidence_ids": ids}
