"""Evidence outside the case's journal, read from the Evidence Recorder with the AI service account (read-only).

- window: abnormal events of OTHER journals in a time range (fleet-wide or one robot?);
- robot_history: the robot's earlier journals (status, WARNING/ERROR counts, first abnormal signatures).
Abnormal = the same rule the Truth Map uses (agents.truth.truth_map.classify), so both views agree.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any

from warotrans_ai.agents.truth.truth_map import classify
from warotrans_ai.evidence.journal_mapper import map_event
from warotrans_ai.infrastructure.clients.recorder_client import RecorderClient

log = logging.getLogger(__name__)
MAX_JOURNALS = 6


def _iso(at: datetime) -> str:
    return at.isoformat().replace("+00:00", "Z")


class RecorderFleet:
    def __init__(self, recorder: RecorderClient, token: Callable[[], str], exclude_journal: str | None,
                 host: Any = None) -> None:
        self.recorder, self.token, self.exclude, self.host = recorder, token, exclude_journal, host

    def system_info(self) -> dict[str, Any] | None:
        return self.host.system_info(self.token()) if self.host is not None else None

    def host_logs(self, start: datetime, end: datetime, contains: str | None) -> list[dict[str, Any]] | None:
        return self.host.host_logs(self.token(), _iso(start), _iso(end), contains) if self.host is not None else None

    def _abnormal(self, journal: dict[str, Any], start: datetime | None, end: datetime | None,
                  limit: int = 40) -> list[dict[str, Any]]:
        rows = []
        for e in self.recorder.events(self.token(), str(journal["id"]), limit=3000):
            item = map_event(e)
            if item is None or (start and item.at < start) or (end and item.at > end):
                continue
            c = classify(item)
            if c is None:
                continue
            rows.append({"id": e.get("id"), "at": item.at.strftime("%H:%M:%S"), "robot": item.robot,
                         "request": journal.get("requestCode"), "type": c[0],
                         "severity": item.attributes.get("severity"), "message": c[1]})
            if len(rows) >= limit:
                break
        return rows

    def window(self, start: datetime, end: datetime, robots: list[str]) -> list[dict[str, Any]]:
        journals = [j for j in self.recorder.search_journals(self.token(), _iso(start), _iso(end), page_size=20)
                    if str(j.get("id")) != self.exclude]
        rows: list[dict[str, Any]] = []
        for j in journals[:MAX_JOURNALS]:
            rows += self._abnormal(j, start, end, limit=15)
        return sorted(rows, key=lambda r: r["at"])

    def robot_history(self, robot: str, before: datetime, hours: float) -> list[dict[str, Any]]:
        start = before - timedelta(hours=hours)
        journals = [j for j in self.recorder.search_journals(self.token(), _iso(start), _iso(before), robot=robot,
                                                             page_size=25)
                    if str(j.get("id")) != self.exclude]
        out = []
        for k, j in enumerate(journals):
            incidents = j.get("incidents") or {}
            sigs = ""
            if k < MAX_JOURNALS and incidents:
                found = self._abnormal(j, None, None, limit=200)
                counts: dict[str, int] = {}
                for r in found:
                    counts[r["type"]] = counts.get(r["type"], 0) + 1
                sigs = ", ".join(f"{t} x{n}" for t, n in sorted(counts.items(), key=lambda x: -x[1])[:6])
            out.append({"journal": j.get("id"), "started": j.get("firstStartedAtUtc"), "request": j.get("requestCode"),
                        "status": f"{j.get('status')}/{j.get('transportStatusSnapshot')}",
                        "abnormal": sigs or (", ".join(f"{k2} {v}" for k2, v in incidents.items()) or "none")})
        return out


class ServiceToken:
    """Bearer of the AI service account (svc-ai), renewed every 10 minutes."""

    def __init__(self, login: Callable[[], str]) -> None:
        self._login = login
        self._token: tuple[str, float] | None = None

    def __call__(self) -> str:
        if self._token is None or self._token[1] < time.monotonic():
            self._token = (self._login(), time.monotonic() + 600)
        return self._token[0]


def fleet_factory(settings: Any, recorder: RecorderClient, host: Any) -> Callable[[str | None], RecorderFleet | None]:
    """journal_id -> RecorderFleet with the service account, or None when no service password is configured."""
    if not getattr(settings, "svc_password", None):
        return lambda _jid: None
    token = ServiceToken(lambda: host.login(settings.svc_user, settings.svc_password.get_secret_value()))
    return lambda jid: RecorderFleet(recorder, token, jid, host)
