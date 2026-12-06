"""Evidence Recorder client (read-only). Uses a WaroTrans token: the Recorder validates the same JWT as the Host and
filters a Technician to the robots assigned to them."""

from __future__ import annotations

from typing import Any

import httpx

from warotrans_ai.domain.errors import DomainError


class RecorderError(DomainError):
    code = "recorder_error"


class RecorderClient:
    def __init__(self, base_url: str, timeout: float = 20.0) -> None:
        self._http = httpx.Client(base_url=base_url.rstrip("/") + "/api/evidence", timeout=timeout)

    def _get(self, bearer: str, path: str, **params: Any) -> Any:
        r = self._http.get(path, params={k: v for k, v in params.items() if v is not None},
                           headers={"Authorization": f"Bearer {bearer}"})
        if r.status_code in (401, 403):
            raise RecorderError(f"Recorder refused {path}: {r.status_code}")
        if r.status_code == 404:
            raise RecorderError(f"Recorder has no {path}")
        r.raise_for_status()
        return r.json()

    def journals(self, bearer: str, page_size: int = 50, status: str | None = None) -> list[dict[str, Any]]:
        return list(self._get(bearer, "/journals", pageSize=page_size, status=status).get("items", []))

    def search_journals(self, bearer: str, start: str | None = None, end: str | None = None,
                        robot: str | None = None, page_size: int = 50) -> list[dict[str, Any]]:
        """Journals that overlap [start, end] (ISO), optionally of one robot code."""
        return list(self._get(bearer, "/journals", pageSize=page_size, **{"from": start, "to": end},
                              robot=robot).get("items", []))

    def journal(self, bearer: str, journal_id: str) -> dict[str, Any]:
        return dict(self._get(bearer, f"/journals/{journal_id}"))

    def replay(self, bearer: str, journal_id: str) -> dict[str, Any]:
        return dict(self._get(bearer, f"/journals/{journal_id}/replay"))

    def events(self, bearer: str, journal_id: str, limit: int = 5000) -> list[dict[str, Any]]:
        return list(self._get(bearer, f"/journals/{journal_id}/events", limit=limit))

    def trajectory(self, bearer: str, run_id: str, max_points: int = 2000) -> dict[str, Any]:
        return dict(self._get(bearer, f"/runs/{run_id}/trajectory", maxPoints=max_points))

    def plans(self, bearer: str, run_id: str) -> list[dict[str, Any]]:
        return list(self._get(bearer, f"/runs/{run_id}/plans"))

    def annotate(self, bearer: str, journal_id: str, at_utc: str, category: str, note: str,
                 run_id: str | None = None) -> dict[str, Any]:
        """The only write: an annotation on the journal, with the approving user's own token."""
        r = self._http.post(f"/journals/{journal_id}/annotations",
                            json={"atUtc": at_utc, "runId": run_id, "category": category, "note": note[:2000]},
                            headers={"Authorization": f"Bearer {bearer}"})
        if r.status_code >= 400:
            raise RecorderError(f"annotation refused: {r.status_code} {r.text[:200]}")
        return dict(r.json())
