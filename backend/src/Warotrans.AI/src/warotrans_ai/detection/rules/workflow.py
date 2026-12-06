"""Workflow / business-state detectors (group A) and custody (group A, S2)."""

from __future__ import annotations

from datetime import timedelta

from warotrans_ai.detection.base import Detector, DetectorSpec, Occurrence, held_state
from warotrans_ai.domain.evidence import EvidenceKind, EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Severity, Subsystem

A = FaultGroup.A_WORKFLOW
TERMINAL_JOB = {"COMPLETED", "FAILED", "CANCELLED"}
OPEN_TR = {"QUEUED", "IN_PROGRESS", "SUBMITTED"}


class TrStatusInconsistent(Detector):
    spec = DetectorSpec(
        "TR_STATUS_INCONSISTENT", "Transport Request status disagrees with its Jobs", A, Subsystem.TRANSPORTATION,
        Severity.S3_FUNCTIONAL, ("TR / Job transitions",), "every Job terminal, TR still open after 60 s",
        ("a TR in CANCELLING waits for recovery: excluded",),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        events = self.items(manifest, EvidenceKind.DOMAIN_EVENT)
        out = []
        for tr_id in {e.attributes.get("tr_id") for e in events if e.attributes.get("tr_id")}:
            jobs: dict[str, object] = {}
            tr_status = None
            tr_item = None
            last_job_item = None
            for e in events:
                if e.attributes.get("tr_id") != tr_id:
                    continue
                if e.attributes.get("entity") == "JOB":
                    jobs[str(e.attributes.get("id"))] = e.attributes.get("status")
                    last_job_item = e
                elif e.attributes.get("entity") == "TR":
                    tr_status, tr_item = e.attributes.get("status"), e
            if not jobs or last_job_item is None or tr_item is None:
                continue
            all_terminal = all(s in TERMINAL_JOB for s in jobs.values())
            stale_for = manifest.window_to - last_job_item.at
            if all_terminal and tr_status in OPEN_TR and stale_for >= timedelta(seconds=60):
                out.append(self.occurrence([last_job_item, tr_item],
                                           f"TR {tr_id} is {tr_status} although all {len(jobs)} Job(s) are terminal "
                                           f"({sorted(set(map(str, jobs.values())))})", subjects=[str(tr_id)],
                                           keys=(str(tr_id),)))
        return out


class CustodyMismatch(Detector):
    spec = DetectorSpec(
        "CUSTODY_MISMATCH", "Robot reported free while cargo is still on board", A, Subsystem.WORKFLOW_EXECUTION,
        Severity.S2_BUSINESS, ("robot status", "JobContainer status"), "robot AVAILABLE with a container ONBOARD",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        onboard: dict[str, object] = {}
        out = []
        for e in self.items(manifest, EvidenceKind.DOMAIN_EVENT):
            if e.attributes.get("entity") == "CONTAINER":
                if e.attributes.get("status") == "ONBOARD":
                    onboard[str(e.attributes.get("id"))] = e
                else:
                    onboard.pop(str(e.attributes.get("id")), None)
            if e.attributes.get("entity") == "ROBOT" and e.attributes.get("status") == "AVAILABLE":
                carried = [c for c in onboard.values() if getattr(c, "robot", None) == e.robot]
                if carried:
                    out.append(self.occurrence([*carried, e], f"{e.robot} AVAILABLE while {len(carried)} container(s) "
                                                              f"ONBOARD", keys=(e.robot or "",)))  # type: ignore[list-item]
        return out


class MoveStuck(Detector):
    spec = DetectorSpec(
        "MOVE_STUCK", "A MOVE is executing but the robot makes no progress", A, Subsystem.WORKFLOW_EXECUTION,
        Severity.S3_FUNCTIONAL, ("step transitions", "speed series"), "EXECUTING > timeout with ~0 speed",
        ("WAITING steps (goal queue, retreat hold) are excluded",),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        out = []
        explained = self._explained_robots(manifest)
        for e in self.items(manifest, EvidenceKind.DOMAIN_EVENT):
            if not (e.attributes.get("entity") == "STEP" and e.attributes.get("step_type") == "MOVE"
                    and e.attributes.get("status") == "EXECUTING"):
                continue
            # Needs the robot (to read its speed), and stays silent when a more specific signal explains the stop:
            # gate blocks, navigation aborts and traffic waits have their own detectors.
            if not e.robot:
                continue
            timeout = float(e.attributes.get("timeout_s", 360))
            later = [x for x in manifest.items if x.subject == e.subject and x.at > e.at
                     and x.attributes.get("entity") == "STEP"]
            end = later[0].at if later else manifest.window_to
            # A failed command in the last seconds of the step is what ENDED it (lab 2026-11-24 NAV-02: a MOVE held
            # 6 min, then FAILED NAVIGATION_FAILED), not a signal that explains the stop.
            if any(r == e.robot and e.at <= t < (end - self._ENDING if k == "command" else end)
                   for r, t, k in explained):
                continue
            if (end - e.at).total_seconds() < timeout:
                continue
            speed = manifest.series_by_id(f"{e.robot}.speed")
            moving = speed and any(p.v > 0.02 for p in speed.points if e.at <= p.t <= end)
            if not moving:
                out.append(self.occurrence([e], f"MOVE {e.subject} executing {int((end - e.at).total_seconds())} s "
                                                f"without movement{self._robot_side(manifest, e.robot, e.at, end)}",
                                           keys=(e.subject or "",)))
        return out

    # A command ending because nothing happened for too long is the symptom, not an explanation of the stop.
    _TIMEOUT_ERRORS = frozenset({"RESULT_TIMEOUT", "NAVIGATION_TIMEOUT", "COMMAND_TIMEOUT"})
    _ENDING = timedelta(seconds=15)
    # The gate closed because the gateway holds no traffic command: says nothing about why a MOVE does not move
    # (lab NAV-02: COMMAND_FINISHED all along while the held MOVE never drove).
    _IDLE_GATE = frozenset({"COMMAND_FINISHED", "NEW_COMMAND", "OK", ""})

    @classmethod
    def _robot_side(cls, manifest: EvidenceManifest, robot: str, start, end) -> str:
        """What the robot itself reported in the window: a MOVE whose command was accepted but which never produced
        a Nav2 goal outcome, under a gate that held no traffic command, was never started by the robot (lab NAV-02:
        the AI blamed traffic grants for it)."""
        window = [i for i in manifest.items if i.robot == robot and start <= i.at <= end]
        accepted = any(i.kind == EvidenceKind.COMMAND and i.attributes.get("status") == "ACK_ACCEPTED" for i in window)
        nav2 = [i for i in window if str(i.attributes.get("event", "")).startswith("nav2.goal.")]
        gates = {str(i.attributes.get("reason")) for i in window
                 if i.kind == EvidenceKind.ROBOT_STATE and i.attributes.get("event") == "gate"}
        notes = []
        if accepted and not nav2:
            notes.append("the robot ACCEPTED the command but reported no Nav2 goal outcome in this time")
        if gates and gates <= cls._IDLE_GATE:
            notes.append(f"its traffic gate reported {'/'.join(sorted(gates))} throughout, i.e. the robot held no "
                         f"active traffic command (it was not waiting for a grant)")
        return ("; " + "; ".join(notes) + " -> the robot side never started driving") if notes else ""

    @classmethod
    def _explained_robots(cls, manifest: EvidenceManifest) -> list[tuple[str, object, str]]:
        """(robot, when, kind) of every more specific signal: a gate block, a navigation abort, a traffic wait."""
        out: list[tuple[str, object, str]] = []
        for i in manifest.items:
            a = i.attributes
            if (i.kind == EvidenceKind.ROBOT_STATE and a.get("event") == "gate" and a.get("open") is False
                and a.get("reason") not in cls._IDLE_GATE) or (
                i.kind == EvidenceKind.COMMAND and a.get("outcome") in ("ABORTED", "FAILED")
                and a.get("error") not in cls._TIMEOUT_ERRORS) or (
                i.kind == EvidenceKind.TRAFFIC and a.get("waiting_reason") not in (None, "None")):
                if i.robot:
                    out.append((i.robot, i.at, "command" if i.kind == EvidenceKind.COMMAND else "other"))
        return out


class NavAbortLoop(Detector):
    spec = DetectorSpec(
        "NAV_ABORT_LOOP", "Navigation keeps aborting and being retried", FaultGroup.B_NAVIGATION_TRAFFIC,
        Subsystem.NAV2, Severity.S3_FUNCTIONAL, ("command lifecycle",), ">= 3 ABORTED/FAILED for one step",
    )

    @staticmethod
    def _traffic_waits(manifest: EvidenceManifest, robot: str) -> list[tuple]:
        states = sorted([i for i in manifest.items if i.robot == robot and i.kind == EvidenceKind.TRAFFIC
                         and i.attributes.get("event") == "snapshot"], key=lambda i: i.at)
        return [(start, end) for _run, start, end in held_state(
            states, lambda i: i.attributes.get("waiting_reason") not in (None, "None", ""), manifest.window_to,
            timedelta(seconds=0))]

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        per_step: dict[str, list] = {}
        for c in self.items(manifest, EvidenceKind.COMMAND):
            if c.attributes.get("outcome") in ("ABORTED", "FAILED") and c.subject:
                per_step.setdefault(c.subject, []).append(c)
        out = [self.occurrence(v, f"{len(v)} navigation aborts for step {k}", keys=(k,))
               for k, v in per_step.items() if len(v) >= 3]
        # The gateway retries an aborted Nav2 goal itself, so a loop often shows only as the robot's own
        # nav2.goal.aborted events (real data): >= 3 aborts of one robot within 3 minutes.
        aborts = self.items(manifest, EvidenceKind.ROBOT_STATE, "nav2.goal.aborted")
        for robot in sorted({a.robot for a in aborts if a.robot}):
            # While traffic holds the robot its gate stops it, Nav2 aborts and the gateway re-sends the goal: that is
            # the wait, reported by the traffic detectors (lab 2026-11-25 TRA-01 gave a false NAV_ABORT_LOOP).
            waits = self._traffic_waits(manifest, robot)
            mine = [a for a in aborts if a.robot == robot
                    and not any(s - timedelta(seconds=5) <= a.at <= e + timedelta(seconds=5) for s, e in waits)]
            for k in range(len(mine) - 2):
                window = [a for a in mine[k:] if a.at - mine[k].at <= timedelta(minutes=3)]
                if len(window) >= 3:
                    off = [float(a.attributes["goal_off_endpoint_m"]) for a in window
                           if a.attributes.get("goal_off_endpoint_m") is not None]
                    where = ""
                    if off and max(off) > 1.0:  # the base offset puts a normal goal well under 1 m from the endpoint
                        g = next(a for a in window if a.attributes.get("goal_off_endpoint_m") is not None).attributes
                        where = (f"; the goal Nav2 got ({g.get('goal_x')}, {g.get('goal_y')}) is {max(off):.1f} m from "
                                 f"the step endpoint ({g.get('endpoint_x')}, {g.get('endpoint_y')})")
                    out.append(self.occurrence(window, f"{robot}: Nav2 aborted {len(window)} goals within "
                                                       f"{int((window[-1].at - window[0].at).total_seconds())} s{where}",
                                               robots=[robot], keys=(robot, "nav2")))
                    break
        return out


class GoalWaitLivelock(Detector):
    """A MOVE that keeps going back to WAITING (the goal-wait loop re-plans its waiting place every second) and never
    arrives. Lab 2026-11-24, MAP-ONE-V017: RBT-002 waited for EP-INBOUND, moved to three different spots, one of them in
    the way of RBT-001, which then waited for RBT-002: 330 WAITING/READY flips in 12 min, no traffic cycle reported."""

    spec = DetectorSpec(
        "GOAL_WAIT_LIVELOCK", "A MOVE keeps waiting for its goal and never arrives", FaultGroup.B_NAVIGATION_TRAFFIC,
        Subsystem.WORKFLOW_EXECUTION, Severity.S3_FUNCTIONAL, ("job.step-status-changed",),
        ">= 10 WAITING entries of one MOVE over >= 60 s without COMPLETED",
        ("a single long wait for a busy goal is one WAITING entry, not a loop",),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        by_step: dict[str, list] = {}
        for e in self.items(manifest, EvidenceKind.DOMAIN_EVENT):
            a = e.attributes
            if a.get("entity") == "STEP" and a.get("step_type") == "MOVE" and a.get("id"):
                by_step.setdefault(str(a["id"]), []).append(e)
        out = []
        for step, items in by_step.items():
            if any(i.attributes.get("status") == "COMPLETED" for i in items):
                continue
            waits = [i for i in items if i.attributes.get("status") == "WAITING"]
            entries = sum(int(i.attributes.get("repeats", 1)) for i in waits) + sum(
                int(i.attributes.get("waiting_count", 0)) for i in items)
            if entries < 10 or not waits:
                continue
            span = (items[-1].at - items[0].at).total_seconds()
            if span < 60:
                continue
            first = items[0]
            label = f"{first.subject} {first.attributes.get('step') or first.attributes.get('step_key')}"
            target = first.attributes.get("target")
            out.append(self.occurrence(
                [waits[0], waits[len(waits) // 2], waits[-1]],
                f"{label}{f' to {target}' if target else ''} went back to WAITING {entries} times in {int(span)} s "
                f"without arriving (last status {items[-1].attributes.get('status')})",
                subjects=[first.subject], keys=(step,)))
        return out


DETECTORS: list[Detector] = [TrStatusInconsistent(), CustodyMismatch(), MoveStuck(), NavAbortLoop(), GoalWaitLivelock()]
