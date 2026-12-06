"""Visualization specs the UI renders deterministically.

Data always come from evidence series/items. The model only chooses what to show and where to put markers, and
every marker cites evidence (checked by the validator).
"""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, Field


class MarkerRole(StrEnum):
    ONSET = "ONSET"      # where the abnormal behaviour starts
    CAUSE = "CAUSE"      # the point that triggers it
    EFFECT = "EFFECT"    # a visible consequence
    CONTEXT = "CONTEXT"


class Marker(BaseModel):
    at: datetime
    role: MarkerRole
    label: str
    evidence_ids: list[str] = Field(min_length=1)
    series_id: str | None = None


class TimeSeriesSpec(BaseModel):
    kind: Literal["TIME_SERIES"] = "TIME_SERIES"
    title: str
    series_ids: list[str] = Field(min_length=1)
    window_from: datetime
    window_to: datetime
    markers: list[Marker] = Field(default_factory=list)
    highlight_from: datetime | None = None
    highlight_to: datetime | None = None


class LaneSegment(BaseModel):
    start: datetime
    end: datetime
    state: str
    evidence_ids: list[str] = Field(default_factory=list)


class Lane(BaseModel):
    name: str                     # e.g. "Job J1", "RBT-001 traffic", "Gate"
    segments: list[LaneSegment]


class StateTimelineSpec(BaseModel):
    kind: Literal["STATE_TIMELINE"] = "STATE_TIMELINE"
    title: str
    lanes: list[Lane]
    markers: list[Marker] = Field(default_factory=list)


class Transition(BaseModel):
    source: str
    target: str
    observed: bool
    expected: bool
    evidence_ids: list[str] = Field(default_factory=list)


class StateDiagramSpec(BaseModel):
    kind: Literal["STATE_DIAGRAM"] = "STATE_DIAGRAM"
    title: str
    entity: str
    states: list[str]
    transitions: list[Transition]
    current_state: str | None = None


class CausalEdge(BaseModel):
    hypothesis_id: str
    evidence_id: str
    relation: Literal["SUPPORTS", "REFUTES"]


class CausalGraphSpec(BaseModel):
    kind: Literal["CAUSAL_GRAPH"] = "CAUSAL_GRAPH"
    title: str
    edges: list[CausalEdge]


class MapMomentSpec(BaseModel):
    kind: Literal["MAP_MOMENT"] = "MAP_MOMENT"
    title: str
    at: datetime
    robots: list[str]
    evidence_ids: list[str] = Field(min_length=1)


VisualizationSpec = Annotated[
    TimeSeriesSpec | StateTimelineSpec | StateDiagramSpec | CausalGraphSpec | MapMomentSpec,
    Field(discriminator="kind"),
]
