"""Recorder journal → EvidenceManifest. Deterministic: the same journal always gives the same manifest (no model).

Event ids are the Recorder's ("rec:<id>"), so every claim the AI makes can be opened in the Technical Replay.
Repeats of the same state (a WAITING step saved every second) are folded into one item with ``repeats`` and
``until``: the repetition itself is evidence (lab 2026-11-24: 487 WAITING saves in one goal-wait livelock).
"""

from __future__ import annotations

import math
import re
from datetime import UTC, datetime
from typing import Any

from warotrans_ai.domain.evidence import ClockQuality, EvidenceItem, EvidenceKind, EvidenceManifest, Series, SeriesPoint
from warotrans_ai.evidence.enrich import enrich

_TERMINAL_RUN = {"COMPLETED", "CANCELLED", "FAILED"}
# Fault Injection Lab events say which fault was injected: kept for grading and the replay, never given to the AI.
LAB_EVENT_PREFIX = "lab."
# Gate reasons that mean "no grant (yet)": waiting, not a robot holding a grant it cannot use.
GATE_WAITING_REASONS = frozenset({"NO_GRANT", "EXPIRED", "AUTHORITY_SILENT", "COMMAND_FINISHED", "NEW_COMMAND", "OK", ""})
# Traffic wait reasons the gate repeats ("Capacity:blocker=…", a revoked grant): waiting, no grant held (lab 2026-11-25).
GATE_WAITING_PREFIXES = frozenset({"Capacity", "REVOKED", "Queue", "GoalQueue", "Handover", "Deadlock", "Yield"})
# Sensors every WaroTrans robot declares (RBT-001/RBT-002 both carry a 2D lidar and a camera).
DECLARED_SENSORS = ["camera", "lidar"]
_FP_RE = re.compile(r"robot=(\S+)\s+host=(\S+)")


def _ts(value: str | None) -> datetime:
    if not value:
        return datetime.now(UTC)
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _inner(e: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    env = e.get("payload") if isinstance(e.get("payload"), dict) else {}
    inner = env.get("payload") if isinstance(env.get("payload"), dict) else {}
    return env, inner


def _load(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    return {"cpu_percent": raw.get("cpuPercent"), "load1": raw.get("load1"), "temp_c": raw.get("tempC")}


def _unlab(reason: str) -> str:
    """A lab fault must look like the real one: the robot's gate names a lab breakdown LAB_DRIVE_FAULT, the AI sees
    DRIVE_FAULT (the lab's own events never reach the AI either, see LAB_EVENT_PREFIX)."""
    return reason[4:] if reason.startswith("LAB_") else reason


def _short(guid: str | None) -> str:
    return (guid or "")[:8]


def map_event(e: dict[str, Any]) -> EvidenceItem | None:
    """One Recorder event → one evidence item in the detectors' vocabulary (entity/status, event=…)."""
    env, p = _inner(e)
    etype: str = e.get("eventType", "")
    if etype.startswith(LAB_EVENT_PREFIX):
        return None
    status = env.get("sourceStatusCode") or p.get("status")
    robot = env.get("robotCode") or p.get("robotCode")
    job_no = env.get("jobNo") or p.get("jobNo")
    tr_id = env.get("transportRequestId") or p.get("transportRequestId") or p.get("requestId")
    base: dict[str, Any] = {"event_type": etype, "severity": e.get("severity"), "category": e.get("category"),
                            "tr_id": env.get("requestCode") or tr_id, "run_id": e.get("runId")}
    if e.get("x") is not None:
        base.update(x=e.get("x"), y=e.get("y"))
    kind, subject, attrs, untrusted = EvidenceKind.DOMAIN_EVENT, job_no, dict(base), None

    if etype == "job.status-changed":
        attrs.update(event="status", entity="JOB", id=job_no, status=status, failure=p.get("failureCode"))
    elif etype == "job.step-status-changed":
        attrs.update(event="status", entity="STEP", id=p.get("jobStepId") or env.get("jobStepId"), status=status,
                     step_type=p.get("stepType"), step_key=p.get("stepKey"), step=p.get("stepName"),
                     target=p.get("targetEndpointCode"), purpose=p.get("purpose"),
                     position=p.get("stepPosition"), count=p.get("stepCount"))
    elif etype == "job.container-status-changed":
        attrs.update(event="status", entity="CONTAINER", id=p.get("containerId"), status=status)
    elif etype in ("transport-request.progressed", "transport-request.closed"):
        kind = EvidenceKind.HUMAN_ACTION if etype.endswith("closed") else EvidenceKind.DOMAIN_EVENT
        attrs.update(event="status", entity="TR", id=env.get("requestCode"), status=status,
                     delivered=p.get("completedDetails"), failed=p.get("failedDetails"), total=p.get("totalDetails"))
        subject = env.get("requestCode")
    elif etype == "job.robot-assignment-changed":
        attrs.update(event="assignment", entity="ASSIGNMENT", phase=status, start_reason=p.get("startReason"),
                     end_reason=p.get("endReason"))
    elif etype == "robot.command-lifecycle":
        kind = EvidenceKind.COMMAND
        attrs.update(event="command", command_id=p.get("commandId"), type=p.get("type"), status=status,
                     outcome=p.get("outcome"), error=p.get("errorCode"),
                     step_id=p.get("jobStepId") or env.get("jobStepId"))
    elif etype == "robot.connectivity-changed":
        kind = EvidenceKind.ROBOT_STATE
        attrs.update(event="offline" if status == "OFFLINE" else "online")
    elif etype == "robot.error-reported":
        kind = EvidenceKind.ROBOT_STATE
        attrs.update(event="error", code=status)
    elif etype == "robot.battery-low":
        kind = EvidenceKind.ROBOT_STATE
        attrs.update(event="battery-low", percent=p.get("batteryPercent"))
    elif etype == "robot.gateway-restarted":
        kind = EvidenceKind.ROBOT_STATE
        attrs.update(event="gateway-restarted")
    elif etype == "traffic.wait-changed":
        kind = EvidenceKind.TRAFFIC
        attrs.update(event="snapshot", waiting_reason=status or p.get("waitingReason"),
                     previous_reason=p.get("previousReason"), blocking_owner=p.get("blockingOwnerCode"),
                     blocking_owner_id=p.get("blockingOwnerRobotId"),
                     phase=p.get("phase"), localization_ok=p.get("localizationOk"))
    elif etype == "host.started":
        kind = EvidenceKind.CONFIG
        attrs.update(event="host-started", job_status=status, host_started_at=p.get("hostStartedAt"))
    elif etype == "staff.scan-rejected":
        kind = EvidenceKind.HUMAN_ACTION
        attrs.update(event="scan", expected=p.get("expectedBarcode") or p.get("expectedContainerId"),
                     scanned=p.get("scannedBarcode"), step_id=p.get("jobStepId"))
    elif etype == "traffic.decision" and p.get("code") == "semantic-reject-fingerprint":
        # The robot proposed its plan on another map bundle than the one the Host reserves against.
        kind = EvidenceKind.CONFIG
        m = _FP_RE.search(str(p.get("detail") or ""))
        attrs.update(event="map-fingerprint", robot_fp=m.group(1) if m else None, host_fp=m.group(2) if m else None,
                     code=p.get("code"))
    elif etype == "traffic.decision":
        kind = EvidenceKind.TRAFFIC
        detail = str(p.get("detail") or "")
        attrs.update(event=p.get("kind") or status, code=p.get("code"), detail=detail, phase=p.get("phase"),
                     decision_seq=p.get("seq"))
        if p.get("kind") == "deadlock-retreat":
            m = re.search(r"waited-for=([^:]+)", detail)
            attrs.update(loser=robot, winner=m.group(1) if m else None)
        if p.get("kind") == "quarantined":
            attrs.update(reason=detail)
    elif etype in ("sensor.stale", "sensor.recovered") and str(e.get("sourceSystem", "")).startswith("robot:"):
        kind = EvidenceKind.ROBOT_STATE
        rp = e.get("payload") if isinstance(e.get("payload"), dict) else {}
        attrs.update(event="sensor-stale" if etype == "sensor.stale" else "sensor-recovered",
                     sensor=rp.get("sensor"), silent_s=rp.get("silentS"))
        robot = robot or str(e.get("sourceSystem"))[6:]
    elif etype == "gate" and str(e.get("sourceSystem", "")).startswith("robot:"):
        # The robot's own cmd_vel gate: closed with a reason other than "no grant" means it holds a grant and still
        # does not move (lab 2026-11-24: OUTSIDE_RESERVATION for 10 min while the Host saw it Authorized).
        kind = EvidenceKind.ROBOT_STATE
        rp = e.get("payload") if isinstance(e.get("payload"), dict) else {}
        reason = _unlab(str(rp.get("reason") or ""))
        attrs.update(event="gate", open=bool(rp.get("open")), reason=reason,
                     has_grant=reason not in GATE_WAITING_REASONS
                     and not reason.split(":")[0].split(" ")[0] in GATE_WAITING_PREFIXES)
        robot = robot or str(e.get("sourceSystem"))[6:]
    elif etype == "clock.anchor" and str(e.get("sourceSystem", "")).startswith("robot:"):
        kind = EvidenceKind.ROBOT_STATE
        rp = e.get("payload") if isinstance(e.get("payload"), dict) else {}
        attrs.update(event="clock-anchor", offset_ms=rp.get("offsetMs"), error_bound_ms=rp.get("errorBoundMs"),
                     synchronized=rp.get("synchronized"), **_load(rp.get("load")))
        robot = robot or str(e.get("sourceSystem"))[6:]
    elif etype in ("system.overload", "system.load-normal") and str(e.get("sourceSystem", "")).startswith("robot:"):
        # The Pi's own load: an overload makes several nodes late at once, which looks like a fault of each of them.
        kind = EvidenceKind.ROBOT_STATE
        rp = e.get("payload") if isinstance(e.get("payload"), dict) else {}
        top = rp.get("top") if isinstance(rp.get("top"), list) else []
        attrs.update(event=etype, **_load(rp), lasted_s=rp.get("lastedS"), peak_percent=rp.get("peakPercent"),
                     busiest=", ".join(f"{t.get('process')} {t.get('cpuPercentOfOneCore')}% of a core"
                                       for t in top if isinstance(t, dict)) or None)
        robot = robot or str(e.get("sourceSystem"))[6:]
    elif etype == "nav2.cancel.requested" and str(e.get("sourceSystem", "")).startswith("robot:"):
        kind = EvidenceKind.ROBOT_STATE
        rp = e.get("payload") if isinstance(e.get("payload"), dict) else {}
        attrs.update(event=etype, command_id=rp.get("commandId"), reason=rp.get("reason"), detail=rp.get("detail"))
        robot = robot or str(e.get("sourceSystem"))[6:]
    elif etype.startswith("nav2.goal.") and str(e.get("sourceSystem", "")).startswith("robot:"):
        # The goal Nav2 really got, next to the step's endpoint: a goal far from the endpoint is a wrong goal, not a
        # flaky planner (lab 2026-11-24 NAV-01).
        kind = EvidenceKind.ROBOT_STATE
        rp = e.get("payload") if isinstance(e.get("payload"), dict) else {}
        goal = rp.get("goal") if isinstance(rp.get("goal"), dict) else {}
        end = rp.get("endpoint") if isinstance(rp.get("endpoint"), dict) else {}
        attrs.update(event=etype, command_id=rp.get("commandId"), goal_x=goal.get("x"), goal_y=goal.get("y"),
                     endpoint_x=end.get("x"), endpoint_y=end.get("y"), goal_off_endpoint_m=rp.get("goalOffEndpointM"))
        robot = robot or str(e.get("sourceSystem"))[6:]
    elif etype in ("robot.log", "robot.blackbox") and str(e.get("sourceSystem", "")).startswith("robot:"):
        # Robot logs (WARN+ stream, and the black box of the 2 minutes before a fault): raw text is untrusted data.
        kind = EvidenceKind.LOG
        rp = e.get("payload") if isinstance(e.get("payload"), dict) else {}
        attrs.update(event=etype, logger=rp.get("logger"), level=rp.get("level"), trigger=rp.get("trigger"),
                     repeats=rp.get("previousRepeats"), suppressed=rp.get("suppressedBefore"))
        lines = rp.get("lines") if isinstance(rp.get("lines"), list) else None
        untrusted = "\n".join(str(x) for x in lines[-60:]) if lines else (rp.get("text") or e.get("message"))
        robot = robot or str(e.get("sourceSystem"))[6:]
    elif str(e.get("sourceSystem", "")).startswith("robot:"):
        kind = EvidenceKind.ROBOT_STATE if e.get("category") != "SYSTEM" else EvidenceKind.LOG
        attrs.update(event=etype)
        untrusted = e.get("message")
        robot = robot or str(e.get("sourceSystem"))[6:]
    else:
        attrs.update(event=etype)

    summary = str(e.get("message") or etype)
    if etype == "gate":
        summary = summary.replace("LAB_", "")   # "gate closed: LAB_DRIVE_FAULT" -> "...: DRIVE_FAULT"
    if untrusted:
        summary = f"{robot} reported {etype} ({e.get('severity')})"
    return EvidenceItem(id=f"rec:{e['id']}", kind=kind, at=_ts(e.get("occurredAtUtc")), source=str(e.get("sourceSystem")),
                        summary=summary, robot=robot, subject=subject,
                        attributes={k: v for k, v in attrs.items() if v is not None}, untrusted_text=untrusted)


def fold_repeats(items: list[EvidenceItem]) -> list[EvidenceItem]:
    """Consecutive saves of the same entity in the same status → the first item, with repeats/until."""
    out: list[EvidenceItem] = []
    current: dict[tuple[Any, ...], EvidenceItem] = {}       # (entity, id) -> item holding its present status
    for it in sorted(items, key=lambda i: i.at):
        a = it.attributes
        entity = (a.get("entity"), a.get("id"))
        prev = current.get(entity) if a.get("entity") in ("STEP", "JOB", "CONTAINER", "TR") and a.get("id") else None
        if prev is not None and prev.attributes.get("status") == a.get("status"):
            prev.attributes["repeats"] = int(prev.attributes.get("repeats", 1)) + 1
            prev.attributes["until"] = it.at.isoformat()
            continue
        out.append(it)
        if prev is not None or (a.get("entity") and a.get("id")):
            current[entity] = it
    for it in out:
        # An event may carry its own "repeats" (prod 2026-12-09: KeyError 'until' on Investigate), so neither key is
        # guaranteed here.
        try:
            repeats = int(it.attributes.get("repeats", 1) or 1)
        except (TypeError, ValueError):
            continue
        if repeats > 1:
            until = it.attributes.get("until")
            it.summary += (f" (saved {repeats}x until {until[11:19]})" if isinstance(until, str) and len(until) >= 19
                           else f" (saved {repeats}x)")
    return out


def collapse_oscillations(items: list[EvidenceItem], threshold: int = 12, head: int = 4,
                          tail: int = 3) -> list[EvidenceItem]:
    """A step flipping WAITING/READY/EXECUTING hundreds of times → its first and last changes plus ONE counted summary
    in between, so the model sees the pattern without 1000 lines (lab 2026-11-24: 998 items, 196k tokens)."""
    by_step: dict[str, list[EvidenceItem]] = {}
    for it in items:
        if it.attributes.get("entity") == "STEP" and it.attributes.get("id"):
            by_step.setdefault(str(it.attributes["id"]), []).append(it)
    drop: set[str] = set()
    extra: list[EvidenceItem] = []
    for step, seq in by_step.items():
        if len(seq) <= threshold:
            continue
        middle = seq[head:len(seq) - tail]
        counts: dict[str, int] = {}
        for it in middle:
            st = str(it.attributes.get("status"))
            counts[st] = counts.get(st, 0) + int(it.attributes.get("repeats", 1))
        first, last = middle[0], middle[-1]
        a = first.attributes
        label = f"Step {a.get('position') or '?'}/{a.get('count') or '?'} {a.get('step') or a.get('step_key')} of {first.subject}"
        extra.append(EvidenceItem(
            id=f"fold:{step[:8]}:{first.id[4:12]}", kind=first.kind, at=first.at, source=first.source,
            summary=f"{label} changed status {sum(counts.values())} more times between {first.at:%H:%M:%S} and "
                    f"{last.at:%H:%M:%S} (" + ", ".join(f"{k}x{v}" for k, v in sorted(counts.items())) + ")",
            robot=first.robot, subject=first.subject,
            attributes={**{k: v for k, v in a.items() if k not in ("status", "repeats", "until")},
                        "status": "OSCILLATING", "counts": counts, "waiting_count": counts.get("WAITING", 0),
                        "until": last.at.isoformat(), "folded_first": first.id, "folded_last": last.id}))
        drop.update(i.id for i in middle)
    return sorted([i for i in items if i.id not in drop] + extra, key=lambda i: i.at)


def trajectory_series(robot: str, traj: dict[str, Any], run_item_id: str) -> list[Series]:
    """x, y, speed (finite difference) and pose validity; invalid points are gaps, never interpolated."""
    pts = [p for p in traj.get("points", []) if len(p) >= 5]
    if not pts:
        return []
    xs, ys, sp, valid = [], [], [], []
    prev = None
    for ms, x, y, _yaw, ok in pts:
        t = datetime.fromtimestamp(ms / 1000, UTC)
        valid.append(SeriesPoint(t=t, v=1.0 if ok else 0.0))
        if not ok:
            prev = None
            continue
        xs.append(SeriesPoint(t=t, v=float(x)))
        ys.append(SeriesPoint(t=t, v=float(y)))
        if prev is not None and ms > prev[0]:
            sp.append(SeriesPoint(t=t, v=round(math.hypot(x - prev[1], y - prev[2]) / ((ms - prev[0]) / 1000), 3)))
        prev = (ms, x, y)
    ev = [run_item_id]
    return [Series(id=f"{robot}.speed", label=f"{robot} speed", unit="m/s", robot=robot, points=sp, evidence_ids=ev),
            Series(id=f"{robot}.x", label=f"{robot} x", unit="m", robot=robot, points=xs, evidence_ids=ev),
            Series(id=f"{robot}.y", label=f"{robot} y", unit="m", robot=robot, points=ys, evidence_ids=ev),
            Series(id=f"{robot}.pose_valid", label=f"{robot} pose valid", unit="0/1", robot=robot, points=valid,
                   evidence_ids=ev)]


def waiting_series(items: list[EvidenceItem]) -> list[Series]:
    """Per robot: 1 while traffic or a goal wait holds it, 0 otherwise (step series from the events)."""
    out: list[Series] = []
    robots = sorted({i.robot for i in items if i.robot})
    for robot in robots:
        pts, ids = [], []
        for i in items:
            a = i.attributes
            if i.robot == robot and i.kind == EvidenceKind.TRAFFIC and a.get("event") == "snapshot":
                pts.append(SeriesPoint(t=i.at, v=0.0 if a.get("waiting_reason") in (None, "None") else 1.0))
                ids.append(i.id)
        if pts:
            out.append(Series(id=f"{robot}.traffic_waiting", label=f"{robot} held by traffic", unit="0/1", robot=robot,
                              points=pts, evidence_ids=ids))
    return out


def build_manifest(journal_id: str, replay: dict[str, Any], events: list[dict[str, Any]],
                   trajectories: dict[str, dict[str, Any]], plans: dict[str, list[dict[str, Any]]]) -> EvidenceManifest:
    items = [it for it in (map_event(e) for e in events) if it is not None]
    # Every event filed under a run belongs to that run's robot: step, job and cargo events carry no robot code of
    # their own, and a journal with two robots must still say whose step stalled.
    run_robot = {str(r.get("id")): r.get("robotCode") for r in replay.get("runs", []) if r.get("robotCode")}
    for it in items:
        if not it.robot and it.attributes.get("run_id") and str(it.attributes["run_id"]) in run_robot:
            it.robot = run_robot[str(it.attributes["run_id"])]
    items = collapse_oscillations(fold_repeats(enrich(items)))
    series: list[Series] = []
    missing: list[str] = []
    worst_sync = 0.0
    for run in replay.get("runs", []):
        robot, run_id = run.get("robotCode"), run.get("id")
        run_item = EvidenceItem(
            id=f"run:{run_id}", kind=EvidenceKind.TRAJECTORY, at=_ts(run.get("startedAtUtc")), source="recorder",
            summary=f"{robot} trip {run.get('sourceJobNo')} {run.get('sourceRunStatus')} on {run.get('mapVersion')} "
                    f"({run.get('startedAtUtc', '')[11:19]}–{(run.get('endedAtUtc') or '')[11:19] or 'open'})",
            robot=robot, subject=run.get("sourceJobNo"),
            attributes={"event": "run", "status": run.get("sourceRunStatus"), "map": run.get("mapVersion"),
                        "trajectory": run.get("trajectoryAvailable"), "plans": run.get("planCount"),
                        "time_sync_error_ms": run.get("timeSyncErrorBoundMs")})
        items.append(run_item)
        traj = trajectories.get(run_id) or {}
        if traj.get("points"):
            series += trajectory_series(str(robot), traj, run_item.id)
        else:
            missing.append(f"{robot} trip {run.get('sourceJobNo')}: no trajectory from the robot (pose path unknown)")
        for pl in plans.get(run_id, []):
            items.append(EvidenceItem(
                id=f"plan:{run_id}:{pl.get('planVersion')}", kind=EvidenceKind.CONFIG, at=_ts(pl.get("generatedAtUtc")),
                source=f"robot:{robot}", summary=f"{robot} Nav2 plan v{pl.get('planVersion')} ({pl.get('reason')}), "
                                                 f"{len(pl.get('pathPoints') or [])} points",
                robot=robot, attributes={"event": "plan", "reason": pl.get("reason"), "version": pl.get("planVersion")}))
        if not plans.get(run_id):
            missing.append(f"{robot} trip {run.get('sourceJobNo')}: no Nav2 plan recorded")
        # The trip's camera footage (the Technical Replay plays it): which stretch of time each recording covers, so a
        # finding can point at the video of that robot at that moment.
        recordings = run.get("recordings") or []
        for rec in recordings:
            assets = rec.get("assets") or []
            ready = sum(1 for a in assets if str(a.get("status", "")).upper() in ("READY", "AVAILABLE", "PROCESSED"))
            start, end = rec.get("startedAtUtc"), rec.get("endedAtUtc")
            items.append(EvidenceItem(
                id=f"video:{rec.get('id')}", kind=EvidenceKind.TRAJECTORY, at=_ts(start), source=f"robot:{robot}",
                summary=f"{robot} camera '{rec.get('cameraId')}' video {str(start or '')[11:19]}–{str(end or '')[11:19] or 'open'}"
                        f" ({len(assets)} segments, {ready} playable{', with gaps' if rec.get('hasGaps') else ''})",
                robot=robot, subject=run.get("sourceJobNo"),
                attributes={"event": "recording", "run_id": run_id, "camera": rec.get("cameraId"), "until": end,
                            "segments": len(assets), "playable": ready, "has_gaps": bool(rec.get("hasGaps"))}))
        if not recordings:
            missing.append(f"{robot} trip {run.get('sourceJobNo')}: no camera recording")
        sync = run.get("timeSyncErrorBoundMs")
        if sync is not None:
            worst_sync = max(worst_sync, float(sync))
    series += waiting_series(items)
    clock = ClockQuality.GOOD if worst_sync <= 250 else (ClockQuality.PARTIAL if worst_sync < 1e8 else ClockQuality.UNKNOWN)
    if not any(i.kind == EvidenceKind.TRAFFIC for i in items):
        missing.append("no traffic decisions or waits recorded for this journal")
    frm, to = _ts(replay.get("fromUtc")), _ts(replay.get("toUtc"))
    robots = sorted({str(r.get("robotCode")) for r in replay.get("runs", []) if r.get("robotCode")})
    return EvidenceManifest(id=f"man-{journal_id[:8]}-{len(items)}", window_from=frm, window_to=to, robots=robots,
                            capabilities={r: list(DECLARED_SENSORS) for r in robots},
                            items=sorted(items, key=lambda i: i.at), series=series, missing=missing,
                            clock_quality=clock)
