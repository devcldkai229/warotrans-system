---
id: robot.navigation
title: NAVIGATE / MOVE execution — command lifecycle, Nav2 aborts, retries, NAVIGATION_BLOCKED / FAILED
subsystem: navigation
keys: [NAVIGATE, MOVE, Nav2, nav2.goal, abort, NAVIGATION_FAILED, NAVIGATION_BLOCKED, NAVIGATION_CANCELED, traffic_robot_unavailable, MOVE_STUCK, NAV_ABORT_LOOP, ACK_TIMEOUT, RESULT_TIMEOUT, SENT, ACKED, RUNNING, COMPLETED, FAILED, CANCELED, TIMEOUT, ABORTED, REJECTED, max_traffic_retries, obstacle_retries, NavigationBlockedAutoResume, MaxResumes]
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
- Repeated aborts of the same goal = NAV_ABORT_LOOP. Check: goal geometry, costmap/keep-out at the goal, localization,
  and — only as a check to run on the Pi, since load is not recorded — Pi load (RBT-002 once aborted in 0.3 s at load
  14, lab V032 2026-12-02). With no load data, the supported cause of immediate aborts is the robot's Nav2/gateway
  software; load goes to unknowns.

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
