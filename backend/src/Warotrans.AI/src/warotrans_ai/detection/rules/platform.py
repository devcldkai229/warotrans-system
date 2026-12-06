"""Configuration, hardware, connectivity/infrastructure and human-operation detectors (groups B/C/D/E)."""

from __future__ import annotations

from datetime import timedelta

from warotrans_ai.detection.base import Detector, DetectorSpec, Occurrence, held_state
from warotrans_ai.domain.evidence import EvidenceKind, EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Severity, Subsystem


class MapFingerprintMismatch(Detector):
    spec = DetectorSpec(
        "MAP_FINGERPRINT_MISMATCH", "Robot and backend use different map bundles", FaultGroup.B_NAVIGATION_TRAFFIC,
        Subsystem.MAP_CONFIG, Severity.S3_FUNCTIONAL, ("deployment fingerprint",), "robot fingerprint != host",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        # One finding per robot and pair of bundles, with every refusal as its evidence (the robot re-proposes every
        # few seconds: lab 2026-11-25 gave 5 identical findings for one fault).
        groups: dict[tuple[str, str, str], list] = {}
        for c in self.items(manifest, EvidenceKind.CONFIG, "map-fingerprint"):
            if c.attributes.get("robot_fp") and c.attributes.get("robot_fp") != c.attributes.get("host_fp"):
                key = (c.robot or "", str(c.attributes["robot_fp"]), str(c.attributes.get("host_fp")))
                groups.setdefault(key, []).append(c)
        return [self.occurrence(v, f"{robot} proposed plans with map bundle {rfp[:8]}… while the backend serves "
                                   f"{hfp[:8]}…: {len(v)} plan(s) refused between {v[0].at:%H:%M:%S} and "
                                   f"{v[-1].at:%H:%M:%S}", keys=(robot,))
                for (robot, rfp, hfp), v in groups.items()]


class WorkflowConfigStaleMap(Detector):
    spec = DetectorSpec(
        "WORKFLOW_CONFIG_STALE_MAP", "Workflow points at endpoints of another map", FaultGroup.A_WORKFLOW,
        Subsystem.MAP_CONFIG, Severity.S3_FUNCTIONAL, ("workflow configuration",), "configured endpoint not on map",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        bad = [c for c in self.items(manifest, EvidenceKind.CONFIG, "workflow-endpoint") if c.attributes.get("map_ok") is False]
        return [self.occurrence([c], f"workflow {c.attributes.get('workflow')} variable {c.attributes.get('key')} is on "
                                     f"{c.attributes.get('endpoint_map')}, published map is {c.attributes.get('published_map')}",
                                subjects=[str(c.attributes.get("workflow"))], keys=(str(c.attributes.get("workflow")),))
                for c in bad]


class SensorStale(Detector):
    spec = DetectorSpec(
        "SENSOR_STALE", "A declared sensor stopped reporting", FaultGroup.C_HARDWARE, Subsystem.SENSORS,
        Severity.S3_FUNCTIONAL, ("diagnostics", "capability manifest"), "silent past its SLA",
        ("only sensors the robot declares; undeclared signals give NEEDS_MORE_EVIDENCE, not a fault",),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        out = []
        for s in self.items(manifest, EvidenceKind.ROBOT_STATE, "sensor-stale"):
            declared = manifest.capabilities.get(s.robot or "", [])
            if s.attributes.get("sensor") in declared:
                # The stale event fires once, a few seconds in; the recovery says how long the sensor really was silent.
                back = next((r for r in self.items(manifest, EvidenceKind.ROBOT_STATE, "sensor-recovered")
                             if r.robot == s.robot and r.attributes.get("sensor") == s.attributes.get("sensor")
                             and r.at >= s.at), None)
                how = (f"silent {back.attributes.get('silent_s')} s in total, publishing again at {back.at:%H:%M:%S}"
                       if back else f"silent {s.attributes.get('silent_s')} s when detected, no recovery in the window")
                out.append(self.occurrence([s, back] if back else [s],
                                           f"{s.robot} {s.attributes.get('sensor')} stopped publishing at "
                                           f"{s.at:%H:%M:%S} ({how})",
                                           keys=(s.robot or "", str(s.attributes.get("sensor")))))
        return out


class ConnectivityChurn(Detector):
    spec = DetectorSpec(
        "CONNECTIVITY_CHURN", "Robot keeps dropping off and on the network", FaultGroup.D_CONNECTIVITY_INFRA,
        Subsystem.MQTT_LINK, Severity.S3_FUNCTIONAL, ("connectivity events",), ">= 3 offline within 10 min",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        out = []
        offline = self.items(manifest, EvidenceKind.ROBOT_STATE, "offline")
        for robot in {o.robot for o in offline}:
            mine = [o for o in offline if o.robot == robot]
            for k in range(len(mine) - 2):
                if mine[k + 2].at - mine[k].at <= timedelta(minutes=10):
                    out.append(self.occurrence(mine, f"{robot} went offline {len(mine)} times", keys=(robot or "",)))
                    break
        return out


class ClockJump(Detector):
    spec = DetectorSpec(
        "CLOCK_JUMP", "Robot clock jumped", FaultGroup.D_CONNECTIVITY_INFRA, Subsystem.CLOCK, Severity.S3_FUNCTIONAL,
        ("clock anchors",), "offset change > 30 s",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        out = []
        anchors = self.items(manifest, EvidenceKind.ROBOT_STATE, "clock-anchor")
        for robot in {a.robot for a in anchors}:
            mine = [a for a in anchors if a.robot == robot]
            found = False
            for a, b in zip(mine, mine[1:], strict=False):
                jump = abs(float(b.attributes.get("offset_ms", 0)) - float(a.attributes.get("offset_ms", 0)))
                if jump > 30_000:
                    found = True
                    out.append(self.occurrence([a, b], f"{robot} clock moved {jump / 1000:.0f} s between "
                                                       f"{a.at:%H:%M:%S} and {b.at:%H:%M:%S}", keys=(robot or "",)))
            # A short trip holds one anchor (they come every 60 s): a robot synced by chrony is within a second, so
            # one anchor far off is the jump already (lab 2026-11-25 IOT-03: a single anchor at +45 s, nothing fired).
            far = [a for a in mine if abs(float(a.attributes.get("offset_ms") or 0)) > 30_000]
            if far and not found:
                a = far[0]
                out.append(self.occurrence([a], f"{robot} clock {float(a.attributes['offset_ms']) / 1000:+.0f} s off "
                                                f"the backend's at {a.at:%H:%M:%S} (synchronized="
                                                f"{a.attributes.get('synchronized')})", keys=(robot or "",)))
        return out


class HostRestartMidJob(Detector):
    spec = DetectorSpec(
        "HOST_RESTART_MID_JOB", "Backend restarted while a Job was running", FaultGroup.D_CONNECTIVITY_INFRA,
        Subsystem.BACKEND_HOST, Severity.S3_FUNCTIONAL, ("deployment fingerprint", "Job transitions"),
        "host start while any Job RUNNING",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        out = []
        running: dict[str, object] = {}
        for e in sorted(manifest.items, key=lambda i: i.at):
            if e.kind == EvidenceKind.DOMAIN_EVENT and e.attributes.get("entity") == "JOB":
                if e.attributes.get("status") == "RUNNING":
                    running[str(e.attributes.get("id"))] = e
                else:
                    running.pop(str(e.attributes.get("id")), None)
            if e.kind == EvidenceKind.CONFIG and e.attributes.get("event") == "host-started" and running:
                out.append(self.occurrence([*running.values(), e], f"Host restarted with {len(running)} running Job(s)",  # type: ignore[list-item]
                                           keys=(e.id,)))
        return out


class StaleCommandResult(Detector):
    spec = DetectorSpec(
        "STALE_COMMAND_RESULT", "A robot result arrived for a command already cancelled or superseded",
        FaultGroup.D_CONNECTIVITY_INFRA, Subsystem.MQTT_LINK, Severity.S3_FUNCTIONAL, ("command lifecycle",),
        "RESULT after CANCEL/superseded for the same command",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        cancelled: dict[str, object] = {}
        results: dict[str, object] = {}
        out = []
        for c in self.items(manifest, EvidenceKind.COMMAND):
            cid = str(c.attributes.get("command_id"))
            # A late CANCELED is the robot answering the Host's own cancel (sent after a timeout): expected.
            if c.attributes.get("status") == "STALE_RESULT" and c.attributes.get("outcome") != "CANCELED":
                # The Host records a late result that contradicts how the command already ended (real data). Say
                # what it contradicts: the AI read a bare "late result" as an MQTT problem (lab 2026-11-25 OPS-04).
                first = results.get(cid)
                if first is not None:
                    fo = first.attributes.get("outcome")  # type: ignore[attr-defined]
                    lag = (c.at - first.at).total_seconds()  # type: ignore[attr-defined]
                    text = (f"{c.robot} sent a SECOND result {c.attributes.get('outcome')} for command {cid[:8]} "
                            f"{lag:.1f} s after its result {fo} had already ended it: the robot reported two "
                            f"contradicting outcomes for one command (the Host kept the first)")
                    ev = [first, c]
                else:
                    text = f"{c.robot} reported {c.attributes.get('outcome')} for command {cid[:8]} after it had already ended"
                    ev = [c]
                out.append(self.occurrence(ev, text, keys=(cid,)))  # type: ignore[arg-type]
                continue
            if c.attributes.get("status") == "RESULT":
                results.setdefault(cid, c)
            if c.attributes.get("status") in ("CANCELED", "SUPERSEDED"):
                cancelled[cid] = c
            elif c.attributes.get("status") == "RESULT" and cid in cancelled and c.attributes.get("outcome") == "SUCCEEDED":
                out.append(self.occurrence([cancelled[cid], c], f"command {cid[:8]} reported SUCCEEDED after it was "  # type: ignore[list-item]
                                                               f"cancelled", keys=(cid,)))
        return out


class WrongContainerScan(Detector):
    spec = DetectorSpec(
        "WRONG_CONTAINER_SCAN", "Staff scanned a container that is not the expected one", FaultGroup.E_HUMAN_OPERATIONS,
        Subsystem.STAFF_HANDOVER, Severity.S2_BUSINESS, ("handover scans",), "scanned != expected",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        return [self.occurrence([s], f"expected {s.attributes.get('expected')}, scanned {s.attributes.get('scanned')}",
                                keys=(s.id,))
                for s in self.items(manifest, EvidenceKind.HUMAN_ACTION, "scan")
                if s.attributes.get("expected") and s.attributes.get("scanned") != s.attributes.get("expected")]


class HandoverOverdue(Detector):
    spec = DetectorSpec(
        "HANDOVER_OVERDUE", "Nobody completed the handover in time", FaultGroup.E_HUMAN_OPERATIONS,
        Subsystem.STAFF_HANDOVER, Severity.S3_FUNCTIONAL, ("handover offers",), "past work deadline, no re-offer",
        ("a handover still inside its deadline is a normal wait",),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        return [self.occurrence([h], f"handover at {h.attributes.get('endpoint')} overdue "
                                     f"{h.attributes.get('overdue_s')} s", keys=(h.subject or h.id,))
                for h in self.items(manifest, EvidenceKind.HUMAN_ACTION, "handover-overdue")]



class HumanStepWaitingTooLong(Detector):
    """Real data (Recorder): a confirm step stays WAITING; nobody comes to scan/confirm."""

    spec = DetectorSpec(
        "HUMAN_STEP_WAITING_TOO_LONG", "A staff confirmation step waits far too long", FaultGroup.E_HUMAN_OPERATIONS,
        Subsystem.STAFF_HANDOVER, Severity.S3_FUNCTIONAL, ("job.step-status-changed",),
        "HUMAN_INTERACTION step WAITING >= 180 s (until its next status or the end of the window)",
        ("a step completed within 180 s is a normal handover",),
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        by_step: dict[str, list] = {}
        for e in self.items(manifest, EvidenceKind.DOMAIN_EVENT):
            a = e.attributes
            if a.get("entity") == "STEP" and a.get("step_type") == "HUMAN_INTERACTION" and a.get("id"):
                by_step.setdefault(str(a["id"]), []).append(e)
        out = []
        for step, items in by_step.items():
            for run, start, end in held_state(items, lambda i: i.attributes.get("status") == "WAITING",
                                              manifest.window_to, timedelta(seconds=180)):
                first = run[0]
                after = next((i for i in items if i.at >= end), None)
                out.append(self.occurrence(
                    run + ([after] if after else []),
                    f"{first.subject} {first.attributes.get('step') or first.attributes.get('step_key')} waited for staff "
                    f"{int((end - start).total_seconds())} s (then {after.attributes.get('status') if after else 'still waiting'})",
                    subjects=[first.subject], keys=(step,), span=(start, end)))
        return out


class RobotOfflineDuringTrip(Detector):
    spec = DetectorSpec(
        "ROBOT_OFFLINE_DURING_TRIP", "A robot lost its connection during a trip", FaultGroup.D_CONNECTIVITY_INFRA,
        Subsystem.MQTT_LINK, Severity.S2_BUSINESS, ("robot.connectivity-changed",), "offline >= 20 s inside a trip",
    )

    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]:
        out = []
        states = [i for i in manifest.items if i.kind == EvidenceKind.ROBOT_STATE
                  and i.attributes.get("event") in ("offline", "online")]
        trips = [i for i in manifest.items if i.kind == EvidenceKind.TRAJECTORY and i.attributes.get("event") == "run"]
        for robot in sorted({i.robot for i in states if i.robot}):
            mine = [i for i in states if i.robot == robot]
            # Only inside a recorded trip; three or more drops are CONNECTIVITY_CHURN's business.
            if len([i for i in mine if i.attributes.get("event") == "offline"]) >= 3:
                continue
            first_trip = min((t.at for t in trips if t.robot == robot), default=None)
            mine = [i for i in mine if first_trip is not None and i.at >= first_trip]
            for run, start, end in held_state(mine, lambda i: i.attributes.get("event") == "offline",
                                              manifest.window_to, timedelta(seconds=20)):
                back = next((i for i in mine if i.at >= end and i.attributes.get("event") == "online"), None)
                out.append(self.occurrence(run + ([back] if back else []),
                                           f"{robot} offline {int((end - start).total_seconds())} s during its trip"
                                           f"{'' if back else ' (not back before the window ended)'}",
                                           robots=[robot], keys=(robot,), span=(start, end)))
        return out


DETECTORS: list[Detector] = [
    MapFingerprintMismatch(), WorkflowConfigStaleMap(), SensorStale(), ConnectivityChurn(), ClockJump(),
    HostRestartMidJob(), StaleCommandResult(), WrongContainerScan(), HandoverOverdue(),
    HumanStepWaitingTooLong(), RobotOfflineDuringTrip(),
]
