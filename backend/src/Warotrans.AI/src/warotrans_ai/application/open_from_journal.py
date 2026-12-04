"""Detect on a real Recorder journal and open (or re-count) a case. Read-only toward WaroTrans."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from warotrans_ai.application.case_service import CaseService
from warotrans_ai.detection.registry import run_detectors
from warotrans_ai.domain.case import Case, CaseStatus
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.evidence.journal_mapper import build_manifest
from warotrans_ai.infrastructure.clients.recorder_client import RecorderClient


@dataclass
class JournalDetection:
    journal_id: str
    request_code: str | None
    manifest: EvidenceManifest
    detectors: list[dict[str, Any]] = field(default_factory=list)
    case: Case | None = None


def fetch_manifest(recorder: RecorderClient, bearer: str, journal_id: str) -> tuple[dict[str, Any], EvidenceManifest]:
    replay = recorder.replay(bearer, journal_id)
    events = recorder.events(bearer, journal_id)
    runs = replay.get("runs", [])
    trajectories = {r["id"]: recorder.trajectory(bearer, r["id"]) for r in runs if r.get("trajectoryAvailable")}
    plans = {r["id"]: recorder.plans(bearer, r["id"]) for r in runs if r.get("planCount")}
    return replay, build_manifest(journal_id, replay, events, trajectories, plans)


def detect_journal(svc: CaseService, recorder: RecorderClient, bearer: str, journal_id: str, actor: str,
                   investigate: bool = True, force: bool = False, background: bool = True) -> JournalDetection:
    """Rules first: a case is opened only when a detector fires (or a person forces a manual one)."""
    replay, manifest = fetch_manifest(recorder, bearer, journal_id)
    occurrences = run_detectors(manifest)
    out = JournalDetection(journal_id, replay.get("requestCode"), manifest,
                           [{"code": o.code, "title": o.title, "detail": o.detail} for o in occurrences])
    if not occurrences and not force:
        return out
    title = None if occurrences else f"Manual investigation of {replay.get('requestCode') or journal_id[:8]}"
    case = svc.open_from_manifest(manifest, actor, title=title, journal_id=journal_id)
    if investigate and case.status in (CaseStatus.DETECTED, CaseStatus.REOPENED):
        case = svc.investigate(case.id, actor, background=background)
    out.case = case
    return out
