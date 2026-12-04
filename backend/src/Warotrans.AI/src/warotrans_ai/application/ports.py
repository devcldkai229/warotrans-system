"""Ports the application layer depends on. Infrastructure provides the implementations."""

from __future__ import annotations

from typing import Protocol, TypeVar

from pydantic import BaseModel

from warotrans_ai.application.budget_guard import RunBudget

T = TypeVar("T", bound=BaseModel)


class ModelGateway(Protocol):
    def structured(self, *, system: str, user: str, schema: type[T], purpose: str, budget: RunBudget,
                   model: str | None = None) -> T: ...
