"""Ports the application layer depends on. Infrastructure provides the implementations."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Protocol, TypeVar

from pydantic import BaseModel

from warotrans_ai.application.budget_guard import RunBudget

T = TypeVar("T", bound=BaseModel)


class ModelGateway(Protocol):
    def structured(self, *, system: str, user: str, schema: type[T], purpose: str, budget: RunBudget,
                   model: str | None = None, effort: str | None = None) -> T: ...


class AgentGateway(ModelGateway, Protocol):
    """A gateway the tool-using investigator can drive (multi-message structured output and tool turns)."""

    def structured_chat(self, *, messages: list[dict[str, Any]], schema: type[T], purpose: str, budget: RunBudget,
                        model: str | None = None, effort: str | None = None) -> T: ...

    def tool_turn(self, *, messages: list[dict[str, Any]], tools: list[dict[str, Any]], purpose: str,
                  budget: RunBudget, model: str | None = None, effort: str | None = None) -> dict[str, Any]: ...


class FleetContext(Protocol):
    """Read-only evidence outside the case's own journal: other trips in the same minutes, the robot's earlier trips.
    Every call returns plain rows; failures raise and the tool reports "not available"."""

    def window(self, start: datetime, end: datetime, robots: list[str]) -> list[dict[str, Any]]: ...

    def robot_history(self, robot: str, before: datetime, hours: float) -> list[dict[str, Any]]: ...

    def system_info(self) -> dict[str, Any] | None: ...

    def host_logs(self, start: datetime, end: datetime, contains: str | None) -> list[dict[str, Any]] | None: ...
