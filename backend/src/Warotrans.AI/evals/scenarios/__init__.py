"""Scenario catalog: synthetic incidents with ground truth, grouped by fault group."""

from __future__ import annotations

from evals.scenarios import catalog_business, catalog_guards, catalog_platform, catalog_traffic
from evals.scenarios.builder import Scenario


def all_scenarios() -> list[Scenario]:
    out: list[Scenario] = []
    for module in (catalog_traffic, catalog_business, catalog_platform, catalog_guards):
        out.extend(factory() for factory in module.SCENARIOS)
    return out


def by_id(scenario_id: str) -> Scenario:
    return next(s for s in all_scenarios() if s.id == scenario_id)
