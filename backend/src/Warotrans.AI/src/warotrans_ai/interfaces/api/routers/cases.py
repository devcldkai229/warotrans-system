"""Case endpoints: list, detail (with evidence for charts), open, investigate, dismiss, reopen, resolution, verify."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from warotrans_ai.application.case_service import CaseService, available_actions
from warotrans_ai.domain.case import LOOP_STAGES
from warotrans_ai.application.open_from_journal import detect_journal
from warotrans_ai.infrastructure.clients.recorder_client import RecorderClient
from warotrans_ai.interfaces.api.deps import INCIDENT_ROLES, Caller, case_service, recorder_client, repository, require_roles

router = APIRouter(prefix="/v1/cases", tags=["cases"])


class OpenCaseRequest(BaseModel):
    scenario_id: str | None = None        # synthetic scenario (demo / evaluation)
    title: str | None = None
    investigate: bool = True


class ReasonRequest(BaseModel):
    reason: str


class VerifyRequest(BaseModel):
    method: str
    passed: bool
    notes: str = ""
    evidence: list[str] = []


def _view(case_id: str, caller: Caller, svc: CaseService) -> dict[str, Any]:
    repo = svc.repo
    case = repo.get_case(case_id)
    manifest = repo.latest_manifest(case_id)
    return {
        "case": case.model_dump(mode="json") | {"loopStage": case.loop_stage},
        "loopStages": LOOP_STAGES,
        "availableActions": available_actions(case, caller.role),
        "result": repo.latest_run(case_id),
        "runs": repo.runs(case_id),
        "chat": repo.chat(case_id),
        "evidence": {"items": [i.model_dump(mode="json") for i in manifest.items],
                     "series": [s.model_dump(mode="json") for s in manifest.series],
                     "windowFrom": manifest.window_from.isoformat(), "windowTo": manifest.window_to.isoformat(),
                     "robots": manifest.robots, "missing": manifest.missing,
                     "clockQuality": manifest.clock_quality.value, "manifestSha256": manifest.sha256()},
    }


@router.get("")
def list_cases(status: str | None = None, caller: Caller = Depends(require_roles(*INCIDENT_ROLES))) -> dict[str, Any]:
    cases = repository().list_cases(status)
    return {"items": [c.model_dump(mode="json", exclude={"audit"}) | {"loopStage": c.loop_stage} for c in cases]}


@router.get("/{case_id}")
def get_case(case_id: str, caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
             svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    return _view(case_id, caller, svc)


@router.post("", status_code=202)
def open_case(body: OpenCaseRequest, caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
              svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    from evals.scenarios import by_id   # synthetic manifests ship with the evaluation package

    if not body.scenario_id:
        from fastapi import HTTPException
        raise HTTPException(422, "scenario_id is required until live evidence ingestion is enabled")
    scenario = by_id(body.scenario_id)
    case = svc.open_from_manifest(scenario.manifest, caller.username, title=body.title or scenario.title)
    if body.investigate and case.can(__import__("warotrans_ai.domain.case", fromlist=["CaseStatus"]).CaseStatus.INVESTIGATING):
        case = svc.investigate(case.id, caller.username)
    return {"caseId": case.id, "status": case.status.value}


class FromJournalRequest(BaseModel):
    investigate: bool = True
    force: bool = False          # open a manual case even when no detector fires


@router.post("/from-journal/{journal_id}", status_code=202)
def open_from_journal(journal_id: str, body: FromJournalRequest | None = None,
                      caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
                      svc: CaseService = Depends(case_service),
                      recorder: RecorderClient = Depends(recorder_client)) -> dict[str, Any]:
    """Detect on a real Recorder journal with the caller's own token (their robot scope applies)."""
    body = body or FromJournalRequest()
    found = detect_journal(svc, recorder, caller.token, journal_id, caller.username, body.investigate, body.force)
    return {"journalId": journal_id, "requestCode": found.request_code, "detectors": found.detectors,
            "items": len(found.manifest.items), "missing": found.manifest.missing,
            "caseId": found.case.id if found.case else None,
            "status": found.case.status.value if found.case else "NO_ANOMALY"}


@router.post("/{case_id}/investigate", status_code=202)
def investigate(case_id: str, caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
                svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    case = svc.investigate(case_id, caller.username)
    return {"caseId": case.id, "status": case.status.value}


@router.post("/{case_id}/dismiss")
def dismiss(case_id: str, body: ReasonRequest, caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
            svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    svc.dismiss(case_id, caller.username, body.reason)
    return _view(case_id, caller, svc)


@router.post("/{case_id}/reopen")
def reopen(case_id: str, body: ReasonRequest, caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
           svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    svc.reopen(case_id, caller.username, body.reason)
    return _view(case_id, caller, svc)


@router.post("/{case_id}/resolution")
def start_resolution(case_id: str, caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
                     svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    svc.start_resolution(case_id, caller.username)
    return _view(case_id, caller, svc)


@router.post("/{case_id}/verify")
def verify(case_id: str, body: VerifyRequest, caller: Caller = Depends(require_roles(*INCIDENT_ROLES)),
           svc: CaseService = Depends(case_service)) -> dict[str, Any]:
    svc.verify(case_id, caller.username, body.method, body.passed, body.notes, body.evidence)
    return _view(case_id, caller, svc)


@router.get("/{case_id}/status")
def status(case_id: str, caller: Caller = Depends(require_roles(*INCIDENT_ROLES))) -> dict[str, Any]:
    case = repository().get_case(case_id)
    return {"status": case.status.value, "version": case.version, "loopStage": case.loop_stage}
