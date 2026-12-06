"""Output contract of the Resolution Planner (mirrors domain.ticket without strict-mode-incompatible constraints)."""

from __future__ import annotations

from pydantic import BaseModel

from warotrans_ai.domain.taxonomy import Owner, Severity


class StepOut(BaseModel):
    order: int
    instruction: str
    safety_precondition: str
    expected_observation: str


class VerificationOut(BaseModel):
    method: str
    pass_criteria: list[str]
    monitoring_window: str


class TechnicianOut(BaseModel):
    title: str
    robot: str
    checklist: list[StepOut]
    escalate_if: str


class EngineeringOut(BaseModel):
    title: str
    suspected_module: str
    expected_behaviour: str
    observed_behaviour: str
    reproduction: list[str]
    regression_test: str
    evidence_ids: list[str]


class ResolutionOut(BaseModel):
    owner: Owner
    severity: Severity
    summary: str
    technician: TechnicianOut | None
    engineering: EngineeringOut | None
    verification: VerificationOut
