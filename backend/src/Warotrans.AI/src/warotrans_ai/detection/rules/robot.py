"""Robot-side detectors: a fault the robot reports itself, and a motion command the robot accepted but never ran.

Lab 2026-12-05: PR-01 (drive breakdown) opened no case at all (no rule matched; only Patrol found it, with a generic
title), and NAV-02 (MOVE frozen 2 min) stayed below MOVE_STUCK's 6-min timeout. Both are now named by a rule.
"""

from __future__ import annotations

from warotrans_ai.agents.truth.derived import commands_not_started
from warotrans_ai.detection.base import Detector, DetectorSpec, Occurrence
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Severity, Subsystem

# Faults the robot itself reports for its drive / safety chain (a command result error or a quarantine reason).
ROBOT_FAULTS = ("ROBOT_DRIVE_FAULT", "MOTOR_FAULT", "SAFETY_STOP", "EMERGENCY_STOP", "ESTOP")


class RobotReportedFault(Detector):
    spec = DetectorSpec(
        "ROBOT_REPORTED_FAULT", "The robot reported a drive or safety fault", FaultGroup.C_HARDWARE,
        Subsystem.DRIVE_HARDWARE, Severity.S2_BUSINESS, ("command results", "traffic quarantine reasons"),
        "any command result or quarantine naming a robot drive/safety fault",
        ("an operator STOP is not a robot fault (it is not in the list)",),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        by_robot: dict[str, list] = {}
        for i in sorted(manifest.items, key=lambda i: i.at):
            a = i.attributes
            text = " ".join(str(a.get(k) or "") for k in ("error", "reason", "detail", "failure")).upper()
            if i.robot and any(f in text for f in ROBOT_FAULTS):
                by_robot.setdefault(i.robot, []).append(i)
        out = []
        for robot, items in by_robot.items():
            first = items[0].attributes
            code = next((f for f in ROBOT_FAULTS if f in " ".join(str(first.get(k) or "") for k in
                                                               ("error", "reason", "detail", "failure")).upper()), "")
            out.append(self.occurrence(items[:6], f"{robot} reported {code} at {items[0].at:%H:%M:%S} "
                                                  f"({len(items)} item(s): command result / quarantine / paused job)",
                                       keys=(code,)))
        return out


class CommandNotStarted(Detector):
    spec = DetectorSpec(
        "COMMAND_NOT_STARTED", "The robot accepted a motion command but never started it", FaultGroup.B_NAVIGATION_TRAFFIC,
        Subsystem.ROBOT_GATE, Severity.S3_FUNCTIONAL, ("command lifecycle", "Nav2 goal/plan events", "x/y series",
                                                       "gate state"),
        "ACK_ACCEPTED, then >= 20 s without a Nav2 goal or plan and without moving",
        ("a Nav2 goal or a plan for the command means it ran", "movement >= 0.10 m means it ran"),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        out = []
        for f in commands_not_started(manifest):
            items = [it for e in f.evidence_ids if (it := manifest.item(e)) is not None]
            if items:
                out.append(self.occurrence(items, f.label, robots=[f.robot], keys=(f.evidence_ids[0],)))
        return out


DETECTORS: list[Detector] = [RobotReportedFault(), CommandNotStarted()]
