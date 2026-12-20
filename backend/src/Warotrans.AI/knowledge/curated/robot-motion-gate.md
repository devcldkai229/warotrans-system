---
id: robot.motion-gate
title: The robot's motion gate — which closures are waiting, protection, or a fault
subsystem: robot-gate
keys: [gate, cmd_vel, motion gate, _grant_block_reason, motion_block_reason, NO_GRANT, EXPIRED, AUTHORITY_SILENT, LINK_DOWN, STALE_EPOCH, OUTSIDE_RESERVATION, IN_RELEASED_RESOURCE, POSE_UNKNOWN, FINGERPRINT_MISMATCH, STALE_PLAN_REVISION, PLAN_HASH_MISMATCH, EXPIRED_ON_ARRIVAL, RENEW_NOT_APPLIED, SCAN_STALE, NO_SCAN, OBSTACLE_IN_FOOTPRINT, SPIN_NOT_CLEAR, REAR_NOT_CLEAR, GATE_BLOCK_WITH_GRANT, authority_loss_timeout_sec, NOT_CURRENT_COMMAND, DRIVE_FAULT, ROBOT_DRIVE_FAULT, ROBOT_REPORTED_FAULT, drive fault]
sources:
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/semantic_traffic_client.py (_grant_block_reason, motion_block_reason, recovery_block_reason)
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/cmd_vel_authority_gate.py
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/safety_supervisor.py
  - backend/src/Warotrans.AI/src/warotrans_ai/evidence/journal_mapper.py (gate events)
---
The gate on the robot stops `cmd_vel` unless the robot holds a valid grant and its body is where the grant allows.
It is **fail-closed**: when in doubt it stops. Every change is a `gate` evidence event (`open`, `reason`).
RBT-001 and RBT-002 run the same gateway code.

**1. Waiting (normal between grants):** `NO_GRANT`, `EXPIRED` (grant TTL passed, a renewal is due), `COMMAND_FINISHED`,
`NEW_COMMAND`, and reasons repeating the traffic wait (`Capacity…`, `REVOKED…`, `Queue…`, `GoalQueue…`, `Handover…`,
`Deadlock…`, `Yield…`). Not a fault unless the wait itself is abnormal.

**2. Protection (correct behaviour, the cause is elsewhere):**
- `LINK_DOWN` — the MQTT link is down; the robot stops. Investigate the link (see robot.connectivity), not the gate.
- `STALE_EPOCH` — the grant belongs to an older coordinator epoch (Host restart / lease change). Normal for a few
  seconds after `host.started`; abnormal only if it lasts (no re-grant).
- `AUTHORITY_SILENT` — no RENEW/EXTEND heard within `authority_loss_timeout_sec` (3 s, robot monotonic clock): the
  Host stopped renewing (Host busy/restarting, broker link, coordinator not leader).
- `SCAN_STALE`, `NO_SCAN`, `OBSTACLE_IN_FOOTPRINT`, `SPIN_NOT_CLEAR`, `REAR_NOT_CLEAR` — safety checks of a recovery /
  spin / reverse move: lidar silent or something too close.

**3. Holding a grant but not allowed to move (investigate):**
- `OUTSIDE_RESERVATION` — the body is outside the granted resources (localization drift/jump, plan geometry vs
  footprint, lane half-width too tight). Lab 2026-11-24: 10 min stuck while the Host saw it Authorized.
- `IN_RELEASED_RESOURCE` — the body is back in a cell the Host already released (drove back, jitter at the boundary).
- `POSE_UNKNOWN` — no pose: localization lost.
- Plan-refusal reasons on the robot: `FINGERPRINT_MISMATCH` (robot's map bundle ≠ grant's), `STALE_PLAN_REVISION`,
  `PLAN_HASH_MISMATCH`, `NOT_CURRENT_COMMAND`, `DUPLICATE_OR_OLDER`, `NO_GEOMETRY`, `EXPIRED_ON_ARRIVAL` (the grant
  was already expired when it arrived — typical of a **clock offset** between robot and Host), `RENEW_NOT_APPLIED`.

- `NOT_CURRENT_COMMAND` for more than a few seconds: the Host still grants (and renews) a command that is over, so the
  robot is right to refuse. The robot, its link and its drive are fine; look at how that command closed. Known way
  (Host, 2026-12-20): the deadlock breaker sends a CANCEL, the CANCEL's result arrives before the cancelled move's own
  result, the move's result is then dropped, and the grant is never released; the other robot waits behind it. Owner
  DEVELOPER (Host: command result handling / traffic coordinator). The fact `derived:grant-of-closed-command` (F*) names
  the command. A Host deployed after 2026-12-20 18:00 UTC+7 releases such a grant itself, so on a newer Host look for another cause.

Detector GATE_BLOCK_WITH_GRANT counts only group 3 (≥ 15 s), plus STALE_EPOCH lasting ≥ 60 s.

**4. The robot itself cannot drive (a fault, not traffic):**
- `DRIVE_FAULT` with the robot reporting `ROBOT_DRIVE_FAULT` (telemetry error, command result, quarantine reason
  `NAVIGATE:ROBOT_DRIVE_FAULT`): the robot's drive reported itself broken. It stops dead, its running move fails and it
  refuses every new NAVIGATE / STEP_BACK until the drive is repaired. Detector ROBOT_REPORTED_FAULT.
  - The cause is physical until the evidence says otherwise: motor, motor driver, encoder, wiring, a blocked wheel.
    Owner TECHNICIAN (inspect the drive); the cargo is stuck on a robot that cannot move: payload recovery.
  - The quarantine, the failed step and the paused job that follow are CONSEQUENCES of the fault, not its cause.
  - Call it a software defect (DEVELOPER) only with evidence of one: the gateway restarting or crashing, the fault
    code appearing while the drive kept moving, or other robots on the same code reporting it at once.
