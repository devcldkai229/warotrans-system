"""Nothing is examined, opened or paid for until a person asks (2026-12-19), and local times carry no UTC label."""

from datetime import UTC, datetime
from types import SimpleNamespace

from warotrans_ai.application.local_clock import LocalClock
from warotrans_ai.config.settings import Settings
from warotrans_ai.interfaces.worker.main import Worker


def test_the_worker_looks_at_no_trip_by_default() -> None:
    fields = Settings.model_fields
    assert fields["auto_detect"].default is False and fields["auto_investigate"].default is False

    worker = object.__new__(Worker)                 # no database, no login
    recovered: list[object] = []
    worker.settings = SimpleNamespace(auto_detect=False)  # type: ignore[assignment]
    worker.svc = SimpleNamespace(recover_interrupted=lambda age: recovered.append(age) or [])  # type: ignore[assignment]
    # No recorder and no host on the worker: touching either would raise.
    assert worker.pass_once() == []
    assert len(recovered) == 1


def test_a_time_moved_to_local_loses_its_utc_label() -> None:
    clock = LocalClock(datetime(2026, 12, 19, 7, 18, tzinfo=UTC), datetime(2026, 12, 19, 7, 25, tzinfo=UTC), 7)
    assert clock.text("từ 07:19:44..07:20:02 UTC.") == "từ 14:19:44..14:20:02."
    assert clock.text("07:19 (UTC) và 03:00 UTC") == "14:19 và 03:00 UTC"
    assert clock.text("2026-12-19T07:19:44Z") == "2026-12-19T07:19:44Z"
