"""Real Recorder journals from the 2026-11-24 lab (MAP-ONE-V017) → manifest → detectors, offline."""

import json
from pathlib import Path

import pytest

from warotrans_ai.detection.registry import run_detectors
from warotrans_ai.domain.evidence import EvidenceKind
from warotrans_ai.evidence.journal_mapper import build_manifest

FIX = Path(__file__).parent / "fixtures"


def manifest(name: str):  # type: ignore[no-untyped-def]
    d = json.loads((FIX / f"{name}.json").read_text(encoding="utf-8"))
    return build_manifest(d["replay"]["journalId"], d["replay"], d["events"], {}, {})


@pytest.mark.parametrize("name,expected", [
    ("v1_rbt001_completed", set()),
    ("v2_rbt001_capacity_hold", {"TRAFFIC_WAIT_TOO_LONG"}),
    ("v2_rbt002_goal_wait_livelock", {"GOAL_WAIT_LIVELOCK"}),
])
def test_real_journals_fire_exactly_the_expected_detectors(name: str, expected: set[str]) -> None:
    assert {o.code for o in run_detectors(manifest(name))} == expected


def test_ids_point_back_to_the_recorder_and_robot_text_is_untrusted() -> None:
    m = manifest("v2_rbt001_capacity_hold")
    assert all(i.id.startswith(("rec:", "run:", "plan:")) for i in m.items)
    assert any(i.kind == EvidenceKind.TRAFFIC and i.attributes.get("blocking_owner") == "RBT-002" for i in m.items)
    assert any("no trajectory" in x for x in m.missing)


def test_repeated_saves_are_folded_and_counted() -> None:
    m = manifest("v2_rbt002_goal_wait_livelock")
    assert len(m.items) < 1000
    assert max(int(i.attributes.get("repeats", 1)) for i in m.items) >= 1
