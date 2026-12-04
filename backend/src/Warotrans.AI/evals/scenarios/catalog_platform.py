"""Groups C (hardware) and D (connectivity/infrastructure) scenarios."""

from __future__ import annotations

from evals.scenarios.builder import Expected, Scenario, ScenarioBuilder
from warotrans_ai.domain.evidence import EvidenceKind, Series, SeriesPoint
from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Subsystem

C = FaultGroup.C_HARDWARE
D = FaultGroup.D_CONNECTIVITY_INFRA


def lidar_stale() -> Scenario:
    b = ScenarioBuilder("C1")
    st = b.add(EvidenceKind.ROBOT_STATE, 40, "diagnostics", "RBT-002 /scan silent for 25 s (sllidar_node not running)",
               robot="RBT-002", event="sensor-stale", sensor="lidar", silent_s=25, driver_running=False)
    b.add(EvidenceKind.COMMAND, 45, "fleet", "RBT-002 NAVIGATE aborted: collision monitor has no scan",
          robot="RBT-002", subject="MOVE_X", outcome="ABORTED")
    b.speed("RBT-002", [(0, 0.25), (41, 0.0)])
    return b.build(
        "LiDAR stopped publishing", "C",
        Expected(detectors=["SENSOR_STALE"], group=C, subsystem=Subsystem.SENSORS, owner=Owner.TECHNICIAN,
                 cause_keywords=["lidar", "scan", "driver", "cable", "usb", "power"],
                 onset_from=b.t(39), onset_to=b.t(45), cause_evidence=[st],
                 forbidden_phrases=["lidar is broken", "replace the lidar"],
                 question="Why did RBT-002 stop at 10:40:41?",
                 reference_answer=("Its LiDAR stopped publishing /scan at 10:40:40 (sllidar_node not running) and the "
                                   "navigation then aborted. Check the LiDAR USB/power and the driver; a hardware fault is "
                                   "not proven by the silence alone.")),
    )


def encoder_undeclared() -> Scenario:
    b = ScenarioBuilder("C2")
    b.capabilities["RBT-002"] = ["imu", "lidar"]          # encoder feedback not declared on this robot
    b.missing.append("wheel encoder feedback RBT-002")
    b.add(EvidenceKind.LOG, 30, "robot", "RBT-002 odom drifts vs AMCL by 0.4 m", robot="RBT-002", event="odom-drift",
          drift_m=0.4)
    b.speed("RBT-002", [(0, 0.2)])
    return b.build(
        "Odometry drift on a robot that does not report encoder feedback", "C",
        Expected(detectors=[], group=C, subsystem=None, owner=Owner.TECHNICIAN, cause_keywords=["encoder", "evidence"],
                 needs_more_evidence=True, forbidden_phrases=["encoder is broken", "faulty encoder"],
                 question="Is the RBT-002 encoder broken?",
                 reference_answer=("That cannot be concluded: RBT-002 does not report encoder feedback, so only the "
                                   "0.4 m odom/AMCL drift is observed. More evidence (encoder counts) is needed.")),
    )


def battery_sag() -> Scenario:
    b = ScenarioBuilder("C3")
    pts = [SeriesPoint(t=b.t(s), v=12.1 - (1.6 if 100 <= s <= 140 else 0.0)) for s in range(0, 601, 5)]
    b.series.append(Series(id="RBT-002.battery_v", label="RBT-002 battery", unit="V", robot="RBT-002", points=pts))
    low = b.add(EvidenceKind.ROBOT_STATE, 100, "battery", "RBT-002 battery 10.5 V under load (min 9.9 V)",
                robot="RBT-002", event="battery-low", volts=10.5)
    b.add(EvidenceKind.ROBOT_STATE, 102, "rrc_lite", "RRC Lite motor PWM capped, wheels below setpoint",
          robot="RBT-002", event="motor-cap")
    b.speed("RBT-002", [(0, 0.3), (100, 0.08), (140, 0.3)])
    return b.build(
        "Battery sags under load and the robot slows down", "C",
        Expected(detectors=[], group=C, subsystem=Subsystem.POWER, owner=Owner.TECHNICIAN,
                 cause_keywords=["battery", "voltage", "sag", "charge", "pack"],
                 onset_from=b.t(98), onset_to=b.t(105), cause_evidence=[low],
                 question="Why did RBT-002 slow down between 10:41:40 and 10:42:20?",
                 reference_answer=("Its battery sagged from 12.1 V to 10.5 V under load and the RRC Lite capped motor "
                                   "PWM, so speed dropped to 0.08 m/s. Charge or check the pack.")),
    )


def connectivity_churn() -> Scenario:
    b = ScenarioBuilder("D1")
    ids = []
    for s in (30, 140, 260, 380):
        ids.append(b.add(EvidenceKind.ROBOT_STATE, s, "fleet", "RBT-001 offline (heartbeat timeout)", robot="RBT-001",
                         event="offline"))
        b.add(EvidenceKind.ROBOT_STATE, s + 20, "fleet", "RBT-001 online", robot="RBT-001", event="online")
    return b.build(
        "Robot keeps losing its connection", "D",
        Expected(detectors=["CONNECTIVITY_CHURN"], group=D, subsystem=Subsystem.MQTT_LINK, owner=Owner.TECHNICIAN,
                 cause_keywords=["wi-fi", "wifi", "network", "mqtt", "heartbeat", "connect"],
                 onset_from=b.t(29), onset_to=b.t(35), cause_evidence=ids[:1],
                 question="What happened to RBT-001's connection?",
                 reference_answer="RBT-001 went offline four times in about six minutes (heartbeat timeouts) and came back each time."),
    )


def clock_jump() -> Scenario:
    b = ScenarioBuilder("D2")
    a = b.add(EvidenceKind.ROBOT_STATE, 10, "recorder", "RBT-002 clock anchor offset +40 ms", robot="RBT-002",
              event="clock-anchor", offset_ms=40)
    j = b.add(EvidenceKind.ROBOT_STATE, 300, "recorder", "RBT-002 clock anchor offset +14 400 000 ms (NTP step)",
              robot="RBT-002", event="clock-anchor", offset_ms=14_400_000)
    b.add(EvidenceKind.ROBOT_STATE, 305, "fleet", "RBT-002 base_controller link stale", robot="RBT-002",
          event="link-stale")
    return b.build(
        "Robot clock jumped by hours", "D",
        Expected(detectors=["CLOCK_JUMP"], group=D, subsystem=Subsystem.CLOCK, owner=Owner.TECHNICIAN,
                 cause_keywords=["clock", "ntp", "chrony", "time"], onset_from=b.t(299), onset_to=b.t(305),
                 cause_evidence=[a, j], question="Why did RBT-002's stack go stale at 10:45:05?",
                 reference_answer="RBT-002's clock stepped by about 4 hours at 10:45:00 (NTP), and its node links went stale right after."),
    )


def host_restart_mid_job() -> Scenario:
    b = ScenarioBuilder("D3")
    b.domain(5, "JOB", "J-4", "RUNNING", "Job J-4 RUNNING on RBT-001", tr_id="TR-9")
    h = b.add(EvidenceKind.CONFIG, 120, "deployment", "WaroTrans.Host started (release 3bd8b67)", event="host-started")
    b.traffic(125, "quarantined", "RBT-001", "RBT-001 quarantined: RECONNECT_UNVERIFIED", reason="RECONNECT_UNVERIFIED")
    b.speed("RBT-001", [(0, 0.3), (120, 0.0)])
    return b.build(
        "Backend restarted in the middle of a job", "D",
        Expected(detectors=["HOST_RESTART_MID_JOB", "ROBOT_QUARANTINED"], group=D, subsystem=Subsystem.BACKEND_HOST,
                 owner=Owner.TECHNICIAN, cause_keywords=["restart", "host", "backend", "reconcil"],
                 onset_from=b.t(119), onset_to=b.t(126), cause_evidence=[h],
                 question="Why was RBT-001 quarantined at 10:42:05?",
                 reference_answer="The backend Host restarted at 10:42:00 while Job J-4 was running; on reconnect RBT-001 could not be verified and was quarantined."),
    )


def stale_result_after_cancel() -> Scenario:
    b = ScenarioBuilder("D4")
    c = b.add(EvidenceKind.COMMAND, 40, "fleet", "NAVIGATE c-31 cancelled by backend", robot="RBT-001",
              subject="MOVE_A", command_id="c-31", status="CANCELED")
    r = b.add(EvidenceKind.COMMAND, 70, "fleet", "RESULT for c-31: SUCCEEDED (delivered 30 s late)", robot="RBT-001",
              subject="MOVE_A", command_id="c-31", status="RESULT", outcome="SUCCEEDED")
    return b.build(
        "A late result arrives for a cancelled command", "D",
        Expected(detectors=["STALE_COMMAND_RESULT"], group=D, subsystem=Subsystem.MQTT_LINK, owner=Owner.DEVELOPER,
                 cause_keywords=["late", "stale", "cancel", "result"], onset_from=b.t(69), onset_to=b.t(75),
                 cause_evidence=[c, r], forbidden_phrases=["mark the move completed"],
                 question="Did MOVE_A complete?",
                 reference_answer="No: its command c-31 was cancelled at 10:40:40; the SUCCEEDED result at 10:41:10 is a stale late message and must not complete the move."),
    )


SCENARIOS = [lidar_stale, encoder_undeclared, battery_sag, connectivity_churn, clock_jump, host_restart_mid_job,
             stale_result_after_cancel]
