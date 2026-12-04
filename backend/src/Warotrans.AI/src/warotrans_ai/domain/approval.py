"""Server-issued approvals. A model output that claims something is approved carries no authority."""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta
from typing import Any

from pydantic import BaseModel

from warotrans_ai.domain.errors import ApprovalInvalid

APPROVAL_TTL = timedelta(minutes=15)
ALLOWED_ACTIONS = frozenset({"CREATE_ISSUE_REPORT", "EXPORT_TO_JIRA", "ANNOTATE_JOURNAL", "DISMISS_CASE"})


class Approval(BaseModel):
    id: str
    case_id: str
    action: str
    payload: dict[str, Any]
    payload_sha256: str
    approver: str
    expected_case_version: int
    expires_at: datetime
    used_at: datetime | None = None

    @staticmethod
    def hash_payload(payload: dict[str, Any]) -> str:
        return hashlib.sha256(json.dumps(payload, sort_keys=True, default=str).encode()).hexdigest()

    def check_usable(self, payload: dict[str, Any], case_version: int, now: datetime | None = None) -> None:
        now = now or datetime.now(UTC)
        if self.action not in ALLOWED_ACTIONS:
            raise ApprovalInvalid(f"action {self.action} is not allowed")
        if self.used_at is not None:
            raise ApprovalInvalid("approval already used")
        if now > self.expires_at:
            raise ApprovalInvalid("approval expired")
        if self.hash_payload(payload) != self.payload_sha256:
            raise ApprovalInvalid("payload changed after approval")
        if case_version != self.expected_case_version:
            raise ApprovalInvalid("case changed after approval")
