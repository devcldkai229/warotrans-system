"""Case fingerprints: one case per fault episode, many occurrences (no ticket spam)."""

from __future__ import annotations

import hashlib
from datetime import datetime

from warotrans_ai.detection.base import Occurrence

BUCKET_MINUTES = 30


def time_bucket(at: datetime) -> str:
    minute = (at.minute // BUCKET_MINUTES) * BUCKET_MINUTES
    return at.strftime("%Y%m%d%H") + f"{minute:02d}"


def fingerprint(occurrence: Occurrence) -> str:
    parts = [occurrence.group.value, occurrence.code, ",".join(occurrence.robots), ",".join(occurrence.keys),
             time_bucket(occurrence.start)]
    return hashlib.sha256("|".join(parts).encode()).hexdigest()[:24]
