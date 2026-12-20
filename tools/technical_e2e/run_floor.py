"""Technical E2E on the floor (one robot, MAP-ONE-V032, evidence recorded and processed locally): one SHORT relocation
per case (1 box between SHELF-A-1 and SHELF-A-2, so little video), one Fault Injection Lab fault, staff confirms the
handovers the way the phone does, then the AI investigates (by itself, or by hand when no detector opens a case) and an
IssueReport (ticket) is made from its diagnosis. No Jira.

    python run_floor.py CTRL IOT-03 NAV-01 ...        (names from CASES; WARO_E2E_ROBOT, default RBT-002)
    python run_floor.py --list

Writes artifacts/technical_e2e/<date>/floor-<name>.json: the request, the injection (ground truth, never shown to the
AI), the job's end, the journal (runs, recordings, video segments), the AI case with its diagnosis, and the ticket.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
os.environ["WARO_REAL_MAP"] = "MAP-ONE-V032"
sys.path.insert(0, str(Path(os.environ.get("WARO_TRAFFIC_E2E", r"E:\programming\my_project\warotrans\tools\traffic_e2e"))))
import real_lab_1204 as lab  # noqa: E402  (staff_confirm: claim -> begin -> confirm with every box scanned)
import real_two_robot_run as rr  # noqa: E402

from api import Api, ApiError  # noqa: E402
import run_case as rc  # noqa: E402

ROBOT = os.environ.get("WARO_E2E_ROBOT", "RBT-002")
OUT = HERE.parents[1] / "artifacts" / "technical_e2e" / datetime.now().strftime("%Y%m%d")
SHELVES = ("SHELF-A-1262611", "SHELF-A-2262611")   # the V032 shelves A-1 / A-2 (0.5 m apart)
DONE = {"COMPLETED", "FAILED", "CANCELLED"}
STUCK = {"PAUSED", "RECOVERY_REQUIRED"}

# fault, trigger (move:N = the N-th MOVE runs; human:N = the N-th staff step waits), ttl, params, what it shows
CASES: dict[str, dict[str, Any]] = {
    "CTRL": {"fault": None, "about": "no fault: camera, journal and replay check; the AI must open no case"},
    "IOT-01": {"fault": "IOT-01", "trigger": "move:2", "about": "robot loses MQTT 75 s while carrying"},
    "IOT-02": {"fault": "IOT-02", "trigger": "move:2", "about": "lidar silent 25 s while carrying"},
    "IOT-03": {"fault": "IOT-03", "trigger": "move:1", "about": "robot clock jumps +45 s"},
    "NAV-01": {"fault": "NAV-01", "trigger": "move:1", "about": "Nav2 goals ABORTED 4 times (before pickup)"},
    "NAV-02": {"fault": "NAV-02", "trigger": "move:1", "ttl": 150, "about": "MOVE accepted but never driven (150 s)"},
    "MAP-01": {"fault": "MAP-01", "trigger": "move:2", "about": "plans proposed with a wrong map fingerprint 90 s"},
    "OPS-04": {"fault": "OPS-04", "trigger": "move:1", "about": "SUCCEEDED reported for a command after it was cancelled"},
    "TRA-01": {"fault": "TRA-01", "trigger": "move:2", "params": {"x": "1.60", "y": "-0.62", "r": "0.22"},
               "about": "phantom reservation on the way to the drop-off (200 s)"},
    # The leg A-1 <-> A-2 lasts ~10 s: a fault there is over before it bites. These hit the 2.5 m leg from parking.
    "MAP-01-L1": {"fault": "MAP-01", "trigger": "move:1", "about": "wrong map fingerprint 90 s on the way from parking"},
    "TRA-01-L1": {"fault": "TRA-01", "trigger": "move:1", "params": {"x": "2.40", "y": "-0.30", "r": "0.25"},
                  "about": "phantom reservation on the way from parking to the shelf (200 s)"},
    "OPS-02": {"fault": "OPS-02", "trigger": "human:1", "about": "staff scans another box's label at the pickup"},
    "OPS-03": {"fault": "OPS-03", "trigger": "human:1", "hold": 200, "about": "nobody confirms the pickup for 200 s"},
    "PR-01": {"fault": "PR-01", "trigger": "move:1", "ttl": 900, "manual_ai": True,
              "about": "robot breaks down before pickup (no detector: the technician asks the AI by hand)"},
}


def log(msg: str) -> None:
    print(f"[{datetime.now():%H:%M:%S}] {msg}", flush=True)


def stock(loc: str) -> list[str]:
    return [r[0] for r in rr.sql(
        "select c.id from warehouse.containers c join warehouse.storage_locations sl on sl.id=c.current_storage_location_id "
        f"where c.status='STORED' and sl.code='{loc}' and not exists(select 1 from transportation.transport_request_details d "
        "where d.container_id=c.id and d.status in ('PENDING','QUEUED','IN_PROGRESS','CANCEL_PENDING_RECOVERY','INSPECTION_HOLD')) "
        "order by c.created_at")]


def onboard(job: str) -> int:
    return len(rr.sql(f"select 1 from execution.job_containers where job_id='{job}' and status='ONBOARD'"))


def ready(w: rr.World) -> None:
    deadline = time.time() + 300
    while True:
        r = w.robot(ROBOT)
        home = lab.lab._home_dist(w, r)
        ok = (r.get("isOnline") and r.get("localizationStatus") == "LOCALIZED" and not r.get("errorCode")
              and not r.get("motionHeld") and r.get("status") in ("AVAILABLE", "IDLE") and home <= 0.5)
        if ok:
            return
        if time.time() > deadline:
            raise SystemExit(f"{ROBOT} not ready: online={r.get('isOnline')} {r.get('localizationStatus')} {r.get('status')} "
                             f"err={r.get('errorCode')} held={r.get('motionHeld')} {home:.2f} m from parking")
        time.sleep(3)


def wrong_scan(w: rr.World, job: str) -> str:
    """The pickup handover confirmed with another box's label: the system must refuse it."""
    s = lab.staff_api(w)
    for st in s.call("GET", "/api/workflow-execution/handover-stops").get("items", []):
        if st["jobId"] != job or not st.get("robotReadyAt"):
            continue
        url = f"/api/workflow-execution/jobs/{job}/handover-stops/{st['id']}"
        ver = st["version"]
        for action in ("claim", "begin"):
            allowed = {a["action"]: a["allowed"] for a in st.get("availableActions", [])}
            if allowed.get(action.upper()):
                st = s.call("POST", f"{url}/{action}", {"moveId": st["moveId"], "version": ver})
                ver = st["version"]
        mine = {c["containerId"] for c in st["containers"]}
        other = rr.sql("select id, barcode from warehouse.containers where barcode is not null and id not in ("
                       + ",".join(f"'{c}'" for c in mine) + ") order by created_at desc limit 1")[0]
        try:
            s.call("POST", f"{url}/confirm", {"moveId": st["moveId"], "version": ver,
                                              "scans": [{"containerId": c, "barcode": other[1]} for c in mine]})
            return "WRONG SCAN ACCEPTED (unexpected)"
        except Exception as exc:  # noqa: BLE001 - expected: the label does not match
            return f"wrong scan refused: {str(exc)[:160]}"
    return ""


def inject(api: Api, spec: dict[str, Any], tr: str) -> dict[str, Any]:
    body: dict[str, Any] = {"scenarioId": spec["fault"], "robotCode": ROBOT, "transportRequestId": tr,
                            "parameters": spec.get("params", {})}
    if spec.get("ttl"):
        body["ttlSeconds"] = spec["ttl"]
    res = api.host("POST", "/api/lab/injections", body)
    log(f"  LAB {spec['fault']} injected ({res['executor']}, ends {res['expiresAt']})")
    return res


def stop(api: Api, injected: dict[str, Any] | None) -> None:
    if injected and injected.get("id"):
        try:
            api.host("POST", f"/api/lab/injections/{injected['id']}/stop", {})
            log(f"  LAB {injected.get('scenarioId', '')} stopped")
        except ApiError as exc:
            log(f"  lab stop: {str(exc)[:120]}")


def ai_case(api: Api, journal_id: str, manual: bool, timeout: float) -> dict[str, Any]:
    """Wait for the worker's own case; with manual (or none opened in time), ask the AI by hand as a technician would."""
    t0 = time.time()
    asked = False
    seen = None
    while time.time() - t0 < timeout:
        cases = [c for c in api.ai("GET", "/cases")["items"] if c.get("journal_id") == journal_id]
        if cases:
            c = max(cases, key=lambda c: c["created_at"])
            if c["id"] != seen:
                log(f"  AI case {c['id'][:8]} {c['status']} {c['detector_codes']}")
                seen = c["id"]
            if c["status"] not in ("DETECTED", "REOPENED", "INVESTIGATING"):
                return {"caseId": c["id"], "status": c["status"], "detectors": c["detector_codes"],
                        "openedBy": "manual" if asked else "worker", "view": api.ai("GET", f"/cases/{c['id']}")}
        elif not asked and (manual or time.time() - t0 > 240):
            log("  no AI case from the detectors: technician asks the AI to investigate this journal")
            api.ai("POST", f"/cases/from-journal/{journal_id}", {"investigate": True, "force": True})
            asked = True
        time.sleep(10)
    return {"error": f"no finished AI case within {timeout:.0f} s", "caseId": seen}


def ticket(api: Api, case_id: str) -> dict[str, Any]:
    view = api.ai("GET", f"/cases/{case_id}")
    if "CREATE_TICKET" not in view.get("availableActions", []):
        return {"skipped": f"not offered: {view.get('availableActions')}"}
    p = api.ai("POST", f"/cases/{case_id}/actions/propose", {})
    appr = api.ai("POST", f"/cases/{case_id}/actions/approve",
                  {"action": p["action"], "payload": p["payload"], "case_version": p["caseVersion"]})
    issue = api.ai("POST", f"/cases/{case_id}/actions/{appr['approvalId']}/execute", {"payload": p["payload"]})
    return {"issue": issue, "title": p["payload"].get("title"), "description": p["payload"].get("description")}


def brief(view: dict[str, Any]) -> dict[str, Any]:
    r = view.get("result") or {}
    d = r.get("diagnosis") or {}
    res = r.get("resolution") or {}
    return {"title": (view.get("case") or {}).get("title"), "owner": d.get("owner"), "severity": d.get("severity"),
            "summary": d.get("reasoning_summary"),
            "hypotheses": [(h.get("title"), h.get("subsystem"), (h.get("supports") or [])[:5]) for h in (d.get("hypotheses") or [])[:3]],
            "resolution": res.get("summary"),
            "checklist": [s.get("instruction") for s in ((res.get("technician") or {}).get("checklist") or [])[:6]],
            "engineering": res.get("engineering"),
            "costUsd": round(sum(x.get("cost_usd") or 0 for x in view.get("runs", [])), 4),
            "missingEvidence": (view.get("evidence") or {}).get("missing")}


def run(name: str, ai_timeout: float, wait_ai: bool = True) -> dict[str, Any]:
    spec = CASES[name]
    api, w = Api(), rr.World()
    ready(w)
    src = max(SHELVES, key=lambda s: len(stock(s)))
    dst = next(s for s in SHELVES if s != src)
    box = stock(src)[0]
    tag = f"FLOOR-{name}"
    tr, jobs = rr.create_tr(w, "INTERNAL_RELOCATION", [{"container": box, "src": w.loc_ep[src], "srcLoc": src,
                                                       "dst": w.loc_ep[dst], "dstLoc": dst}], f"technical e2e floor {tag}")
    job = jobs[0]
    rr.dispatch(w, job, ROBOT)
    code = w.api.call("GET", f"/api/transportation/transport-requests/{tr}").get("requestCode")
    log(f"{name}: {spec['about']} | TR {code} job {job[:8]} {src} -> {dst}")
    rec: dict[str, Any] = {"case": name, "spec": spec, "robot": ROBOT, "transportRequestId": tr, "requestCode": code,
                           "jobId": job, "startedAt": datetime.now(UTC).isoformat(), "events": []}
    injected: dict[str, Any] | None = None
    hold_until = 0.0
    wrong_pending = spec["fault"] == "OPS-02"
    stuck_since: float | None = None
    t0 = time.time()
    last = ""
    j: dict[str, Any] = {}
    staff_log: list = []
    while time.time() - t0 < 1200:
        j = w.api.call("GET", f"/api/workflow-execution/jobs/{job}")
        line = f"{j['status']} {j['completedSteps']}/{j['totalSteps']} {j.get('blockingReason') or ''}"
        if line != last:
            log(f"  {line}")
            rec["events"].append({"t": round(time.time() - t0, 1), "job": line})
            last = line
        if spec["fault"] and injected is None and rc.triggered(spec["trigger"], j):
            injected = inject(api, spec, tr)
            rec["injection"] = injected
            rec["events"].append({"t": round(time.time() - t0, 1), "inject": spec["fault"]})
            hold_until = time.time() + spec.get("hold", 0)
        if j["status"] in DONE:
            break
        if j["status"] in STUCK:
            stuck_since = stuck_since or time.time()
            fault_over = injected is None or datetime.fromisoformat(injected["expiresAt"].replace("Z", "+00:00")) < datetime.now(UTC)
            # A box on board: the system's own resume (navigation retries, robot back online) gets 4 min; never cancelled.
            patience = 240 if onboard(job) else 60
            if (spec["fault"] == "PR-01" and time.time() - stuck_since > 20) or (fault_over and time.time() - stuck_since > patience):
                break
        else:
            stuck_since = None
        if time.time() >= hold_until:
            if wrong_pending and injected is not None:
                msg = wrong_scan(w, job)
                if msg:
                    log(f"  {msg}")
                    rec["events"].append({"t": round(time.time() - t0, 1), "staff": msg})
                    wrong_pending = False
            lab.staff_confirm(w, [job], staff_log)
        time.sleep(1.0)
    stop(api, injected)
    rec["staff"] = staff_log
    rec["job"] = {k: j.get(k) for k in ("jobNo", "status", "failureCode", "failureMessage", "blockingReason",
                                        "completedSteps", "totalSteps")}
    rec["endedAt"] = datetime.now(UTC).isoformat()
    log(f"{name}: job {rec['job']}")
    if j.get("status") not in DONE and onboard(job):
        rec["cleanup"] = "left for a person: a box is on board (payload recovery / resume by hand)"
        log(f"  >>> {j.get('jobNo')} left {j.get('status')} with a box on board: a person decides (not cancelled)")
    elif j.get("status") not in DONE:
        # A test trip the fault left stopped before the pickup: cancelled so the robot goes home (no box on board).
        try:
            w.api.call("POST", f"/api/workflow-execution/jobs/{job}/cancel",
                       {"reason": f"technical E2E floor {name}: test trip left {j.get('status')} by the injected fault"})
            rec["cleanup"] = f"cancelled from {j.get('status')}"
            log(f"  test trip cancelled from {j.get('status')}")
        except Exception as exc:  # noqa: BLE001 - e.g. a box on board: a person decides
            rec["cleanup"] = f"NOT cancelled: {str(exc)[:200]}"
            log(f"  could not cancel: {str(exc)[:200]}")
    rec["journal"] = rc.journal(api, tr)
    jid = rec["journal"].get("id")
    if jid and spec["fault"] and not wait_ai:
        rec["ai"] = {"pending": True}
    elif jid and spec["fault"]:
        ai = ai_case(api, jid, bool(spec.get("manual_ai")), ai_timeout)
        rec["ai"] = {k: v for k, v in ai.items() if k != "view"}
        if ai.get("view"):
            rec["ai"]["brief"] = brief(ai["view"])
            rec["ai"]["view"] = ai["view"]
            if ai["status"] == "DIAGNOSED":
                rec["ticket"] = ticket(api, ai["caseId"])
                log(f"  ticket: {(rec['ticket'].get('issue') or {}).get('issueReportId') or rec['ticket']}")
    elif jid:
        time.sleep(150)   # the worker settles a journal 90 s and polls every 20 s: a clean trip must open nothing
        rec["ai"] = {"casesForJournal": [c["id"] for c in api.ai("GET", "/cases")["items"] if c.get("journal_id") == jid]}
    rec["journal"] = rc.journal(api, tr)
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / f"floor-{name}.json"
    path.write_text(json.dumps(rec, indent=1, default=str, ensure_ascii=False), encoding="utf-8")
    b = (rec.get("ai") or {}).get("brief") or {}
    log(f"{name}: journal {rec['journal'].get('status')} runs {rec['journal'].get('runs')} | AI {(rec.get('ai') or {}).get('detectors')} "
        f"owner {b.get('owner')} | {b.get('title')} | written {path}")
    return rec


def collect(ai_timeout: float) -> None:
    """The AI part of the cases run with --no-wait-ai: wait for (or ask for) each journal's case, then the ticket."""
    api = Api()
    for path in sorted(OUT.glob("floor-*.json")):
        rec = json.loads(path.read_text(encoding="utf-8"))
        if not (rec.get("ai") or {}).get("pending"):
            continue
        jid = rec["journal"].get("id")
        log(f"{rec['case']}: AI for journal {jid[:8]}")
        ai = ai_case(api, jid, bool(rec["spec"].get("manual_ai")), ai_timeout)
        rec["ai"] = {k: v for k, v in ai.items() if k != "view"}
        if ai.get("view"):
            rec["ai"]["brief"] = brief(ai["view"])
            rec["ai"]["view"] = ai["view"]
            if ai["status"] == "DIAGNOSED":
                rec["ticket"] = ticket(api, ai["caseId"])
        b = rec["ai"].get("brief") or {}
        log(f"{rec['case']}: AI {rec['ai'].get('status')} {rec['ai'].get('detectors')} owner {b.get('owner')} | {b.get('title')} "
            f"| ticket {((rec.get('ticket') or {}).get('issue') or {}).get('issueReportId')}")
        path.write_text(json.dumps(rec, indent=1, default=str, ensure_ascii=False), encoding="utf-8")


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser()
    ap.add_argument("cases", nargs="*")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--ai-timeout", type=float, default=720)
    ap.add_argument("--no-wait-ai", action="store_true", help="run the trips back to back; --collect does the AI part")
    ap.add_argument("--collect", action="store_true")
    a = ap.parse_args()
    if a.collect:
        collect(a.ai_timeout)
        return
    if a.list or not a.cases:
        for k, v in CASES.items():
            print(f"{k:7} {v['about']}")
        return
    for n in a.cases:
        run(n, a.ai_timeout, not a.no_wait_ai)


if __name__ == "__main__":
    main()
