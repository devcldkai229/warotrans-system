"""Human-in-the-loop endpoints: grounded chat, action proposal, server-issued approval, idempotent execution."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from warotrans_ai.application.case_service import CaseService
from warotrans_ai.interfaces.api.deps import INCIDENT_ROLES, Caller, case_service, require_roles

router = APIRouter(prefix="/v1/cases/{case_id}", tags=["interaction"])


class AskRequest(BaseModel):
    question: str


class ApproveRequest(BaseModel):
    action: str
    payload: dict[str, Any]
    case_version: int


class ExecuteRequest(BaseModel):
    payload: dict[str, Any]


@router.post("/chat")
def ask(case_id: str, body: AskRequest, caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
        svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    return svc.ask(case_id, body.question.strip()[:1000], caller.username)


@router.post("/actions/propose")
def propose(case_id: str, action: str = "CREATE_ISSUE_REPORT", caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
            svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    if action == "EXPORT_TO_JIRA":
        return svc.propose_jira(case_id, svc.settings.web_base_url)
    return svc.propose_issue_report(case_id, caller.token)


@router.post("/actions/approve")
def approve(case_id: str, body: ApproveRequest, caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
            svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    approval = svc.approve(case_id, body.action, body.payload, caller.username, body.case_version)
    return {"approvalId": approval.id, "expiresAt": approval.expires_at.isoformat()}


@router.post("/actions/{approval_id}/execute")
def execute(case_id: str, approval_id: str, body: ExecuteRequest,
            caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
            svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    case = svc.execute(case_id, approval_id, body.payload, caller.token, caller.username)
    return {"caseId": case.id, "status": case.status.value, "issueReportId": case.issue_report_id,
            "jiraKey": case.jira_key, "jiraUrl": case.jira_url}
