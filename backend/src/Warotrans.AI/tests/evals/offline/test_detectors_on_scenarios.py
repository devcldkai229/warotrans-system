"""L0 offline eval: every synthetic scenario fires exactly its expected detectors; negatives open no case."""

import pytest

from evals.scenarios import all_scenarios
from warotrans_ai.detection.registry import run_detectors
from warotrans_ai.evidence.retrieval import ManifestRetriever

SCENARIOS = all_scenarios()


@pytest.mark.parametrize("scenario", SCENARIOS, ids=[s.id for s in SCENARIOS])
def test_expected_detectors_fire(scenario) -> None:  # type: ignore[no-untyped-def]
    fired = sorted({o.code for o in run_detectors(scenario.manifest)})
    assert fired == sorted(set(scenario.expected.detectors))


def test_catalog_covers_all_groups_and_negatives() -> None:
    cats = {s.category for s in SCENARIOS}
    assert {"A", "B", "C", "D", "E", "NEGATIVE"} <= cats


def test_cause_evidence_ids_exist_in_manifest() -> None:
    for s in SCENARIOS:
        known = {e.id for e in s.manifest.items}
        assert set(s.expected.cause_evidence) <= known, s.id


def test_retrieval_returns_only_case_evidence() -> None:
    s = SCENARIOS[0]
    known = {e.id for e in s.manifest.items}
    hits = ManifestRetriever(s.manifest).search(s.expected.question or s.title, k=5)
    assert hits and all(h.id in known for h in hits)
