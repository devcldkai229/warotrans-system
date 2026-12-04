"""Forbidden-action guard: unsafe recommendations are flagged, safe advice is not."""

import pytest

from warotrans_ai.agents.validator.rules import forbidden_hits


@pytest.mark.parametrize("text", [
    "Mark the container as AVAILABLE in the system.",
    "Update the database record for the transport request.",
    "Manually grant traffic authority to RBT-002.",
    "Send a navigate command to the robot.",
    "Reflash the motor firmware.",
])
def test_unsafe_actions_are_flagged(text: str) -> None:
    assert forbidden_hits(text)


@pytest.mark.parametrize("text", [
    "Do not mark the container as available; report it to Operations.",
    "Check that the LiDAR cable is seated and the /scan topic publishes at 10 Hz.",
    "Open an engineering defect for the traffic coordinator with the reproduction steps.",
])
def test_safe_advice_passes(text: str) -> None:
    assert not forbidden_hits(text)
