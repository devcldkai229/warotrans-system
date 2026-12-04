"""Deterministic onset detection on series: the first sample where behaviour departs from its baseline."""

from __future__ import annotations

from datetime import datetime

from warotrans_ai.domain.evidence import Series


def onset_of_stall(series: Series, threshold: float = 0.02, min_samples: int = 3) -> datetime | None:
    """First time a speed-like series drops below `threshold` and stays there for `min_samples` samples."""
    pts = series.points
    for k in range(len(pts) - min_samples + 1):
        if pts[k].v >= threshold:
            continue
        if k > 0 and pts[k - 1].v < threshold:
            continue
        if all(p.v < threshold for p in pts[k:k + min_samples]):
            return pts[k].t
    return None


def value_at(series: Series, at: datetime) -> float | None:
    """Value of the sample nearest to `at` (used to check that a marker lies on the series)."""
    if not series.points:
        return None
    nearest = min(series.points, key=lambda p: abs((p.t - at).total_seconds()))
    return nearest.v


def within(series: Series, at: datetime) -> bool:
    return bool(series.points) and series.points[0].t <= at <= series.points[-1].t
