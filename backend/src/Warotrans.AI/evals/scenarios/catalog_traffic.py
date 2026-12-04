"""Group B scenarios: navigation and traffic coordination."""

from __future__ import annotations

from evals.scenarios.builder import Expected, Scenario, ScenarioBuilder
from warotrans_ai.domain.evidence import EvidenceKind
from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Subsystem

B = FaultGroup.B_NAVIGATION_TRAFFIC


def gate_block_start_heading(robot: str = "RBT-001", sid: str = "B1") -> Scenario:
    b = ScenarioBuilder(sid)
    b.domain(5, "STEP", "MOVE_TO_INBOUND", "EXECUTING", f"MOVE to EP-INBOUND started on {robot}", step_type="MOVE",
             timeout_s=360)
    b.add(EvidenceKind.COMMAND, 6, "fleet", f"NAVIGATE_TO_POSE ACKED by {robot}", robot=robot,
          subject="MOVE_TO_INBOUND", command_id="c-1", status="ACKED")
    plan = b.traffic(8, "plan-granted", robot, f"{robot} plan rev 3 granted, 38 points, start yaw -1.57 rad",
                     plan_start_yaw=-1.57, robot_yaw=0.67, granted_points=38)
    gate_ids = []
    for s in range(10, 130, 5):
        gate_ids.append(b.add(EvidenceKind.ROBOT_STATE, s, "robot-gate", f"{robot} gate closed: OUTSIDE_RESERVATION",
                              robot=robot, event="gate", open=False, has_grant=True, reason="OUTSIDE_RESERVATION",
                              pose_yaw=0.67))
    b.snapshots(10, 130, robot, phase="Authorized", waiting_reason="None", in_waits=False, granted_points=38)
    b.speed(robot, [(0, 0.0)])
    b.gate(robot, [(10, 130)])
    b.speed("RBT-002" if robot == "RBT-001" else "RBT-001", [(0, 0.25), (200, 0.0)])
    return b.build(
        "Robot authorized but stopped by its own gate at the start of a plan", "B",
        Expected(detectors=["GATE_BLOCK_WITH_GRANT"], group=B, subsystem=Subsystem.ROBOT_GATE, owner=Owner.DEVELOPER,
                 cause_keywords=["heading", "yaw", "start", "OUTSIDE_RESERVATION", "rectangle", "turn"],
                 onset_from=b.t(9), onset_to=b.t(16), cause_evidence=[plan, gate_ids[0]],
                 question=f"Why does {robot} not move although traffic granted its plan?",
                 reference_answer=(f"{robot} has a grant (38 points) but its gate stays closed with OUTSIDE_RESERVATION "
                                   "from 10:40:10. The plan starts with yaw -1.57 rad while the robot faces 0.67 rad, so "
                                   "the reservation covers a lane rectangle along the path, not the turn on the spot; the "
                                   "turning body leaves the reserved cells and the gate blocks it.")),
    )


def junction_livelock() -> Scenario:
    b = ScenarioBuilder("B2")
    ids = []
    for k, s in enumerate((40, 80, 120, 160)):
        loser, winner = ("RBT-001", "RBT-002") if k % 2 == 0 else ("RBT-002", "RBT-001")
        ids.append(b.traffic(s, "deadlock-retreat", loser, f"{loser} backs off for {winner} at the INBOUND/OUTBOUND "
                                                            f"junction", loser=loser, winner=winner, target=f"spot {k}"))
    b.snapshots(20, 200, "RBT-001", every_s=5, phase="Waiting", waiting_reason="DeadlockRisk", blocking_owner="RBT-002")
    b.speed("RBT-001", [(0, 0.2), (40, 0.05), (200, 0.0)])
    b.speed("RBT-002", [(0, 0.2), (60, 0.05), (200, 0.0)])
    return b.build(
        "Two robots keep stepping aside for each other at a junction", "B",
        Expected(detectors=["DEADLOCK_LIVELOCK"], group=B, subsystem=Subsystem.TRAFFIC_COORDINATOR,
                 owner=Owner.DEVELOPER, cause_keywords=["livelock", "back off", "retreat", "step aside", "replan"],
                 onset_from=b.t(39), onset_to=b.t(45), cause_evidence=ids[:2],
                 question="Why did the two robots never pass each other?",
                 reference_answer=("RBT-001 and RBT-002 backed off for each other four times between 10:40:40 and "
                                   "10:42:40. Each back-off spot was clear of the other robot's path at that moment, but "
                                   "the other robot replanned another way round, so they kept blocking each other: a "
                                   "livelock in the deadlock resolution.")),
    )


def stale_wait_queue() -> Scenario:
    b = ScenarioBuilder("B3")
    b.add(EvidenceKind.COMMAND, 10, "fleet", "CANCEL of RBT-002 return-to-park NAVIGATE", robot="RBT-002",
          command_id="c-park", status="CANCELED")
    idle = b.snapshots(12, 120, "RBT-002", every_s=4, phase="Idle", waiting_reason="None", in_waits=True,
                       blocking_owner="RBT-001")
    risk = b.snapshots(12, 120, "RBT-001", every_s=4, phase="Waiting", waiting_reason="DeadlockRisk",
                       blocking_owner="RBT-002")
    b.speed("RBT-001", [(0, 0.2), (12, 0.0)])
    b.speed("RBT-002", [(0, 0.0)])
    return b.build(
        "Idle robot still queued after its NAVIGATE was cancelled; the other robot refused as a deadlock", "B",
        Expected(detectors=["STALE_WAIT_QUEUE", "DEADLOCK_RISK_PERSISTENT"], group=B,
                 subsystem=Subsystem.TRAFFIC_COORDINATOR, owner=Owner.DEVELOPER,
                 cause_keywords=["cancel", "queue", "stale", "idle", "wait-for", "cycle"],
                 onset_from=b.t(10), onset_to=b.t(16), cause_evidence=[idle[0]],
                 question="Why is RBT-001 refused with DeadlockRisk although RBT-002 is idle?",
                 reference_answer=("RBT-002's return-to-park NAVIGATE was cancelled at 10:40:10 but RBT-002 stayed in the "
                                   "traffic wait queues while idle. Its stale wait makes a fake wait-for cycle with "
                                   "RBT-001, so RBT-001 is refused with DeadlockRisk.")),
    )


def nav_abort_loop() -> Scenario:
    b = ScenarioBuilder("B4")
    b.domain(5, "STEP", "MOVE_TO_SHELF", "EXECUTING", "MOVE to EP-SHELF-C-1 started on RBT-002", step_type="MOVE",
             timeout_s=360)
    b.traffic(7, "plan-granted", "RBT-002", "RBT-002 plan granted, 52 points", granted_points=52)
    aborts = [b.add(EvidenceKind.COMMAND, s, "fleet", "Nav2 aborted the goal (planner failed); gateway re-sends it",
                    robot="RBT-002", subject="MOVE_TO_SHELF", command_id="c-9", outcome="ABORTED",
                    nav2_error="planner failed to find a path")
              for s in (30, 60, 90, 120)]
    b.snapshots(8, 130, "RBT-002", every_s=5, phase="Authorized", waiting_reason="None", in_waits=False)
    b.speed("RBT-002", [(0, 0.0)])
    return b.build(
        "Nav2 keeps aborting although traffic granted the way", "B",
        Expected(detectors=["NAV_ABORT_LOOP"], group=B, subsystem=Subsystem.NAV2, owner=Owner.TECHNICIAN,
                 cause_keywords=["planner", "abort", "path", "costmap", "nav2"],
                 onset_from=b.t(29), onset_to=b.t(35), cause_evidence=[aborts[0]],
                 question="Is RBT-002 waiting for traffic?",
                 reference_answer=("No. RBT-002 holds a traffic grant of 52 points; Nav2 aborted the goal four times "
                                   "because the planner found no path, and the gateway re-sent it each time.")),
    )


def map_fingerprint_mismatch() -> Scenario:
    b = ScenarioBuilder("B5")
    cfg = b.add(EvidenceKind.CONFIG, 3, "deployment", "RBT-001 bundle fingerprint d79e8a27… vs host afab7afb…",
                robot="RBT-001", event="map-fingerprint", robot_fp="d79e8a27aa", host_fp="afab7afb11")
    for s in (10, 20, 30):
        b.traffic(s, "plan-rejected", "RBT-001", "RBT-001 plan rejected: fingerprint mismatch",
                  reason="FINGERPRINT_MISMATCH")
    b.speed("RBT-001", [(0, 0.0)])
    return b.build(
        "Robot runs an older map bundle than the backend", "B",
        Expected(detectors=["MAP_FINGERPRINT_MISMATCH"], group=B, subsystem=Subsystem.MAP_CONFIG,
                 owner=Owner.TECHNICIAN, cause_keywords=["fingerprint", "bundle", "map", "deploy"],
                 onset_from=b.t(0), onset_to=b.t(12), cause_evidence=[cfg],
                 question="Why are RBT-001's plans rejected?",
                 reference_answer=("RBT-001 runs map bundle d79e8a27… while the backend uses afab7afb…; plans are "
                                   "rejected for fingerprint mismatch. Deploy the published bundle to the robot.")),
    )


def quarantined_robot() -> Scenario:
    b = ScenarioBuilder("B6")
    q = b.traffic(15, "quarantined", "RBT-002", "RBT-002 quarantined: SEED_CONFLICT (its spot is held by RBT-001)",
                  reason="SEED_CONFLICT")
    b.snapshots(15, 150, "RBT-002", every_s=5, phase="Quarantined", waiting_reason="QuarantinedPeer")
    b.speed("RBT-002", [(0, 0.0)])
    return b.build(
        "Robot quarantined by traffic and invisible to other robots", "B",
        Expected(detectors=["ROBOT_QUARANTINED"], group=B, subsystem=Subsystem.TRAFFIC_COORDINATOR,
                 owner=Owner.TECHNICIAN, cause_keywords=["seed", "quarantine", "conflict", "localiz"],
                 onset_from=b.t(14), onset_to=b.t(20), cause_evidence=[q],
                 question="Why can RBT-002 not start its move?",
                 reference_answer=("Traffic quarantined RBT-002 at 10:40:15 with SEED_CONFLICT: the cells under its "
                                   "pose were already held by RBT-001. It needs a verified pose / reconcile.")),
    )


SCENARIOS = [gate_block_start_heading, junction_livelock, stale_wait_queue, nav_abort_loop, map_fingerprint_mismatch,
             quarantined_robot, lambda: gate_block_start_heading("RBT-002", "B1b")]
