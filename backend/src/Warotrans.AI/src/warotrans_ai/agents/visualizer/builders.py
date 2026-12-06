"""Deterministic visualization builders (no model): swimlane timeline, state diagrams, causal graph."""

from __future__ import annotations

from collections import defaultdict

from warotrans_ai.agents.diagnostician.schema import DiagnosticianOut
from warotrans_ai.domain.evidence import EvidenceKind, EvidenceManifest
from warotrans_ai.domain.visualization import (
    CausalEdge,
    CausalGraphSpec,
    Lane,
    LaneSegment,
    Marker,
    StateDiagramSpec,
    StateTimelineSpec,
    Transition,
)

# Expected transitions per entity (from the WaroTrans state machines).
EXPECTED: dict[str, set[tuple[str, str]]] = {
    "TR": {("SUBMITTED", "QUEUED"), ("QUEUED", "IN_PROGRESS"), ("IN_PROGRESS", "COMPLETED"),
           ("IN_PROGRESS", "PARTIALLY_COMPLETED"), ("IN_PROGRESS", "FAILED"), ("IN_PROGRESS", "CANCELLING"),
           ("CANCELLING", "CANCELLED"), ("IN_PROGRESS", "CANCELLED")},
    "JOB": {("CREATED", "QUEUED"), ("QUEUED", "ASSIGNED"), ("ASSIGNED", "RUNNING"), ("RUNNING", "PAUSED"),
            ("PAUSED", "RUNNING"), ("RUNNING", "COMPLETED"), ("RUNNING", "FAILED"), ("RUNNING", "CANCELLED"),
            ("RUNNING", "REASSIGNING"), ("RUNNING", "RECOVERY_REQUIRED"), ("PAUSED", "CANCELLED")},
    "STEP": {("PENDING", "READY"), ("READY", "EXECUTING"), ("EXECUTING", "WAITING"), ("WAITING", "EXECUTING"),
             ("EXECUTING", "COMPLETED"), ("EXECUTING", "FAILED"), ("WAITING", "CANCELLED"), ("EXECUTING", "CANCELLED")},
    "CONTAINER": {("PENDING", "ASSIGNED"), ("ASSIGNED", "ONBOARD"), ("ONBOARD", "DELIVERED"), ("ONBOARD", "FAILED"),
                  ("ASSIGNED", "CANCELLED"), ("ONBOARD", "CANCELLED")},
}


def state_timeline(manifest: EvidenceManifest, markers: list[Marker]) -> StateTimelineSpec:
    """One lane per entity / robot signal: domain statuses, traffic phase, gate state."""
    lanes: dict[str, list[tuple[object, str, str]]] = defaultdict(list)
    for i in sorted(manifest.items, key=lambda i: i.at):
        a = i.attributes
        if i.kind == EvidenceKind.DOMAIN_EVENT and a.get("entity") and a.get("status"):
            lanes[f"{a['entity']} {a.get('id')}"].append((i.at, str(a["status"]), i.id))
        elif i.kind == EvidenceKind.TRAFFIC and a.get("event") == "snapshot" and a.get("phase"):
            label = str(a["phase"]) + (f" ({a['waiting_reason']})" if a.get("waiting_reason") not in (None, "None") else "")
            lanes[f"{i.robot} traffic"].append((i.at, label, i.id))
        elif i.kind == EvidenceKind.ROBOT_STATE and a.get("event") == "gate":
            lanes[f"{i.robot} gate"].append((i.at, "OPEN" if a.get("open") else f"CLOSED {a.get('reason', '')}".strip(), i.id))
        elif i.kind == EvidenceKind.ROBOT_STATE and a.get("event") in ("online", "offline"):
            lanes[f"{i.robot} link"].append((i.at, str(a["event"]).upper(), i.id))
    out: list[Lane] = []
    for name, points in lanes.items():
        segments: list[LaneSegment] = []
        for idx, (at, state, eid) in enumerate(points):
            end = points[idx + 1][0] if idx + 1 < len(points) else manifest.window_to
            if segments and segments[-1].state == state:
                segments[-1].end = end  # type: ignore[assignment]
                segments[-1].evidence_ids.append(eid)
            else:
                segments.append(LaneSegment(start=at, end=end, state=state, evidence_ids=[eid]))  # type: ignore[arg-type]
        out.append(Lane(name=name, segments=segments))
    return StateTimelineSpec(title="State timeline", lanes=out[:12], markers=markers)


def state_diagrams(manifest: EvidenceManifest) -> list[StateDiagramSpec]:
    """Observed transitions per TR/Job, compared with the expected state machine."""
    per_entity: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)
    for i in sorted(manifest.items, key=lambda i: i.at):
        a = i.attributes
        if i.kind == EvidenceKind.DOMAIN_EVENT and a.get("entity") in EXPECTED and a.get("status"):
            per_entity[(str(a["entity"]), str(a.get("id")))].append((str(a["status"]), i.id))
    out = []
    for (entity, eid), seq in per_entity.items():
        if len(seq) < 2 and entity not in ("TR",):
            continue
        states = list(dict.fromkeys(s for s, _ in seq))
        transitions = [Transition(source=a[0], target=b[0], observed=True, expected=(a[0], b[0]) in EXPECTED[entity],
                                  evidence_ids=[b[1]])
                       for a, b in zip(seq, seq[1:], strict=False) if a[0] != b[0]]
        current = seq[-1][0]
        # Show the expected next step from the current state, so a missing transition is visible.
        for src, dst in sorted(EXPECTED[entity]):
            if src == current and dst in ("COMPLETED", "CANCELLED", "PARTIALLY_COMPLETED"):
                transitions.append(Transition(source=src, target=dst, observed=False, expected=True))
                states.append(dst)
        out.append(StateDiagramSpec(title=f"{entity} {eid}", entity=f"{entity} {eid}",
                                    states=list(dict.fromkeys(states)), transitions=transitions, current_state=current))
    return out[:4]


def causal_graph(diagnosis: DiagnosticianOut) -> CausalGraphSpec | None:
    edges = [CausalEdge(hypothesis_id=h.id, evidence_id=e, relation="SUPPORTS") for h in diagnosis.hypotheses for e in h.supports]
    edges += [CausalEdge(hypothesis_id=h.id, evidence_id=e, relation="REFUTES") for h in diagnosis.hypotheses for e in h.refutes]
    return CausalGraphSpec(title="Hypotheses and evidence", edges=edges) if edges else None
