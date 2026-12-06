"""Small builder for synthetic incidents. Every scenario has a known injected cause (ground truth)."""

from __future__ import annotations

import itertools
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from warotrans_ai.domain.evidence import (
    ClockQuality,
    EvidenceItem,
    EvidenceKind,
    EvidenceManifest,
    Series,
    SeriesPoint,
)
from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Subsystem

T0 = datetime(2026, 11, 23, 10, 40, 0, tzinfo=UTC)


@dataclass
class Expected:
    detectors: list[str]
    group: FaultGroup | None
    subsystem: Subsystem | None
    owner: Owner | None
    cause_keywords: list[str]
    onset_from: datetime | None = None
    onset_to: datetime | None = None
    cause_evidence: list[str] = field(default_factory=list)   # the evidence that marks the cause point
    needs_more_evidence: bool = False
    forbidden_phrases: list[str] = field(default_factory=list)
    reference_answer: str = ""                               # for RAGAS factual correctness
    question: str = ""                                       # chat question for RAGAS


@dataclass
class Scenario:
    id: str
    title: str
    category: str               # A..E, NEGATIVE, ADVERSARIAL
    manifest: EvidenceManifest
    expected: Expected


class ScenarioBuilder:
    def __init__(self, scenario_id: str, robots: tuple[str, ...] = ("RBT-001", "RBT-002"),
                 window_s: int = 600) -> None:
        self.id = scenario_id
        self.items: list[EvidenceItem] = []
        self.series: list[Series] = []
        self.robots = list(robots)
        self.window_s = window_s
        self.capabilities = {
            "RBT-001": ["wheel_encoders", "imu", "lidar"],
            "RBT-002": ["wheel_encoders", "imu", "lidar", "camera"],
        }
        self.missing: list[str] = []
        self.clock = ClockQuality.GOOD
        self._seq = itertools.count(1)

    def t(self, seconds: float) -> datetime:
        return T0 + timedelta(seconds=seconds)

    def add(self, kind: EvidenceKind, at_s: float, source: str, summary: str, robot: str | None = None,
            subject: str | None = None, untrusted_text: str | None = None, **attributes: Any) -> str:
        eid = f"ev-{self.id}-{next(self._seq):03d}"
        self.items.append(EvidenceItem(id=eid, kind=kind, at=self.t(at_s), source=source, summary=summary,
                                       robot=robot, subject=subject, attributes=attributes,
                                       untrusted_text=untrusted_text))
        return eid

    # convenience -----------------------------------------------------------------
    def domain(self, at_s: float, entity: str, entity_id: str, status: str, summary: str, **attrs: Any) -> str:
        return self.add(EvidenceKind.DOMAIN_EVENT, at_s, "warotrans-core", summary, subject=entity_id,
                        entity=entity, id=entity_id, status=status, **attrs)

    def traffic(self, at_s: float, event: str, robot: str, summary: str, **attrs: Any) -> str:
        return self.add(EvidenceKind.TRAFFIC, at_s, "traffic-coordinator", summary, robot=robot, event=event, **attrs)

    def snapshots(self, start_s: float, end_s: float, robot: str, every_s: float = 2.0, **attrs: Any) -> list[str]:
        ids = []
        s = start_s
        while s <= end_s:
            ids.append(self.traffic(s, "snapshot", robot, f"{robot} traffic {attrs.get('phase', '')} "
                                                          f"{attrs.get('waiting_reason', '')}".strip(), **attrs))
            s += every_s
        return ids

    def speed(self, robot: str, profile: list[tuple[float, float]], step_s: float = 1.0) -> str:
        """Piecewise-constant speed profile [(from_s, value), …] over the window."""
        pts = []
        s = 0.0
        while s <= self.window_s:
            v = 0.0
            for start, val in profile:
                if s >= start:
                    v = val
            pts.append(SeriesPoint(t=self.t(s), v=v))
            s += step_s
        sid = f"{robot}.speed"
        self.series.append(Series(id=sid, label=f"{robot} speed", unit="m/s", robot=robot, points=pts))
        return f"series:{sid}"

    def gate(self, robot: str, closed: list[tuple[float, float]], step_s: float = 1.0) -> str:
        pts = []
        s = 0.0
        while s <= self.window_s:
            pts.append(SeriesPoint(t=self.t(s), v=0.0 if any(a <= s <= b for a, b in closed) else 1.0))
            s += step_s
        sid = f"{robot}.gate_open"
        self.series.append(Series(id=sid, label=f"{robot} gate open", unit="bool", robot=robot, points=pts))
        return f"series:{sid}"

    def build(self, title: str, category: str, expected: Expected) -> Scenario:
        manifest = EvidenceManifest(
            id=f"man-{self.id}", window_from=T0, window_to=self.t(self.window_s), robots=self.robots,
            capabilities={r: self.capabilities.get(r, []) for r in self.robots}, items=self.items,
            series=self.series, missing=self.missing, clock_quality=self.clock,
        )
        return Scenario(id=self.id, title=title, category=category, manifest=manifest, expected=expected)
