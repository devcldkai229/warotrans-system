"""Times are UTC everywhere. A model or a source may give an ISO time without an offset: it is read as UTC."""

from __future__ import annotations

from datetime import UTC, datetime


def parse_utc(value: str) -> datetime:
    at = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    return at if at.tzinfo is not None else at.replace(tzinfo=UTC)


def iso_z(at: datetime) -> str:
    """A UTC time as ISO-8601 with an explicit Z, so no reader can take it for local time."""
    at = at if at.tzinfo is not None else at.replace(tzinfo=UTC)
    return at.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
