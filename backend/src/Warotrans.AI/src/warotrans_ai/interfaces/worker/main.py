"""Detector worker: watch the Recorder's journals, run the rules, open cases, start budget-capped investigations.

By default it does none of that: people start an investigation from the trip's page. It then only frees the cases a dead
process left INVESTIGATING. AI_AUTO_DETECT=true turns the rules on, AI_AUTO_INVESTIGATE=true the paid analysis as well.

    python -m warotrans_ai.interfaces.worker.main [--interval 30] [--once] [--no-investigate]
Runs as the read-only service account (AI_SVC_USER / AI_SVC_PASSWORD, Technician scoped to its robots). A journal is
looked at again only when it has new events; a case is never opened twice (fingerprint), only re-counted.
"""

from __future__ import annotations

import argparse
import logging
import time
from datetime import UTC, datetime, timedelta

from warotrans_ai.application.budget_guard import make_ledger
from warotrans_ai.application.case_service import CaseService
from warotrans_ai.application.open_from_journal import detect_journal
from warotrans_ai.config.settings import get_settings
from warotrans_ai.infrastructure.clients.host_client import HostClient
from warotrans_ai.infrastructure.clients.recorder_client import RecorderClient
from warotrans_ai.infrastructure.db.repository import Repository
from warotrans_ai.infrastructure.llm.openai_gateway import OpenAIGateway

log = logging.getLogger("warotrans_ai.worker")
ACTOR = "ai-detector"
MAX_INVESTIGATIONS_PER_HOUR = 12
# A case is investigated once its journal has settled: the request ended, or nothing new arrived for this long. An
# investigation started mid-fault sees half the evidence (lab 2026-11-25).
SETTLE_SECONDS = 90.0
_TERMINAL = {"COMPLETED", "FAILED", "CANCELLED", "CANCELED", "PARTIALLY_COMPLETED", "CLOSED"}
# Periodic robot samples (clock anchors, "still closed" gate repeats) keep arriving while a robot holds an open run:
# they are not news, and must not keep a journal from settling (lab 2026-11-24: a PAUSED trip never got investigated).
_PERIODIC = {"clock.anchor"}


def significant(events: list[dict[str, object]]) -> int:
    n = 0
    for e in events:
        if e.get("eventType") in _PERIODIC:
            continue
        p = e.get("payload")
        if e.get("eventType") == "gate" and isinstance(p, dict) and p.get("changed") is False:
            continue
        n += 1
    return n


class Worker:
    def __init__(self, investigate: bool, lookback_hours: float) -> None:
        s = get_settings()
        if not s.svc_password:
            raise SystemExit("AI_SVC_PASSWORD is not set (see .env.example)")
        self.settings = s
        self.host = HostClient(s.host_url)
        self.recorder = RecorderClient(s.recorder_url)
        repo = Repository(s.db_url)
        repo.migrate()
        ledger = make_ledger(s.spend_store, s.spend_ledger, s.total_usd_budget, repo.engine)
        from warotrans_ai.application.fleet_context import fleet_factory  # noqa: PLC0415
        from warotrans_ai.knowledge.service import KnowledgeBase  # noqa: PLC0415

        self.svc = CaseService(repo, OpenAIGateway(s, ledger), s, self.host, KnowledgeBase.from_settings(s, ledger),
                               fleet_factory(s, self.recorder, self.host))
        self.investigate = investigate
        self.lookback = timedelta(hours=lookback_hours)
        self._token: tuple[str, float] | None = None
        self._seen: dict[str, int] = {}               # journal id -> event count already examined
        self._changed_at: dict[str, float] = {}       # journal id -> monotonic time of its last new event
        self._pending: dict[str, str] = {}            # journal id -> case opened, waiting for the journal to settle
        self._runs: list[float] = []

    def token(self) -> str:
        if self._token is None or self._token[1] < time.monotonic():
            pw = self.settings.svc_password.get_secret_value() if self.settings.svc_password else ""
            self._token = (self.host.login(self.settings.svc_user, pw), time.monotonic() + 600)
        return self._token[0]

    def _may_investigate(self) -> bool:
        now = time.monotonic()
        self._runs = [t for t in self._runs if now - t < 3600]
        return self.investigate and len(self._runs) < MAX_INVESTIGATIONS_PER_HOUR

    def pass_once(self) -> list[dict[str, object]]:
        for case in self.svc.recover_interrupted(timedelta(minutes=10)):
            log.warning("case %s was left INVESTIGATING by a process that ended; it can be investigated again", case.id)
            if case.journal_id:
                self._pending[case.journal_id] = case.id
        if not self.settings.auto_detect:
            return []
        token = self.token()
        since = datetime.now(UTC) - self.lookback
        report = []
        for j in self.recorder.journals(token, page_size=50):
            started = j.get("firstStartedAtUtc") or j.get("lastEndedAtUtc")
            if not started or datetime.fromisoformat(str(started).replace("Z", "+00:00")) < since:
                continue
            count = significant(self.recorder.events(token, j["id"]))
            now = time.monotonic()
            settled = str(j.get("transportStatusSnapshot") or "").upper() in _TERMINAL
            if self._seen.get(j["id"]) == count:
                case_id = self._pending.get(j["id"])
                quiet = now - self._changed_at.get(j["id"], now) >= SETTLE_SECONDS
                if case_id and (settled or quiet) and self._may_investigate():
                    report.append(self._investigate(j, case_id, count))
                continue
            self._seen[j["id"]] = count
            self._changed_at[j["id"]] = now
            # Rules on every change (cases open as soon as a detector fires); the model only once it settles.
            found = detect_journal(self.svc, self.recorder, token, j["id"], ACTOR, investigate=False,
                                   patrol=self.settings.patrol)
            if found.case is not None and found.case.status.value in ("DETECTED", "REOPENED", "ANALYSIS_INCOMPLETE"):
                self._pending[j["id"]] = found.case.id
                if settled and self._may_investigate():
                    report.append(self._investigate(j, found.case.id, count))
                    continue
            row = {"journal": j.get("requestCode"), "events": count, "detectors": [d["code"] for d in found.detectors],
                   "patrol": found.patrol[:5],
                   "case": found.case.id if found.case else None, "investigating": False}
            log.info("journal %s", row)
            report.append(row)
        return report

    def _investigate(self, journal: dict[str, object], case_id: str, count: int) -> dict[str, object]:
        self._pending.pop(str(journal["id"]), None)
        self._runs.append(time.monotonic())
        case = self.svc.investigate(case_id, ACTOR, background=False)   # waits: an exit must not kill a run
        row = {"journal": journal.get("requestCode"), "events": count, "case": case.id,
               "status": case.status.value, "investigating": True}
        log.info("investigated %s", row)
        return row


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--interval", type=float, default=30)
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--no-investigate", action="store_true")
    ap.add_argument("--lookback-hours", type=float, default=6)
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    s = get_settings()
    w = Worker(s.auto_investigate and not args.no_investigate, args.lookback_hours)
    log.info("automatic detection %s, automatic investigation %s", "on" if s.auto_detect else "off",
             "on" if s.auto_detect and w.investigate else "off")
    while True:
        try:
            for row in w.pass_once():
                print(row, flush=True)
        except Exception as exc:  # noqa: BLE001 - one failed pass must not stop the watcher
            log.warning("pass failed: %s: %s", type(exc).__name__, str(exc)[:200])
        if args.once:
            return
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
