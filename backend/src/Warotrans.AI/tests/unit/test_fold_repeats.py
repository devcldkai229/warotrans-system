"""Prod 2026-12-09: Investigate AI on a journal failed with KeyError 'until' (an event carried its own "repeats")."""
from datetime import datetime, timezone

from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind
from warotrans_ai.evidence.journal_mapper import fold_repeats

T = datetime(2026, 12, 9, 10, 0, 0, tzinfo=timezone.utc)
KIND = list(EvidenceKind)[0]


def _item(i: int, **attrs) -> EvidenceItem:
    return EvidenceItem(id=f"rec:{i}", kind=KIND, at=T.replace(second=i), source="RECORDER", summary=f"e{i}", attributes=attrs)


def test_an_event_with_its_own_repeats_and_no_until_does_not_fail():
    out = fold_repeats([_item(1, event="gate", repeats=3)])
    assert out[0].summary == "e1 (saved 3x)"


def test_consecutive_saves_of_the_same_status_still_fold_with_until():
    out = fold_repeats([_item(1, entity="STEP", id="s1", status="WAITING"), _item(2, entity="STEP", id="s1", status="WAITING")])
    assert len(out) == 1 and out[0].summary == "e1 (saved 2x until 10:00:02)"


def test_a_non_numeric_repeats_is_ignored():
    assert fold_repeats([_item(1, repeats="many")])[0].summary == "e1"
