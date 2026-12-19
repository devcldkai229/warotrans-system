"""Moves the times written in AI text from UTC (the evidence clock) to the readers' clock (Vietnam, UTC+7).

The model reads and writes evidence times in UTC; asking it to convert them fails (lab 2026-12-05: a Vietnamese
diagnosis quoted 05:02:29 while every screen showed 12:02:29). Code does it instead, and only for clock times that fall
inside the evidence window, so a time already local, a duration or an ISO timestamp (machine field) is left alone."""

from __future__ import annotations

import re
from datetime import datetime, timedelta
from typing import Any, TypeVar

from pydantic import BaseModel

T = TypeVar("T")

# HH:MM:SS or HH:MM, not part of a longer number, a timestamp (2026-12-05T05:02:29, 2026-12-05 05:02), a zone offset
# (+07:00) or a duration like 1:05:02.
_CLOCK = re.compile(r"(?<![\dT:+])(?<!\d{4}-\d{2}-\d{2} )([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?![\d:])")
# "14:19:44..14:20:02 UTC" after the times were moved to local: the zone word is then wrong, and is dropped with them.
_ZONE = re.compile(r"\x00(\s*\(?(?:UTC|GMT)(?:[+\-]0+(?::?00)?)?\)?(?![\w+\-]))?")
_MARGIN = timedelta(minutes=2)
_MAX_WINDOW = timedelta(hours=6)   # longer, and a local time could also be read as a UTC time of the window


class LocalClock:
    def __init__(self, window_from: datetime, window_to: datetime, offset_hours: float) -> None:
        self.offset = timedelta(hours=offset_hours)
        self.start, self.end = window_from - _MARGIN, window_to + _MARGIN
        self.active = bool(offset_hours) and self.end - self.start <= _MAX_WINDOW

    def _in_window(self, hh: int, mm: int, ss: int | None) -> datetime | None:
        """The UTC instant this clock time names inside the window (it may lie on either day of a window that
        crosses midnight), or None."""
        for day in {self.start.date(), self.end.date()}:
            at = datetime(day.year, day.month, day.day, hh, mm, ss or 0, tzinfo=self.start.tzinfo)
            last = at + timedelta(seconds=59) if ss is None else at      # HH:MM covers its whole minute
            if last >= self.start and at <= self.end:
                return at
        return None

    def text(self, value: str) -> str:
        if not self.active:
            return value

        def local(m: re.Match[str]) -> str:
            ss = int(m.group(3)) if m.group(3) else None
            at = self._in_window(int(m.group(1)), int(m.group(2)), ss)
            if at is None:
                return m.group(0)
            return (at + self.offset).strftime("%H:%M:%S" if ss is not None else "%H:%M") + "\x00"

        return _ZONE.sub("", _CLOCK.sub(local, value))

    def data(self, value: Any) -> Any:
        """Every string inside dicts and lists, moved to local time."""
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, list):
            return [self.data(v) for v in value]
        if isinstance(value, dict):
            return {k: self.data(v) for k, v in value.items()}
        return value

    def model(self, value: T) -> T:
        """A pydantic model with its text moved to local time (machine fields are ISO timestamps and stay)."""
        if not self.active or not isinstance(value, BaseModel):
            return value
        return type(value).model_validate(self.data(value.model_dump(mode="json")))
