"""Merged, ordered timeline. When clock uncertainty exceeds the spacing of two events, their order is flagged."""

from __future__ import annotations

from datetime import timedelta

from pydantic import BaseModel

from warotrans_ai.domain.evidence import ClockQuality, EvidenceManifest

_UNCERTAINTY = {ClockQuality.GOOD: timedelta(milliseconds=50), ClockQuality.PARTIAL: timedelta(seconds=2),
                ClockQuality.UNKNOWN: timedelta(seconds=30)}


class TimelineEntry(BaseModel):
    evidence_id: str
    at: str
    kind: str
    robot: str | None
    summary: str
    ordering_ambiguous: bool = False


def build_timeline(manifest: EvidenceManifest, limit: int = 400) -> list[TimelineEntry]:
    items = sorted(manifest.items, key=lambda i: i.at)
    eps = _UNCERTAINTY[manifest.clock_quality]
    out: list[TimelineEntry] = []
    for idx, i in enumerate(items):
        near = (idx > 0 and i.at - items[idx - 1].at < eps and i.robot != items[idx - 1].robot) or (
            idx + 1 < len(items) and items[idx + 1].at - i.at < eps and i.robot != items[idx + 1].robot)
        out.append(TimelineEntry(evidence_id=i.id, at=i.at.isoformat(), kind=i.kind.value, robot=i.robot,
                                 summary=i.summary, ordering_ambiguous=bool(near)))
    if len(out) > limit:  # keep the start, the end and everything flagged by detectors' neighbourhood later
        out = out[: limit // 2] + out[-limit // 2:]
    return out
