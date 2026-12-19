---
id: robot.navigation
title: NAVIGATE / MOVE execution — command lifecycle, Nav2 aborts, retries, NAVIGATION_BLOCKED / FAILED
subsystem: navigation
keys: [nav2.goal.canceled, nav2.cancel.requested, HoldReplan, REPLAN, system.overload, CPU, NAVIGATE, MOVE, Nav2, nav2.goal, abort, NAVIGATION_FAILED, NAVIGATION_BLOCKED, NAVIGATION_CANCELED, traffic_robot_unavailable, MOVE_STUCK, NAV_ABORT_LOOP, ACK_TIMEOUT, RESULT_TIMEOUT, SENT, ACKED, RUNNING, COMPLETED, FAILED, CANCELED, TIMEOUT, ABORTED, REJECTED, max_traffic_retries, obstacle_retries, NavigationBlockedAutoResume, MaxResumes]
sources:
  - backend/src/Modules/Fleet/Entities/RobotCommand.cs
  - backend/src/Modules/Fleet/Services/RobotCommandTimeoutMonitorHostedService.cs
  - backend/src/Modules/WorkflowExecution/Services/NavigationBlockedAutoResumeHostedService.cs
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/move_command_handler.py
---
**Command lifecycle (Host, `RobotCommandStatus`):** SENT → ACKED → RUNNING → COMPLETED | FAILED | CANCELED |
TIMEOUT | ABORTED | REJECTED. No ACK within the ACK timeout → `ACK_TIMEOUT`; no RESULT within the command's timeout
(+30 s grace) → `RESULT_TIMEOUT`. Time spent waiting behind traffic (behind a healthy robot) or while the Host's
broker link is down does **not** count against the RESULT deadline. Robot offline → `ROBOT_OFFLINE`; gateway restart
→ `ROBOT_RESTARTED`.

**On the robot (move_command_handler).** The gateway sends the goal to Nav2 and follows it:
- Nav2 aborts because traffic held the robot → re-send, up to `max_traffic_retries` (30); behind a healthy robot no cap.
- Obstacle in the way → waits, then replans (`obstacle_retries`).
- The goal Nav2 really got is in `nav2.goal.*` evidence. A goal far from the step's endpoint (or outside the map, e.g.
  (-500,-500)) means a **wrong goal**, not a flaky planner.
- **CANCELED is not ABORTED.** `nav2.goal.canceled` means a client (the robot's own gateway) told Nav2 to stop.
  `Failed to get result for follow_path in node halt!` (bt_navigator, ERROR) and `[ActionServer] Aborting handle`
  (controller_server) are what Nav2 prints while it obeys, not a fault. The gateway's reason is in
  `nav2.cancel.requested` (or the line `[Nav2CancelRequested] … reason=…` of the black box): REPLAN = designed, the
  robot was held about 6 s (`[HoldReplan] … held 6s; asking Nav2 for a new path`, at most 20 times) or its arrival
  heading changed, and it sends the same command's goal again; BACKEND = the Host; TIMEOUT; GRANT_LOSS; CORRIDOR;
  OBSTACLE; DRIVE_FAULT. Ask what held the robot before the cancel: the gate's reason (OUTSIDE_RESERVATION, a late
  authority), the grants, the Pi's load.
- Repeated aborts of the same goal = NAV_ABORT_LOOP. Check: goal geometry, costmap/keep-out at the goal, localization,
  and the Pi's load (RBT-002 once aborted in 0.3 s at load 14, lab V032 2026-12-02): `system.overload` /
  `system.load-normal` events and the load on each clock anchor, recorded since 2026-12-19. On older trips without
  them, load goes to unknowns, unless several nodes were late at once (below).
- **Several different nodes late at once** — EKF `Failed to meet update rate! Took 0.04 s`, controller
  `missed its desired rate`, an authority gate closing for tens of ms because the authority was late — share the CPU of
  the Pi. Suspect overload before a fault of each node. An overloaded Pi can also lose localization for a moment; that
  is then another effect, not the cause.

**Results that pause a Job:**
- `NAVIGATION_BLOCKED` — the MOVE made no progress for 60 s (often: another robot stood near the way). Auto-resumed
  after a delay while the robot is online and localized (`WorkflowExecution:NavigationBlockedAutoResume`, RealRobot
  MaxResumes 20).
- `NAVIGATION_FAILED` — Nav2 gave up at once; auto-resumed at most 3 times.
- `traffic_robot_unavailable` / `POSE_UNCERTAIN` — traffic could not track the robot; resumed once localized.
These are self-resolving pauses: a recovery case opens only after 600 s.

**MOVE frozen** (EXECUTING, robot not moving, no progress, then a timeout): detector MOVE_STUCK. Look at the gate
reason, the grant, localization and whether Nav2 still had a goal. The failure that finally ends a frozen move does
not explain the freeze itself.
