"""Traffic coordinator detectors (group B). Built from failures seen on MAP-ONE V013–V017 (2026-11-15…23)."""

from __future__ import annotations

from collections import defaultdict
from datetime import timedelta

from warotrans_ai.detection.base import Detector, DetectorSpec, Occurrence, held_for, held_state
from warotrans_ai.domain.evidence import EvidenceKind, EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Severity, Subsystem

B = FaultGroup.B_NAVIGATION_TRAFFIC


def _robot_states(manifest: EvidenceManifest, robot: str | None) -> list:
    """Traffic state changes of one robot plus its later commands (a new command ends a wait: it moved on or was
    cancelled), in time order; works for change-only (Recorder) and sampled (synthetic) evidence."""
    snaps = [i for i in manifest.items if i.robot == robot and i.kind == EvidenceKind.TRAFFIC
             and i.attributes.get("event") == "snapshot"]
    cmds = [i for i in manifest.items if i.robot == robot and i.kind == EvidenceKind.COMMAND
            and i.attributes.get("status") not in ("ACK_ACCEPTED", "ACKED")]
    first = snaps[0].at if snaps else None
    return sorted(snaps + [c for c in cmds if first is not None and c.at > first], key=lambda i: i.at)


class GateBlockWithGrant(Detector):
    spec = DetectorSpec(
        "GATE_BLOCK_WITH_GRANT", "Robot has a traffic grant but its gate keeps it stopped", B, Subsystem.ROBOT_GATE,
        Severity.S3_FUNCTIONAL, ("traffic snapshot", "gate state"), "gate closed >= 15 s while authorized",
        ("ignore gate closed because of NO_GRANT / EXPIRED (that is waiting, not a fault)",),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        out: list[Occurrence] = []
        by_robot = defaultdict(list)
        for i in self.items(manifest, EvidenceKind.ROBOT_STATE, "gate"):
            by_robot[i.robot].append(i)

        def blocked(i) -> bool:  # type: ignore[no-untyped-def]
            return bool(i.attributes.get("open") is False and i.attributes.get("has_grant") and i.attributes.get(
                "reason") not in ("NO_GRANT", "EXPIRED", "AUTHORITY_SILENT", "COMMAND_FINISHED", "NEW_COMMAND"))

        for robot, items in by_robot.items():
            # Every gate state counts, the opening ones too: dropping them merged six 1-8 s closures into one "41 s"
            # block (lab 2026-11-25). Held = one closure lasting >= 15 s.
            runs = held_state(sorted(items, key=lambda i: i.at), blocked, manifest.window_to, timedelta(seconds=15))
            for run, _start, _end in runs[:1]:
                reasons = sorted({str(i.attributes.get("reason")) for i in run})
                out.append(self.occurrence(run, f"{robot} gate closed {int((_end - _start).total_seconds())} s "
                                                f"with a grant; reasons {reasons}", keys=(robot or "",)))
        return out


class DeadlockLivelock(Detector):
    spec = DetectorSpec(
        "DEADLOCK_LIVELOCK", "Two robots keep giving way to each other", B, Subsystem.TRAFFIC_COORDINATOR,
        Severity.S3_FUNCTIONAL, ("traffic.deadlock-retreat",), ">= 3 retreats of one pair within 180 s",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        pairs = defaultdict(list)
        for i in self.items(manifest, EvidenceKind.TRAFFIC, "deadlock-retreat"):
            pair = tuple(sorted([str(i.attributes.get("loser")), str(i.attributes.get("winner"))]))
            pairs[pair].append(i)
        out = []
        for pair, items in pairs.items():
            for k in range(len(items) - 2):
                window = items[k:k + 3]
                if window[-1].at - window[0].at <= timedelta(seconds=180):
                    all_items = [i for i in items if window[0].at <= i.at]
                    out.append(self.occurrence(all_items, f"{len(all_items)} back-offs between {pair[0]} and {pair[1]}",
                                               robots=pair, keys=pair))
                    break
        return out


class StaleWaitQueue(Detector):
    spec = DetectorSpec(
        "STALE_WAIT_QUEUE", "An idle robot is still queued for traffic resources", B, Subsystem.TRAFFIC_COORDINATOR,
        Severity.S3_FUNCTIONAL, ("traffic snapshot",), "phase Idle and present in waits for >= 10 s",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        by_robot = defaultdict(list)
        for i in self.items(manifest, EvidenceKind.TRAFFIC, "snapshot"):
            if i.attributes.get("phase") == "Idle" and i.attributes.get("in_waits"):
                by_robot[i.robot].append(i)
        out = []
        for robot, items in by_robot.items():
            run = held_for(items, True, timedelta(seconds=10))
            if run:
                out.append(self.occurrence(run, f"{robot} idle but listed in wait queues", keys=(robot or "",)))
        return out


class DeadlockRiskPersistent(Detector):
    spec = DetectorSpec(
        "DEADLOCK_RISK_PERSISTENT", "A robot is refused for a wait-for cycle and nothing breaks it", B,
        Subsystem.TRAFFIC_COORDINATOR, Severity.S3_FUNCTIONAL, ("traffic snapshot", "traffic.deadlock-retreat"),
        "waitingReason DeadlockRisk >= 60 s",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        robots = {i.robot for i in self.items(manifest, EvidenceKind.TRAFFIC, "snapshot")
                  if i.attributes.get("waiting_reason") == "DeadlockRisk"}
        retreats = self.items(manifest, EvidenceKind.TRAFFIC, "deadlock-retreat")
        out = []
        for robot in sorted(r for r in robots if r):
            runs = held_state(_robot_states(manifest, robot),
                              lambda i: i.attributes.get("waiting_reason") == "DeadlockRisk", manifest.window_to,
                              timedelta(seconds=60))
            run = max(runs, key=lambda r: r[2] - r[1])[0] if runs else []
            # Guard: a cycle that the deadlock resolution acts on (back-offs) is DEADLOCK_LIVELOCK's business.
            if run and any(run[0].at <= r.at <= run[-1].at for r in retreats):
                continue
            if run:
                blocker = run[-1].attributes.get("blocking_owner")
                out.append(self.occurrence(run, f"{robot} in DeadlockRisk for {(run[-1].at - run[0].at).seconds} s, "
                                                f"blocker {blocker}", robots=[robot, blocker], keys=(robot or "",)))
        return out


class RobotQuarantined(Detector):
    spec = DetectorSpec(
        "ROBOT_QUARANTINED", "Traffic quarantined a robot", B, Subsystem.TRAFFIC_COORDINATOR, Severity.S3_FUNCTIONAL,
        ("traffic.quarantined",), "quarantine lasting >= 30 s",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        out = []
        lifted = self.items(manifest, EvidenceKind.TRAFFIC, "quarantine-lifted")
        for q in self.items(manifest, EvidenceKind.TRAFFIC, "quarantined"):
            end = next((x for x in lifted if x.robot == q.robot and x.at > q.at), None)
            lasted = (end.at if end else manifest.window_to) - q.at
            if lasted >= timedelta(seconds=30):
                items = [q] + ([end] if end else [])
                out.append(self.occurrence(items, f"{q.robot} quarantined ({q.attributes.get('reason')}) for "
                                                  f"{int(lasted.total_seconds())} s", keys=(q.robot or "",)))
        return out


class TrafficWaitTooLong(Detector):
    spec = DetectorSpec(
        "TRAFFIC_WAIT_TOO_LONG", "A robot waits for traffic far longer than expected", B,
        Subsystem.TRAFFIC_COORDINATOR, Severity.S4_DEGRADATION, ("traffic snapshot",),
        "waitingReason Capacity >= 180 s",
        ("goal-queue waits and handovers are excluded: they are expected",),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        robots = {i.robot for i in self.items(manifest, EvidenceKind.TRAFFIC, "snapshot")
                  if i.attributes.get("waiting_reason") == "Capacity"}
        out = []
        for robot in sorted(r for r in robots if r):
            for run, start, end in held_state(_robot_states(manifest, robot),
                                              lambda i: i.attributes.get("waiting_reason") == "Capacity",
                                              manifest.window_to, timedelta(seconds=180)):
                behind = run[-1].attributes.get("blocking_owner")
                owner_id = next((i.attributes.get("blocking_owner_id") for i in run
                                 if i.attributes.get("blocking_owner_id")), None)
                why = f" behind {behind}" if behind else ""
                if not behind and owner_id:
                    # The Host names every registered robot; an owner it cannot name holds cells no robot holds
                    # (lab 2026-11-25 TRA-01: the AI called a 195 s orphan hold a capacity constraint).
                    why = (f" behind a reservation owned by {owner_id}, which is NOT a registered robot: an orphan or "
                           f"stale reservation in the traffic state, not another robot's traffic")
                out.append(self.occurrence(run, f"{robot} held for cells {int((end - start).total_seconds())} s"
                                                f"{why} (until {end:%H:%M:%S})",
                                           robots=[robot, behind], keys=(robot or "",)))
        return out


DETECTORS: list[Detector] = [
    GateBlockWithGrant(), DeadlockLivelock(), StaleWaitQueue(), DeadlockRiskPersistent(), RobotQuarantined(),
    TrafficWaitTooLong(),
]
