"""Times are UTC everywhere. A model or a source may give an ISO time without an offset: it is read as UTC."""

from __future__ import annotations

from datetime import UTC, datetime


def parse_utc(value: str) -> datetime:
    at = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    return at if at.tzinfo is not None else at.replace(tzinfo=UTC)
