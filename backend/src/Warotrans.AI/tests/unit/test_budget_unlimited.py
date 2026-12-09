import pytest

from warotrans_ai.application.budget_guard import RunBudget
from warotrans_ai.domain.errors import BudgetExceeded


def test_zero_caps_never_stop_a_run():
    b = RunBudget(max_usd=0, max_tokens=0)
    b.charge("m", 5_000_000, 5_000_000, 50.0, "x")
    b.check()


def test_positive_caps_still_stop():
    b = RunBudget(max_usd=0, max_tokens=60_000)
    b.charge("m", 67_000, 746, 0.01, "x")
    with pytest.raises(BudgetExceeded):
        b.check()
