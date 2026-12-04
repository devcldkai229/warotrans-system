"""SQLAlchemy tables in schema `ai` (owned by role warotrans_ai; no access to WaroTrans schemas)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import JSON, DateTime, Float, ForeignKey, Index, Integer, String, Text, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

SCHEMA = "ai"
JsonType = JSON().with_variant(JSONB(), "postgresql")


class Base(DeclarativeBase):
    pass


class CaseRow(Base):
    __tablename__ = "cases"
    __table_args__ = (Index("ix_cases_status", "status"), Index("ix_cases_fingerprint", "fingerprint"),
                      {"schema": SCHEMA})
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    fingerprint: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(32))
    severity: Mapped[str] = mapped_column(String(32))
    group: Mapped[str] = mapped_column("fault_group", String(40))
    title: Mapped[str] = mapped_column(Text)
    body: Mapped[dict[str, Any]] = mapped_column(JsonType)            # domain Case (pydantic) as JSON
    version: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ManifestRow(Base):
    __tablename__ = "evidence_manifests"
    __table_args__ = {"schema": SCHEMA}
    id: Mapped[str] = mapped_column(String(80), primary_key=True)
    case_id: Mapped[str] = mapped_column(ForeignKey(f"{SCHEMA}.cases.id", ondelete="CASCADE"))
    sha256: Mapped[str] = mapped_column(String(64))
    body: Mapped[dict[str, Any]] = mapped_column(JsonType)
    # A case is re-examined with a newer manifest (more events, better mapping): "latest" must mean the newest one.
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=lambda: datetime.now(UTC),
                                                 server_default=text("now()"))


class RunRow(Base):
    __tablename__ = "analysis_runs"
    __table_args__ = (Index("ix_runs_case", "case_id"), {"schema": SCHEMA})
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    case_id: Mapped[str] = mapped_column(ForeignKey(f"{SCHEMA}.cases.id", ondelete="CASCADE"))
    status: Mapped[str] = mapped_column(String(32))
    cost_usd: Mapped[float] = mapped_column(Float, default=0.0)
    body: Mapped[dict[str, Any]] = mapped_column(JsonType)            # InvestigationResult
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ChatRow(Base):
    __tablename__ = "chat_messages"
    __table_args__ = (Index("ix_chat_case", "case_id"), {"schema": SCHEMA})
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    case_id: Mapped[str] = mapped_column(ForeignKey(f"{SCHEMA}.cases.id", ondelete="CASCADE"))
    role: Mapped[str] = mapped_column(String(16))
    body: Mapped[dict[str, Any]] = mapped_column(JsonType)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ApprovalRow(Base):
    __tablename__ = "approvals"
    __table_args__ = {"schema": SCHEMA}
    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    case_id: Mapped[str] = mapped_column(ForeignKey(f"{SCHEMA}.cases.id", ondelete="CASCADE"))
    body: Mapped[dict[str, Any]] = mapped_column(JsonType)


class SpendRow(Base):
    """One model call's cost (the total budget is the sum; kept in the database so a restart does not reset it)."""

    __tablename__ = "model_spend"
    __table_args__ = {"schema": SCHEMA}
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    model: Mapped[str] = mapped_column(String(80))
    input_tokens: Mapped[int] = mapped_column(Integer)
    output_tokens: Mapped[int] = mapped_column(Integer)
    usd: Mapped[float] = mapped_column(Float)
    purpose: Mapped[str] = mapped_column(String(80))
