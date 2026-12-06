"""Visualizer node: model picks charts and markers; deterministic builders add timeline, causal graph, diagram."""

from __future__ import annotations

from warotrans_ai.domain.timeutil import parse_utc

from datetime import datetime
from pathlib import Path

from warotrans_ai.agents.context import render_series, state_rules
from warotrans_ai.agents.state import InvestigationState
from warotrans_ai.agents.visualizer.builders import causal_graph, state_diagrams, state_timeline
from warotrans_ai.agents.visualizer.schema import VisualizerOut
from warotrans_ai.application.ports import ModelGateway
from warotrans_ai.domain.visualization import MapMomentSpec, Marker, TimeSeriesSpec

PROMPT = (Path(__file__).with_name("prompt.md")).read_text(encoding="utf-8")


def _dt(value: str) -> datetime | None:
    try:
        return parse_utc(value)
    except ValueError:
        return None


def run(state: InvestigationState, gateway: ModelGateway) -> dict[str, object]:
    manifest = state["manifest"]
    item_index = "\n".join(f"{i.id} | {i.at.isoformat()} | {i.robot or '-'} | {i.summary}"
                           for i in sorted(manifest.items, key=lambda i: i.at)
                           if i.attributes.get("event") != "snapshot")[:12000]
    user = ("SERIES AVAILABLE:\n" + "\n".join(render_series(s) for s in manifest.series)
            + "\n\nEVIDENCE ITEMS (id | time | robot | summary):\n" + item_index
            + "\n\nINVESTIGATOR:\n" + state["investigation"].model_dump_json()
            + "\n\nDIAGNOSIS:\n" + state["diagnosis"].model_dump_json())
    feedback = state.get("feedback", {}).get("visualizer", "")
    if feedback:
        user += f"\n\nYOUR PREVIOUS OUTPUT WAS REJECTED BY THE VALIDATOR. Fix: {feedback}"
    out = gateway.structured(system=state_rules(state) + "\n" + PROMPT, user=user,
                             schema=VisualizerOut, purpose="visualizer", budget=state["budget"])
    specs: list[object] = []
    for chart in out.charts:
        markers = []
        for m in chart.markers:
            at = _dt(m.at)
            if at is not None:
                markers.append(Marker(at=at, role=m.role, label=m.label, evidence_ids=m.evidence_ids or ["?"],
                                      series_id=m.series_id or None))
        onset = [m.at for m in markers]
        specs.append(TimeSeriesSpec(
            title=chart.title, series_ids=chart.series_ids or ["?"], window_from=manifest.window_from,
            window_to=manifest.window_to, markers=markers,
            highlight_from=min(onset) if onset else None, highlight_to=max(onset) if onset else None))
    for mm in out.map_moments:
        at = _dt(mm.at)
        if at is not None:
            specs.append(MapMomentSpec(title=mm.title, at=at, robots=mm.robots, evidence_ids=mm.evidence_ids or ["?"]))
    specs.append(state_timeline(manifest, [m for s in specs if isinstance(s, TimeSeriesSpec) for m in s.markers]))
    specs.extend(state_diagrams(manifest))
    graph = causal_graph(state["diagnosis"])
    if graph is not None:
        specs.append(graph)
    return {"visualizations": specs}
