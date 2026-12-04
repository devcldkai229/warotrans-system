"""Structured tickets: a Technician procedure or an Engineering defect draft, each with a measurable verification."""

from __future__ import annotations

from pydantic import BaseModel, Field

from warotrans_ai.domain.taxonomy import Owner, Severity


class ChecklistStep(BaseModel):
    order: int
    instruction: str
    safety_precondition: str | None = None
    expected_observation: str


class VerificationPlan(BaseModel):
    method: str
    pass_criteria: list[str] = Field(min_length=1)
    monitoring_window: str


class TechnicianTicket(BaseModel):
    title: str
    severity: Severity
    robot: str | None
    checklist: list[ChecklistStep] = Field(min_length=1)
    escalate_if: str
    verification: VerificationPlan


class EngineeringDefect(BaseModel):
    title: str
    severity: Severity
    suspected_module: str
    expected_behaviour: str
    observed_behaviour: str
    reproduction: list[str] = Field(min_length=1)
    regression_test: str
    evidence_ids: list[str] = Field(min_length=1)
    verification: VerificationPlan


class ResolutionPlan(BaseModel):
    owner: Owner
    summary: str
    technician: TechnicianTicket | None = None
    engineering: EngineeringDefect | None = None
