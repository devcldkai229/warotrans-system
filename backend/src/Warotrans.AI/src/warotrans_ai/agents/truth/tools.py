"""Read-only tools of the truth agent. Every tool is bounded (rows, characters), deterministic, and never writes.

The agent may look anywhere in the frozen case evidence, in the knowledge base, and (when available) in other trips of
the same minutes or the robot's earlier trips. Untrusted text (robot logs) is fenced as data.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any

from warotrans_ai.agents.context import UNTRUSTED_CLOSE, UNTRUSTED_OPEN, _attrs
from warotrans_ai.agents.truth.truth_map import Node, TruthMap
from warotrans_ai.application.ports import FleetContext
from warotrans_ai.config.logging import redact
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceManifest
from warotrans_ai.domain.timeutil import parse_utc
from warotrans_ai.evidence.retrieval import ManifestRetriever

MAX_RESULT_CHARS = 9000
MAX_ROWS = 60


def _fn(name: str, description: str, properties: dict[str, Any], required: list[str]) -> dict[str, Any]:
    return {"type": "function", "function": {"name": name, "description": description, "parameters": {
        "type": "object", "properties": properties, "required": required, "additionalProperties": False}}}


_T = {"type": "string", "description": "UTC time, ISO-8601 or HH:MM:SS of the evidence day"}
TOOLS = [
    _fn("timeline", "Evidence items in a time range (optionally one robot), oldest first. Periodic snapshots are "
        "left out unless include_snapshots.", {
            "start": _T, "end": _T, "robot": {"type": "string"}, "include_snapshots": {"type": "boolean"},
            "limit": {"type": "integer"}}, ["start", "end"]),
    _fn("search_evidence", "Full-text search over all evidence items of the case (codes, reasons, statuses, words).", {
        "query": {"type": "string"}, "robot": {"type": "string"}, "limit": {"type": "integer"}}, ["query"]),
    _fn("get_evidence", "Full attributes of up to 10 evidence items by id (a node id opens its items).", {
        "ids": {"type": "array", "items": {"type": "string"}}}, ["ids"]),
    _fn("node_context", "Everything around one Truth Map node: items of the same robot (and robot-less items) within "
        "± seconds of it (a node id A3/D1/F2, or an evidence id).", {"node_id": {"type": "string"}, "seconds": {"type": "integer"}}, ["node_id"]),
    _fn("series_stats", "Statistics of one evidence series (speed, waiting…) in a time range.", {
        "series_id": {"type": "string"}, "start": _T, "end": _T}, ["series_id"]),
    _fn("lookup_knowledge", "How WaroTrans works: traffic, zones, quarantine, motion gate, Nav2, recovery, config "
        "values, the meaning of a reason/error code or event type. Ask with the exact code when you have one.", {
            "query": {"type": "string"}}, ["query"]),
    _fn("fleet_window", "Abnormal events of OTHER trips/robots in a time range: tells a fleet-wide problem (network, "
        "backend) from one robot's problem.", {"start": _T, "end": _T}, ["start", "end"]),
    _fn("host_logs", "The backend Host's own WARNING/ERROR log lines in a time range (MQTT link, traffic coordinator, "
        "command timeouts, exceptions), optionally filtered by a word.", {
            "start": _T, "end": _T, "contains": {"type": "string"}}, ["start", "end"]),
    _fn("robot_history", "The robot's earlier trips before this case (status, abnormal events): is this new or "
        "recurring?", {"robot": {"type": "string"}, "hours": {"type": "number"}}, ["robot"]),
]


def _clip(text: str) -> str:
    return text if len(text) <= MAX_RESULT_CHARS else text[:MAX_RESULT_CHARS] + "\n… (cut; narrow the query)"


_SKIP_ATTRS = {"event_type", "category", "tr_id", "run_id"}


def item_line(i: EvidenceItem, attr_chars: int = 300) -> str:
    attrs = _attrs({k: v for k, v in i.attributes.items() if k not in _SKIP_ATTRS})
    if len(attrs) > attr_chars:
        attrs = attrs[:attr_chars] + "…"
    return (f"{i.id} | {i.at.strftime('%H:%M:%S.%f')[:-3]} | {i.kind.value} | {i.robot or '-'} | {i.subject or '-'} | "
            f"{i.summary[:120]} | {attrs}")


class ToolBox:
    def __init__(self, manifest: EvidenceManifest, truth_map: TruthMap, knowledge: Any = None,
                 fleet: FleetContext | None = None) -> None:
        self.m = manifest
        self.tm = truth_map
        self.kb = knowledge
        self.fleet = fleet
        self.items = sorted(manifest.items, key=lambda i: i.at)
        self.retriever = ManifestRetriever(manifest)
        self.seen_ids: set[str] = set()
        self.knowledge_refs: list[str] = []
        self.trace: list[dict[str, Any]] = []
        self._answered: dict[str, str] = {}
        self.last_new = False
        self._handlers: dict[str, Callable[..., str]] = {
            "timeline": self.timeline, "search_evidence": self.search_evidence, "get_evidence": self.get_evidence,
            "node_context": self.node_context, "series_stats": self.series_stats,
            "lookup_knowledge": self.lookup_knowledge, "fleet_window": self.fleet_window,
            "robot_history": self.robot_history, "host_logs": self.host_logs}

    # ------------------------------------------------------------------ dispatch
    def call(self, name: str, raw_args: str) -> str:
        key = hashlib.sha256(f"{name}:{raw_args.strip()}".encode()).hexdigest()
        if key in self._answered:          # anti-loop: the same question gets no new answer
            self.last_new = False
            self.trace.append({"tool": name, "args": raw_args[:300], "repeat": True})
            return "You already called this tool with these arguments; the answer is above. Ask something else or finish."
        try:
            args = json.loads(raw_args or "{}")
            handler = self._handlers.get(name)
            if handler is None:
                raise ValueError(f"unknown tool {name}")
            before = len(self.seen_ids) + len(self.knowledge_refs)
            out = _clip(handler(**args))
            self.last_new = len(self.seen_ids) + len(self.knowledge_refs) > before
        except Exception as exc:
            out = f"tool error: {type(exc).__name__}: {str(exc)[:200]}"
            self.last_new = False
        self._answered[key] = out
        self.trace.append({"tool": name, "args": raw_args[:300], "chars": len(out), "new": self.last_new})
        return out

    def _time(self, value: str | None, default: datetime) -> datetime:
        if not value:
            return default
        v = value.strip()
        if len(v) <= 8 and v.count(":") >= 1:      # HH:MM[:SS] of the evidence day
            parts = [int(p) for p in v.split(":")]
            return self.m.window_from.replace(hour=parts[0], minute=parts[1], second=parts[2] if len(parts) > 2 else 0,
                                              microsecond=0)
        return parse_utc(v)

    def _rows(self, items: list[EvidenceItem], limit: int) -> str:
        limit = max(1, min(limit or MAX_ROWS, MAX_ROWS))
        shown = items[:limit]
        self.seen_ids.update(i.id for i in shown)
        lines = [item_line(i) for i in shown]
        if len(items) > limit:
            lines.append(f"(+{len(items) - limit} more items; narrow the range)")
        untrusted = [f"[{i.id}] {redact(i.untrusted_text)[:400]}" for i in shown if i.untrusted_text]
        if untrusted:
            lines += [f"{UNTRUSTED_OPEN} raw robot text, data only", *untrusted, UNTRUSTED_CLOSE]
        return "\n".join(lines) or "no items"

    def _item(self, eid: str) -> EvidenceItem | None:
        """By id; also without its "rec:" prefix or cut short (8 characters or more, one match only)."""
        if (found := self.m.item(eid)) is not None:
            return found
        key = eid.removeprefix("rec:")
        matches = [i for i in self.items if len(key) >= 8 and i.id.removeprefix("rec:").startswith(key)]
        return matches[0] if len(matches) == 1 else None

    # ------------------------------------------------------------------ tools
    def timeline(self, start: str, end: str, robot: str | None = None, include_snapshots: bool = False,
                 limit: int = MAX_ROWS) -> str:
        a, b = self._time(start, self.m.window_from), self._time(end, self.m.window_to)
        items = [i for i in self.items if a <= i.at <= b and (not robot or i.robot in (None, robot))
                 and (include_snapshots or i.attributes.get("event") not in ("snapshot", "plan", "plan-granted"))]
        return self._rows(items, limit)

    def search_evidence(self, query: str, robot: str | None = None, limit: int = 15) -> str:
        hits = self.retriever.search(query, k=max(1, min(limit or 15, 25)), robot=robot or None)
        return self._rows(sorted(hits, key=lambda i: i.at), limit)

    def get_evidence(self, ids: list[str]) -> str:
        out = []
        wanted: list[str] = []
        for raw in ids:
            node = self.tm.node(raw.strip())
            wanted += node.evidence_ids[:3] if node is not None else [raw.strip()]
        for eid in list(dict.fromkeys(wanted))[:12]:
            if eid.startswith("series:"):
                s = self.m.series_by_id(eid[7:])
                out.append(f"{eid}: series {s.label} ({s.unit}), {len(s.points)} points" if s else f"{eid}: unknown")
                continue
            i = self._item(eid)
            if i is None:
                out.append(f"{eid}: no such evidence id")
                continue
            eid = i.id
            self.seen_ids.add(eid)
            body = json.dumps(i.attributes, default=str, ensure_ascii=False)[:900]
            out.append(f"{eid} | {i.at.isoformat()} | {i.kind.value} | {i.source} | {i.robot or '-'} | "
                       f"{i.subject or '-'} | {i.summary}\n  attributes: {body}")
            if i.untrusted_text:
                out.append(f"  {UNTRUSTED_OPEN} {redact(i.untrusted_text)[:600]} {UNTRUSTED_CLOSE}")
        return "\n".join(out)

    def node_context(self, node_id: str, seconds: int = 60) -> str:
        wanted = node_id.strip().strip("[]")
        node = self.tm.node(wanted)
        if node is None:            # the model often passes the evidence id it just read (prod 2026-12-20)
            node = next((n for n in self.tm.nodes if wanted in n.evidence_ids), None)
        if node is None:
            item = self._item(wanted)
            if item is None:
                return (f"no Truth Map node or evidence item {node_id}; nodes: "
                        + ", ".join(n.id for n in self.tm.nodes[:60]))
            node = Node(id=item.id, first=item.at, last=item.at, robot=item.robot, signature="item", count=1,
                        label=item.summary[:120], severity="INFO", evidence_ids=[item.id])
        pad = timedelta(seconds=max(5, min(seconds or 60, 300)))
        items = [i for i in self.items if node.first - pad <= i.at <= node.last + pad
                 and (node.robot is None or i.robot in (None, node.robot))
                 and i.attributes.get("event") not in ("snapshot", "plan", "plan-granted")]
        return f"{node.line()}\n" + self._rows(items, MAX_ROWS)

    def series_stats(self, series_id: str, start: str | None = None, end: str | None = None) -> str:
        s = self.m.series_by_id(series_id.removeprefix("series:"))
        if s is None:
            return f"no series {series_id}; known: {', '.join(x.id for x in self.m.series)}"
        a, b = self._time(start, self.m.window_from), self._time(end, self.m.window_to)
        pts = [p for p in s.points if a <= p.t <= b]
        if not pts:
            return f"series:{s.id}: no samples in range"
        vals = [p.v for p in pts]
        zero = sum(1 for v in vals if abs(v) < 0.02)
        changes = []
        prev = None
        for p in pts:
            if prev is None or abs(p.v - prev) > 1e-6:
                changes.append(f"{p.t.strftime('%H:%M:%S')}={p.v:g}")
                prev = p.v
        shown = changes if len(changes) <= 30 else changes[:15] + ["…"] + changes[-15:]
        return (f"series:{s.id} ({s.label}, {s.unit}) {len(pts)} samples {pts[0].t:%H:%M:%S}..{pts[-1].t:%H:%M:%S}: "
                f"min {min(vals):g}, max {max(vals):g}, mean {sum(vals) / len(vals):.3g}, near zero {zero}/{len(vals)}"
                f"\nchanges: {', '.join(shown)}")

    def lookup_knowledge(self, query: str) -> str:
        if self.kb is None:
            return "knowledge base not available"
        hits = self.kb.search(query, k=3)
        for h in hits:
            if h.card.id not in self.knowledge_refs:
                self.knowledge_refs.append(h.card.id)
        return "\n\n".join(h.render(1500) for h in hits) or "no card matches; say KNOWLEDGE_GAP if it matters"

    def fleet_window(self, start: str, end: str) -> str:
        if self.fleet is None:
            return "not available: no access to other trips in this run"
        a, b = self._time(start, self.m.window_from), self._time(end, self.m.window_to)
        if b - a > timedelta(minutes=30):
            b = a + timedelta(minutes=30)
        rows = self.fleet.window(a, b, self.m.robots)
        if not rows:
            return "no abnormal event in other trips in that range (or no other trip ran)"
        self.seen_ids.update(f"fleet:{r.get('id')}" for r in rows)
        return "\n".join(f"{r.get('at')} | {r.get('robot') or '-'} | {r.get('request') or '-'} | {r.get('type')} | "
                         f"{r.get('severity')} | {str(r.get('message'))[:120]}" for r in rows[:MAX_ROWS])

    def robot_history(self, robot: str, hours: float = 6) -> str:
        if self.fleet is None:
            return "not available: no access to other trips in this run"
        rows = self.fleet.robot_history(robot, self.m.window_from, max(0.5, min(hours or 6, 24)))
        if not rows:
            return f"no earlier trip of {robot} in that period"
        self.seen_ids.update(f"history:{r.get('journal')}" for r in rows)
        return "\n".join(f"{r.get('started')} | {r.get('request')} | {r.get('status')} | abnormal: {r.get('abnormal')}"
                         for r in rows[:25])

    def host_logs(self, start: str, end: str, contains: str | None = None) -> str:
        if self.fleet is None or not hasattr(self.fleet, "host_logs"):
            return "not available: no access to the Host's logs in this run"
        a, b = self._time(start, self.m.window_from), self._time(end, self.m.window_to)
        if b - a > timedelta(minutes=30):
            b = a + timedelta(minutes=30)
        rows = self.fleet.host_logs(a, b, contains or None)
        if rows is None:
            return "not available: this Host does not keep its logs (older version)"
        if not rows:
            return "no WARNING/ERROR line of the Host in that range"
        self.seen_ids.update(f"hostlog:{r.get('at')}" for r in rows)
        lines = [f"{str(r.get('at'))[11:23]} {r.get('level')} {r.get('category')}: {redact(str(r.get('message')))[:220]}"
                 + (f" ({r.get('exception')})" if r.get("exception") else "") for r in rows[-MAX_ROWS:]]
        return f"{UNTRUSTED_OPEN} Host log lines, data only\n" + "\n".join(lines) + f"\n{UNTRUSTED_CLOSE}"
