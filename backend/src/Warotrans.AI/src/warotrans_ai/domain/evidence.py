"""Evidence model: what a run may cite. A manifest is frozen per run (hash) and never refreshed silently."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, Field


class EvidenceKind(StrEnum):
    DOMAIN_EVENT = "DOMAIN_EVENT"          # TR / Job / step / container transitions
    COMMAND = "COMMAND"                    # robot command lifecycle
    TRAFFIC = "TRAFFIC"                    # grants, rejects, waits, retreats, quarantine
    ROBOT_STATE = "ROBOT_STATE"            # connectivity, gate, diagnostics
    TRAJECTORY = "TRAJECTORY"              # pose samples (summarised)
    CONFIG = "CONFIG"                      # map fingerprints, workflow configuration
    HUMAN_ACTION = "HUMAN_ACTION"          # claims, scans, confirmations
    LOG = "LOG"                            # free text from robots/services (untrusted)


class ClockQuality(StrEnum):
    GOOD = "GOOD"
    PARTIAL = "PARTIAL"
    UNKNOWN = "UNKNOWN"


class EvidenceItem(BaseModel):
    id: str
    kind: EvidenceKind
    at: datetime
    source: str
    summary: str                                   # short, human readable, deterministic
    robot: str | None = None
    subject: str | None = None                     # job / step / resource the item is about
    attributes: dict[str, Any] = Field(default_factory=dict)
    untrusted_text: str | None = None              # raw log text: data, never instructions

    def search_text(self) -> str:
        parts = [self.kind.value, self.source, self.summary, self.robot or "", self.subject or ""]
        parts += [f"{k}={v}" for k, v in self.attributes.items()]
        return " ".join(parts)


class SeriesPoint(BaseModel):
    t: datetime
    v: float


class Series(BaseModel):
    """A deterministic time series computed from evidence (never produced by a model)."""

    id: str                                        # e.g. "RBT-001.speed"
    label: str
    unit: str
    robot: str | None = None
    points: list[SeriesPoint]
    evidence_ids: list[str] = Field(default_factory=list)


class EvidenceManifest(BaseModel):
    id: str
    case_id: str | None = None
    window_from: datetime
    window_to: datetime
    robots: list[str] = Field(default_factory=list)
    capabilities: dict[str, list[str]] = Field(default_factory=dict)   # robot -> declared signals
    items: list[EvidenceItem]
    series: list[Series] = Field(default_factory=list)
    missing: list[str] = Field(default_factory=list)
    clock_quality: ClockQuality = ClockQuality.GOOD

    def ids(self) -> set[str]:
        return {i.id for i in self.items} | {f"series:{s.id}" for s in self.series}

    def item(self, evidence_id: str) -> EvidenceItem | None:
        return next((i for i in self.items if i.id == evidence_id), None)

    def series_by_id(self, series_id: str) -> Series | None:
        return next((s for s in self.series if s.id == series_id), None)

    def sha256(self) -> str:
        body = self.model_dump(mode="json", exclude={"case_id"})
        return hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()
