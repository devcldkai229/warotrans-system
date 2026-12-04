"""Repository over schema `ai`: cases with optimistic versions, manifests, runs, chat, approvals."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import text as sql_text
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from warotrans_ai.domain.approval import Approval
from warotrans_ai.domain.case import Case
from warotrans_ai.domain.errors import NotFound, StaleVersion
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.infrastructure.db.models import (
    ApprovalRow,
    Base,
    CaseRow,
    ChatRow,
    ManifestRow,
    RunRow,
)


class Repository:
    def __init__(self, db_url: str) -> None:
        self.engine = create_engine(db_url, pool_pre_ping=True, pool_size=5, max_overflow=5)
        self._session = sessionmaker(self.engine, expire_on_commit=False)

    def migrate(self) -> None:
        # Schema `ai` is created once by the database owner (runbook); the AI role only owns objects inside it.
        Base.metadata.create_all(self.engine)
        # Additive column changes of existing tables (create_all only creates missing tables).
        with self.engine.begin() as conn:
            conn.execute(sql_text("ALTER TABLE ai.evidence_manifests "
                                  "ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()"))

    def session(self) -> Session:
        return self._session()

    # cases -----------------------------------------------------------------------------
    def save_case(self, case: Case, expected_version: int | None = None) -> None:
        with self.session() as s, s.begin():
            row = s.get(CaseRow, case.id, with_for_update=True)
            if row is None:
                s.add(CaseRow(id=case.id, fingerprint=case.fingerprint, status=case.status.value,
                              severity=case.severity.value, group=case.group.value, title=case.title,
                              body=case.model_dump(mode="json"), version=case.version, updated_at=case.updated_at))
                return
            if expected_version is not None and row.version != expected_version:
                raise StaleVersion(f"case {case.id} is at version {row.version}, not {expected_version}")
            row.status, row.severity, row.title = case.status.value, case.severity.value, case.title
            row.body, row.version, row.updated_at = case.model_dump(mode="json"), case.version, case.updated_at

    def get_case(self, case_id: str) -> Case:
        with self.session() as s:
            row = s.get(CaseRow, case_id)
            if row is None:
                raise NotFound(f"case {case_id}")
            return Case.model_validate(row.body)

    def find_open_case(self, fingerprint: str) -> Case | None:
        with self.session() as s:
            row = s.scalars(select(CaseRow).where(CaseRow.fingerprint == fingerprint,
                                                  CaseRow.status.notin_(["CLOSED", "DISMISSED"]))).first()
            return Case.model_validate(row.body) if row else None

    def list_cases(self, status: str | None = None, limit: int = 100) -> list[Case]:
        with self.session() as s:
            q = select(CaseRow).order_by(CaseRow.updated_at.desc()).limit(limit)
            if status:
                q = q.where(CaseRow.status == status)
            return [Case.model_validate(r.body) for r in s.scalars(q)]

    # manifests / runs ------------------------------------------------------------------------
    def save_manifest(self, case_id: str, manifest: EvidenceManifest) -> None:
        with self.session() as s, s.begin():
            s.merge(ManifestRow(id=manifest.id, case_id=case_id, sha256=manifest.sha256(),
                                body=manifest.model_dump(mode="json"), created_at=datetime.now(UTC)))

    def latest_manifest(self, case_id: str) -> EvidenceManifest:
        with self.session() as s:
            row = s.scalars(select(ManifestRow).where(ManifestRow.case_id == case_id)
                            .order_by(ManifestRow.created_at.desc())).first()
            if row is None:
                raise NotFound(f"manifest of case {case_id}")
            return EvidenceManifest.model_validate(row.body)

    def save_run(self, case_id: str, run_id: str, status: str, cost: float, body: dict[str, Any]) -> None:
        with self.session() as s, s.begin():
            s.merge(RunRow(id=run_id, case_id=case_id, status=status, cost_usd=cost, body=body,
                           created_at=datetime.now(UTC)))

    def latest_run(self, case_id: str) -> dict[str, Any] | None:
        with self.session() as s:
            row = s.scalars(select(RunRow).where(RunRow.case_id == case_id).order_by(RunRow.created_at.desc())).first()
            return row.body if row else None

    def runs(self, case_id: str) -> list[dict[str, Any]]:
        with self.session() as s:
            return [{"id": r.id, "status": r.status, "cost_usd": r.cost_usd, "created_at": r.created_at.isoformat()}
                    for r in s.scalars(select(RunRow).where(RunRow.case_id == case_id).order_by(RunRow.created_at))]

    # chat -----------------------------------------------------------------------------------
    def add_chat(self, case_id: str, role: str, body: dict[str, Any]) -> None:
        with self.session() as s, s.begin():
            s.add(ChatRow(id=uuid.uuid4().hex[:20], case_id=case_id, role=role, body=body, created_at=datetime.now(UTC)))

    def chat(self, case_id: str) -> list[dict[str, Any]]:
        with self.session() as s:
            rows = s.scalars(select(ChatRow).where(ChatRow.case_id == case_id).order_by(ChatRow.created_at))
            return [{"role": r.role, "at": r.created_at.isoformat(), **r.body} for r in rows]

    # approvals --------------------------------------------------------------------------------
    def save_approval(self, approval: Approval) -> None:
        with self.session() as s, s.begin():
            s.merge(ApprovalRow(id=approval.id, case_id=approval.case_id, body=approval.model_dump(mode="json")))

    def get_approval(self, approval_id: str) -> Approval:
        with self.session() as s:
            row = s.get(ApprovalRow, approval_id)
            if row is None:
                raise NotFound(f"approval {approval_id}")
            return Approval.model_validate(row.body)
