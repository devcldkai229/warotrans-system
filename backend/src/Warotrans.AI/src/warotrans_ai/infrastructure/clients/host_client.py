"""WaroTrans Host client. Reads with the service account; the only write (IssueReport) uses the approving user's own
token, so the report is created by that person under their permissions."""

from __future__ import annotations

from typing import Any

import httpx

from warotrans_ai.domain.errors import DomainError


class HostError(DomainError):
    code = "host_error"


class HostClient:
    def __init__(self, base_url: str, timeout: float = 15.0) -> None:
        self._http = httpx.Client(base_url=base_url.rstrip("/"), timeout=timeout)

    def current_account(self, bearer: str) -> dict[str, Any]:
        """Who the caller is (validates the token at the Host, which owns the signing key)."""
        r = self._http.get("/api/identity/me", headers={"Authorization": f"Bearer {bearer}"})
        if r.status_code in (401, 403):
            raise HostError("token rejected by WaroTrans")
        r.raise_for_status()
        return dict(r.json())

    def introspect(self, bearer: str) -> dict[str, Any] | None:
        """{subject, username, role, robotScope, expiresAt} from the Host; None on a Host without it."""
        r = self._http.get("/api/identity/introspect", headers={"Authorization": f"Bearer {bearer}"})
        if r.status_code == 404:
            return None
        if r.status_code in (401, 403):
            raise HostError("token rejected by WaroTrans")
        r.raise_for_status()
        return dict(r.json())

    def login(self, username: str, password: str) -> str:
        """Service account login (the detector worker); returns an access token."""
        r = self._http.post("/api/identity/login", json={"username": username, "password": password})
        if r.status_code >= 400:
            raise HostError(f"service login refused: {r.status_code}")
        body = r.json()
        return str(body.get("accessToken") or body["session"]["accessToken"])

    def create_issue_report(self, bearer: str, payload: dict[str, Any]) -> dict[str, Any]:
        r = self._http.post("/api/operations/issues", json=payload, headers={"Authorization": f"Bearer {bearer}"})
        if r.status_code >= 400:
            raise HostError(f"IssueReport refused: {r.status_code} {r.text[:300]}")
        return dict(r.json())

    def export_issue_to_jira(self, bearer: str, issue_id: str, body: dict[str, Any]) -> dict[str, Any]:
        """The Host's Operations module creates the Jira ticket (it holds the Jira credential, the AI never does)."""
        r = self._http.post(f"/api/operations/issues/{issue_id}/jira", json=body,
                            headers={"Authorization": f"Bearer {bearer}"})
        if r.status_code >= 400:
            raise HostError(f"Jira export refused: {r.status_code} {r.text[:300]}")
        return dict(r.json())

    def robot_ids(self, bearer: str) -> dict[str, str]:
        """Robot code → id (IssueReports reference robots by id)."""
        r = self._http.get("/api/fleet/robots", params={"pageSize": 200}, headers={"Authorization": f"Bearer {bearer}"})
        if r.status_code >= 400:
            return {}
        data = r.json()
        items = data.get("items", []) if isinstance(data, dict) else data
        return {str(i.get("code")): str(i.get("id")) for i in items if i.get("code") and i.get("id")}

    def job_id(self, bearer: str, job_no: str) -> str | None:
        """Job number → id (IssueReports reference jobs by id); None when the caller cannot see it."""
        r = self._http.get("/api/workflow-execution/jobs", params={"search": job_no, "take": 5},
                           headers={"Authorization": f"Bearer {bearer}"})
        if r.status_code >= 400:
            return None
        return next((str(i.get("id")) for i in r.json().get("items", []) if i.get("jobNo") == job_no), None)

    def traffic_snapshot(self, bearer: str) -> dict[str, Any]:
        r = self._http.get("/api/fleet/traffic/snapshot", headers={"Authorization": f"Bearer {bearer}"})
        r.raise_for_status()
        return dict(r.json())

    def system_info(self, bearer: str) -> dict[str, Any] | None:
        """Running version and effective robot/workflow configuration (GET /api/system/info); None on an older Host."""
        r = self._http.get("/api/system/info", headers={"Authorization": f"Bearer {bearer}"})
        return dict(r.json()) if r.status_code == 200 else None

    def host_logs(self, bearer: str, start: str, end: str, contains: str | None = None,
                  limit: int = 60) -> list[dict[str, Any]] | None:
        """The Host's own WARNING+ log lines (GET /api/system/logs, 7 days); None on an older Host."""
        params: dict[str, Any] = {"from": start, "to": end, "limit": limit}
        if contains:
            params["contains"] = contains
        r = self._http.get("/api/system/logs", params=params, headers={"Authorization": f"Bearer {bearer}"})
        return list(r.json().get("lines", [])) if r.status_code == 200 else None
