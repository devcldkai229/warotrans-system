"""Output contract of the Visualizer: which series to plot and where the meaningful points are."""

from __future__ import annotations

from pydantic import BaseModel

from warotrans_ai.domain.visualization import MarkerRole


class MarkerOut(BaseModel):
    at: str                      # ISO-8601, must be the time of a cited evidence item or a series sample
    role: MarkerRole             # ONSET, CAUSE, EFFECT, CONTEXT
    label: str                   # short: what happens at this point
    evidence_ids: list[str]
    series_id: str               # the series the marker sits on ('' for a vertical marker across the chart)


class ChartOut(BaseModel):
    title: str
    series_ids: list[str]        # ids without the 'series:' prefix
    markers: list[MarkerOut]


class MapMomentOut(BaseModel):
    title: str
    at: str
    robots: list[str]
    evidence_ids: list[str]


class VisualizerOut(BaseModel):
    charts: list[ChartOut]
    map_moments: list[MapMomentOut]
