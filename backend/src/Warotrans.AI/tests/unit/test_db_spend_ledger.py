"""The database spend ledger (AI_SPEND_STORE=db): the total budget survives a restart and blocks further calls."""

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.pool import StaticPool

from warotrans_ai.application.budget_guard import SpendLedger, make_ledger
from warotrans_ai.domain.errors import BudgetExceeded
from warotrans_ai.infrastructure.db.models import SpendRow
from warotrans_ai.infrastructure.db.spend_ledger import DbSpendLedger


@pytest.fixture()
def engine():
    # One in-memory SQLite connection with schema `ai` as an attached database.
    eng = create_engine("sqlite://", poolclass=StaticPool)
    event.listen(eng, "connect", lambda conn, _: conn.execute("ATTACH DATABASE ':memory:' AS ai"))
    SpendRow.__table__.create(eng)
    return eng


def test_spend_is_summed_and_kept_across_ledgers(engine):
    first = DbSpendLedger(engine, total_budget_usd=0.05)
    first.record("gpt-4.1-mini", 1000, 200, 0.02, "diagnose")
    first.record("gpt-4.1-mini", 1000, 200, 0.02, "plan")
    again = DbSpendLedger(engine, total_budget_usd=0.05)  # a restarted process reads the same total
    assert again.total() == pytest.approx(0.04)
    again.ensure_available()
    again.record("gpt-4.1-mini", 500, 100, 0.01, "visualize")
    with pytest.raises(BudgetExceeded):
        again.ensure_available()


def test_the_store_setting_picks_the_ledger(engine, tmp_path):
    assert isinstance(make_ledger("db", tmp_path / "s.jsonl", 5, engine), DbSpendLedger)
    assert isinstance(make_ledger("file", tmp_path / "s.jsonl", 5, engine), SpendLedger)
    with pytest.raises(ValueError):
        make_ledger("db", tmp_path / "s.jsonl", 5, None)
