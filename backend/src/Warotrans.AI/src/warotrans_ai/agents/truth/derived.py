"""Facts the code derives by joining evidence (no model): things no single item says, but two or more items do.

Lab 2026-12-05 (NAV-02, "MOVE frozen"): the robot acknowledged a NAVIGATE command, then for two minutes sent no Nav2
goal and no plan, did not move, and its gate kept reporting COMMAND_FINISHED while the Host still waited for the
result. No item was abnormal on its own (the gate message is routine), so neither the detectors nor the Truth Map
showed it and the model blamed Nav2. Each fact here becomes a Truth Map node (F1, F2…) that must be accounted for.

Also: how often a kind of signal happens inside the incident vs while the robot worked normally, so a signal that is
just as common in healthy periods (e.g. a REPLAN revoke) is not taken as the cause.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any

from warotrans_ai.domain.evidence import EvidenceItem, EvidenceManifest

MOTION_COMMANDS = ("NAVIGATE", "MOVE", "DOCK", "UNDOCK", "RETURN")
SILENT_MIN = timedelta(seconds=20)      # an accepted motion command with no sign of execution for this long
STILL_METERS = 0.10                     # "did not move": farthest distance from the start point
STALE_GRANT_S = 20.0                    # a grant refused for a few seconds is normal while commands change
FINISHED_GRACE = timedelta(seconds=3)   # a gate COMMAND_FINISHED this long after the ack is not the previous command's


@dataclass
class DerivedFact:
    first: datetime
    last: datetime
    robot: str | None
    signature: str
    label: str
    severity: str
    evidence_ids: list[str] = field(default_factory=list)
    count: int = 1


def _event(i: EvidenceItem) -> str:
    return str(i.attributes.get("event") or "")


def _displacement(manifest: EvidenceManifest, robot: str | None, a: datetime, b: datetime) -> float | None:
    """Farthest distance (m) from the first pose in [a, b], from the robot's x/y series; None without samples."""
    if robot is None:
        return None
    xs = manifest.series_by_id(f"{robot}.x")
    ys = manifest.series_by_id(f"{robot}.y")
    if xs is None or ys is None:
        return None
    px = [p for p in xs.points if a <= p.t <= b]
    py = [p for p in ys.points if a <= p.t <= b]
    n = min(len(px), len(py))
    if n < 2:
        return None
    x0, y0 = px[0].v, py[0].v
    return max(math.hypot(px[k].v - x0, py[k].v - y0) for k in range(n))


def commands_not_started(manifest: EvidenceManifest) -> list[DerivedFact]:
    """Motion commands the robot acknowledged but never started: no Nav2 goal or plan event and no movement while the
    Host waited ≥ SILENT_MIN for the result. Notes when the robot's own gate said COMMAND_FINISHED meanwhile (the robot
    and the Host disagree on whether the command is running)."""
    items = sorted(manifest.items, key=lambda i: i.at)
    by_cmd: dict[str, list[EvidenceItem]] = {}
    for i in items:
        if _event(i) == "command" and i.attributes.get("command_id"):
            by_cmd.setdefault(str(i.attributes["command_id"]), []).append(i)
    facts: list[DerivedFact] = []
    for cid, rows in by_cmd.items():
        ctype = str(rows[0].attributes.get("type") or "")
        if not ctype.upper().startswith(MOTION_COMMANDS):
            continue
        ack = next((r for r in rows if r.attributes.get("status") == "ACK_ACCEPTED"), None)
        if ack is None:
            continue
        result = next((r for r in rows if r.attributes.get("status") == "RESULT" and r.at >= ack.at), None)
        end = result.at if result is not None else manifest.window_to
        if end - ack.at < SILENT_MIN:
            continue
        robot = ack.robot
        inside = [i for i in items if ack.at < i.at < end and (i.robot in (robot, None))]
        nav = [i for i in items if _event(i).startswith("nav2.goal.")
               and (str(i.attributes.get("command_id") or "") == cid
                    or (not i.attributes.get("command_id") and ack.at < i.at <= end))]
        plans = [i for i in inside if _event(i) == "plan"]
        if nav or plans:
            continue
        moved = _displacement(manifest, robot, ack.at, end)
        if moved is not None and moved >= STILL_METERS:
            continue
        finished = [i for i in inside if _event(i) == "gate" and not i.attributes.get("open")
                    and str(i.attributes.get("reason") or "").startswith("COMMAND_FINISHED")
                    and i.at - ack.at > FINISHED_GRACE]
        if moved is None and not finished:
            continue                     # no way to tell that it did not run
        secs = (end - ack.at).total_seconds()
        label = (f"{ctype} {cid[:8]} accepted {ack.at:%H:%M:%S} but never started: no Nav2 goal or plan for "
                 f"{secs:.0f} s (so traffic was never asked for a grant)"
                 + (f", moved {moved:.2f} m" if moved is not None else ""))
        if finished:
            label += f"; robot gate said COMMAND_FINISHED x{len(finished)} while the Host still waited"
        if result is not None:
            ra = result.attributes
            label += f"; result {ra.get('outcome') or ''} {ra.get('error') or ''}".rstrip()
        ids = [ack.id] + ([result.id] if result is not None else []) + [i.id for i in finished[:3]]
        facts.append(DerivedFact(first=ack.at, last=end, robot=robot, signature="derived:command-not-started",
                                 label=label, severity="ERROR", evidence_ids=ids))
    return facts


# ------------------------------------------------------------------ measured intervals (code, never the model)
JOB_HALTED = {"PAUSED", "RECOVERY_REQUIRED", "BLOCKED", "REASSIGNING"}
JOB_GOES_ON = {"RUNNING", "COMPLETED", "FAILED", "CANCELLED"}
# A job still not running this long after its robot recovered is worth a look of its own (policy or a stuck resume).
RESUME_SLOW = timedelta(seconds=120)
# Derived facts that must be explained by the cause (ROOT/CONSEQUENCE); the others may also be a secondary anomaly
# or expected behaviour (a resume that waited for people on purpose).
MUST_EXPLAIN = {"derived:command-not-started", "derived:grant-of-closed-command"}


def duration_text(seconds: float) -> str:
    s = round(seconds)
    if s < 120:
        return f"{s} s"
    if s < 3600:
        return f"{s // 60} min {s % 60} s"
    return f"{s // 3600} h {(s % 3600) // 60} min"


@dataclass
class Interval:
    """A span the evidence opens and closes (offline → online, quarantined → lifted, job halted → going again)."""

    what: str                    # offline | quarantine | sensor-stale | job-halted
    subject: str                 # robot code, or the job number
    robot: str | None
    start: datetime
    end: datetime | None         # None: still open at the end of the evidence
    start_id: str
    end_id: str | None
    path: list[str] = field(default_factory=list)   # job-halted: the statuses it went through

    def seconds(self, window_to: datetime) -> float:
        return ((self.end or window_to) - self.start).total_seconds()

    def line(self, window_to: datetime) -> str:
        end = f"{self.end:%H:%M:%S}" if self.end else "end of evidence"
        span = duration_text(self.seconds(window_to)) + ("" if self.end else " or more")
        how = f" ({' → '.join(self.path)})" if self.path else ""
        ids = ", ".join(x for x in (self.start_id, self.end_id) if x)
        return f"- {self.what} {self.subject}: {self.start:%H:%M:%S} .. {end} = {span}{how} [{ids}]"

    def as_dict(self, window_to: datetime) -> dict[str, Any]:
        return {"what": self.what, "subject": self.subject, "robot": self.robot, "start": self.start.isoformat(),
                "end": self.end.isoformat() if self.end else None, "seconds": round(self.seconds(window_to), 1),
                "open": self.end is None, "path": self.path,
                "evidence_ids": [x for x in (self.start_id, self.end_id) if x]}


def intervals(manifest: EvidenceManifest) -> list[Interval]:
    from warotrans_ai.detection.rules.traffic import _lifts  # the detectors' own lift rule (lazy: no cycle)

    out: list[Interval] = []
    open_: dict[tuple[str, str], Interval] = {}
    for i in sorted(manifest.items, key=lambda x: x.at):
        a, ev, robot = i.attributes, _event(i), i.robot
        if ev in ("offline", "online") and robot:
            key = ("offline", robot)
            if ev == "offline" and key not in open_:
                open_[key] = Interval("offline", robot, robot, i.at, None, i.id, None)
            elif ev == "online" and key in open_:
                iv = open_.pop(key)
                iv.end, iv.end_id = i.at, i.id
                out.append(iv)
        elif ev in ("sensor-stale", "sensor-recovered") and robot:
            key = ("sensor-stale", f"{robot}/{a.get('sensor') or ''}")
            if ev == "sensor-stale" and key not in open_:
                open_[key] = Interval("sensor-stale", f"{robot} {a.get('sensor') or ''}".strip(), robot, i.at, None,
                                      i.id, None)
            elif ev == "sensor-recovered" and key in open_:
                iv = open_.pop(key)
                iv.end, iv.end_id = i.at, i.id
                out.append(iv)
        elif i.kind.value == "TRAFFIC" and robot:
            key = ("quarantine", robot)
            if ev == "quarantined" and key not in open_:
                open_[key] = Interval("quarantine", robot, robot, i.at, None, i.id, None,
                                      [str(a.get("reason") or "")[:40]])
            elif key in open_ and _lifts(i, robot):
                iv = open_.pop(key)
                iv.end, iv.end_id = i.at, i.id
                iv.path.append(f"lifted by {a.get('code') or a.get('phase') or '?'}")
                out.append(iv)
        elif ev == "status" and a.get("entity") == "JOB" and a.get("id"):
            key, status = ("job-halted", str(a["id"])), str(a.get("status") or "")
            if status in JOB_HALTED:
                iv = open_.get(key)
                if iv is None:
                    open_[key] = Interval("job-halted", str(a["id"]), robot, i.at, None, i.id, None, [status])
                elif iv.path[-1] != status:
                    iv.path.append(status)
                    iv.robot = iv.robot or robot
            elif status in JOB_GOES_ON and key in open_:
                iv = open_.pop(key)
                iv.end, iv.end_id = i.at, i.id
                iv.path.append(status)
                out.append(iv)
    out += open_.values()
    return sorted(out, key=lambda iv: iv.start)


def resume_delayed(manifest: EvidenceManifest, ivs: list[Interval] | None = None) -> list[DerivedFact]:
    """A job that stayed halted long after its robot recovered (back online, sensor back, quarantine lifted): a
    secondary anomaly to compare with the recovery policy — or expected, if it waited for people on purpose. Generic
    for every fault that heals (link loss, sensor stall, quarantine), not one scenario."""
    ivs = intervals(manifest) if ivs is None else ivs
    facts: list[DerivedFact] = []
    for job in (iv for iv in ivs if iv.what == "job-halted" and iv.robot):
        until = job.end or manifest.window_to
        healed = [iv for iv in ivs if iv.robot == job.robot and iv.what != "job-halted" and iv.end is not None
                  and job.start <= iv.end <= until]
        if not healed:
            continue
        last = max(healed, key=lambda iv: iv.end)  # type: ignore[arg-type, return-value]
        gap = (until - last.end).total_seconds()  # type: ignore[operator]
        if gap < RESUME_SLOW.total_seconds():
            continue
        state = " → ".join(s for s in job.path if s in JOB_HALTED) or "halted"
        label = (f"JOB {job.subject} stayed {state} for {duration_text(gap)}"
                 f"{'' if job.end else ' or more'} after {job.robot} recovered ({last.what} ended "
                 f"{last.end:%H:%M:%S}); the job was halted {duration_text(job.seconds(manifest.window_to))} in all")
        ids = [last.end_id or "", job.start_id] + ([job.end_id] if job.end_id else [])
        facts.append(DerivedFact(first=last.end, last=until, robot=job.robot,  # type: ignore[arg-type]
                                 signature="derived:resume-delayed", label=label, severity="WARNING",
                                 evidence_ids=[x for x in ids if x]))
    return facts


def measured_block(manifest: EvidenceManifest, ivs: list[Interval] | None = None, limit: int = 16) -> str:
    """Durations the code measured from the evidence timestamps, for the model to quote instead of computing."""
    ivs = intervals(manifest) if ivs is None else ivs
    if not ivs:
        return ""
    rows = [iv.line(manifest.window_to) for iv in ivs[:limit]]
    more = f"\n(+{len(ivs) - limit} more)" if len(ivs) > limit else ""
    return ("MEASURED INTERVALS (computed by code from the evidence timestamps; quote these, never compute a "
            "duration yourself; keep different spans apart):\n" + "\n".join(rows) + more)


# What a ROS node prints when it does not get to run in time.
MISSED_RATE = re.compile(r"failed to meet update rate|missed its desired rate|control loop missed|"
                         r"loop (?:rate|time) (?:was )?(?:exceeded|too)", re.I)
LATE_TOGETHER = timedelta(seconds=120)


def nodes_late_together(manifest: EvidenceManifest) -> list[DerivedFact]:
    """Two or more different nodes of one robot missing their own rate within LATE_TOGETHER. One late node may have a
    fault; several unrelated ones share what they run on: the Pi's CPU (lab 2026-12-19: EKF 42 ms for one update and
    the controller below its rate — a fault in either did not explain the other)."""
    facts: list[DerivedFact] = []
    for robot in sorted({i.robot for i in manifest.items if i.robot}):
        mine = sorted((i for i in manifest.items if i.robot == robot), key=lambda i: i.at)
        late = [i for i in mine if _event(i) == "robot.log" and MISSED_RATE.search(i.untrusted_text or "")]
        groups: list[list[EvidenceItem]] = []
        for i in late:
            if groups and i.at - groups[-1][-1].at <= LATE_TOGETHER:
                groups[-1].append(i)
            else:
                groups.append([i])
        for g in groups:
            nodes = sorted({str(i.attributes.get("logger")) for i in g})
            if len(nodes) < 2:
                continue
            load = [i for i in mine if i.attributes.get("cpu_percent") is not None
                    and g[0].at - LATE_TOGETHER <= i.at <= g[-1].at + LATE_TOGETHER]
            top = max(load, key=lambda i: float(i.attributes["cpu_percent"]), default=None)
            cpu = (f"measured CPU up to {top.attributes['cpu_percent']} % in those minutes" if top is not None
                   else "the CPU load was not recorded on this trip, so an overload is likely, not proven")
            facts.append(DerivedFact(
                first=g[0].at, last=g[-1].at, robot=robot, signature="derived:nodes-late-together",
                label=f"{len(nodes)} different nodes of {robot} missed their own update rate ({', '.join(nodes)}): a "
                      f"sign of an overloaded CPU on the robot rather than a fault of each node; {cpu}",
                severity="WARNING", evidence_ids=[i.id for i in g[:5]] + ([top.id] if top is not None else []),
                count=len(g)))
    return facts


def goals_cancelled_by_the_robot(manifest: EvidenceManifest) -> list[DerivedFact]:
    """Goals the robot's own gateway cancelled while one command ran: Nav2 did not fail, it was told to stop."""
    by_cmd: dict[tuple[str | None, str], list[EvidenceItem]] = {}
    for i in sorted(manifest.items, key=lambda i: i.at):
        if _event(i) == "nav2.goal.canceled":
            by_cmd.setdefault((i.robot, str(i.attributes.get("command_id") or "")), []).append(i)
    facts: list[DerivedFact] = []
    for (robot, cid), goals in by_cmd.items():
        why = [f"{g.at:%H:%M:%S} {g.attributes.get('cancel_reason') or 'reason not recorded'}"
               + (f" ({g.attributes['detail']})" if g.attributes.get("detail") else "") for g in goals]
        end = next((i for i in manifest.items if _event(i) == "command" and i.attributes.get("command_id") == cid
                    and i.attributes.get("status") == "RESULT"), None)
        step = next((i.attributes for i in manifest.items if _event(i) == "command"
                     and i.attributes.get("command_id") == cid and i.attributes.get("step")), {})
        where = f" of {step['step']}" + (f" → {step['target']}" if step.get("target") else "") if step else ""
        facts.append(DerivedFact(
            first=goals[0].at, last=goals[-1].at, robot=robot, signature="derived:goal-cancelled",
            label=f"{robot}: {len(goals)} Nav2 goal(s){where} cancelled from outside Nav2 while the command went on: "
                  + "; ".join(why) + (f"; the command then ended {end.attributes.get('outcome')}" if end is not None
                                      and end.attributes.get("outcome") else ""),
            severity="WARNING", evidence_ids=[g.id for g in goals[:4]] + ([end.id] if end is not None else [])))
    return facts


def grants_of_closed_commands(manifest: EvidenceManifest) -> list[DerivedFact]:
    """A traffic grant the robot refuses as NOT_CURRENT_COMMAND for long: the backend kept (or kept renewing) the grant
    of a command that is over. Says which command it was, how it ended and whether its own result was ever recorded:
    prod 2026-12-20, the CANCEL's result arrived before the movement's, the movement never got one, its grant stayed
    for 513 s, and the report could only say "a deadlock"."""
    facts: list[DerivedFact] = []
    items = sorted(manifest.items, key=lambda i: i.at)
    commands = [i for i in items if _event(i) == "command"]
    moves = [c for c in commands if c.attributes.get("type") == "NAVIGATE_TO_POSE"
             and c.attributes.get("status") == "ISSUED"]
    results = [c for c in commands if c.attributes.get("status") == "RESULT"]
    for robot in sorted({i.robot for i in items if i.robot}):
        for group, end in _refused_grants(items, robot):
            start = group[0].at
            if (end - start).total_seconds() < STALE_GRANT_S:
                continue
            move = next((c for c in reversed(moves) if c.robot == robot and c.at <= start), None)
            ids = [group[0].id]
            how = "The command it belongs to is not in this window"
            if move is not None:
                cid = move.attributes.get("command_id")
                own = next((c for c in results if c.attributes.get("command_id") == cid), None)
                cancel = next((c for c in reversed(results) if c.robot == robot and move.at <= c.at <= start
                               and c.attributes.get("type") == "CANCEL"), None)
                ids = [i.id for i in (move, cancel, own, group[0]) if i is not None]
                how = f"The last movement command {str(cid)[:8]} (issued {move.at:%H:%M:%S})"
                if cancel is not None:
                    how += f" was cancelled (result of the CANCEL at {cancel.at:%H:%M:%S}) and"
                how += (f" ended {own.attributes.get('outcome')} at {own.at:%H:%M:%S}" if own is not None
                        else " has no result of its own in the evidence")
            later = sum(1 for c in moves if c.robot == robot and start < c.at < end)
            facts.append(DerivedFact(
                first=start, last=end, robot=robot, signature="derived:grant-of-closed-command",
                label=(f"{robot}: for {duration_text((end - start).total_seconds())} the backend kept a traffic grant of "
                       f"a command that was over; the robot refused it as NOT_CURRENT_COMMAND. {how}. Movement commands "
                       f"the backend sent meanwhile: {later}. So the robot was not blocked by itself: the backend did "
                       "not release the grant when the command closed"),
                severity="WARNING", evidence_ids=ids, count=len(group)))
    return facts


def _refused_grants(items: list[EvidenceItem], robot: str) -> list[tuple[list[EvidenceItem], datetime]]:
    """Stretches of gate samples that refuse a grant as NOT_CURRENT_COMMAND, with the time another state followed."""
    spans: list[tuple[list[EvidenceItem], datetime]] = []
    run: list[EvidenceItem] = []
    for g in items:
        if g.robot != robot or _event(g) != "gate":
            continue
        if (not g.attributes.get("open") and g.attributes.get("has_grant")
                and str(g.attributes.get("reason") or "").startswith("NOT_CURRENT_COMMAND")):
            run.append(g)
        elif run:
            spans.append((run, g.at))
            run = []
    return spans + ([(run, run[-1].at)] if run else [])


def derive_facts(manifest: EvidenceManifest) -> list[DerivedFact]:
    return (commands_not_started(manifest) + grants_of_closed_commands(manifest) + resume_delayed(manifest) + goals_cancelled_by_the_robot(manifest)
            + nodes_late_together(manifest))


# ------------------------------------------------------------------ signal rates (healthy vs incident)
def signal_key(i: EvidenceItem) -> str:
    """A coarse kind of signal: kind:event:code/reason/status (ids and numbers left out)."""
    a = i.attributes
    detail = a.get("code") or a.get("reason") or a.get("error") or a.get("status") or ""
    head = str(detail).split(":")[0].split(" ")[0]
    return f"{i.kind.value}:{_event(i)}:{head}"


@dataclass
class Rate:
    key: str
    inside: int
    outside: int
    inside_s: float
    outside_s: float

    @property
    def common_when_healthy(self) -> bool:
        """At least two occurrences outside the incident, at ≥ half the incident rate."""
        if self.outside < 2 or self.outside_s <= 0:
            return False
        rin = self.inside / self.inside_s if self.inside_s > 0 else 0.0
        return self.outside / self.outside_s >= 0.5 * rin

    def text(self) -> str:
        return (f"{self.key}: {self.inside} in the incident ({self.inside_s:.0f} s), "
                f"{self.outside} outside it ({self.outside_s:.0f} s)")


def signal_rates(manifest: EvidenceManifest, start: datetime, end: datetime,
                 keys: set[str] | None = None) -> dict[str, Rate]:
    total = (manifest.window_to - manifest.window_from).total_seconds()
    inside_s = max(1.0, (min(end, manifest.window_to) - max(start, manifest.window_from)).total_seconds())
    outside_s = max(0.0, total - inside_s)
    out: dict[str, Rate] = {}
    for i in manifest.items:
        k = signal_key(i)
        if keys is not None and k not in keys:
            continue
        r = out.setdefault(k, Rate(k, 0, 0, inside_s, outside_s))
        if start <= i.at <= end:
            r.inside += 1
        else:
            r.outside += 1
    return out


def as_rows(facts: list[DerivedFact]) -> list[dict[str, Any]]:
    return [{"first": f.first, "last": f.last, "robot": f.robot, "sig": f.signature, "label": f.label,
             "sev": f.severity, "count": f.count, "ids": f.evidence_ids} for f in facts]
