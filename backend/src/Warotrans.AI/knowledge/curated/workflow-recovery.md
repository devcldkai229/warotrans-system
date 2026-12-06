---
id: workflow.recovery
title: Payload recovery — when a case opens, who does what, escalations
subsystem: workflow
keys: [recovery, payload recovery, JobRecoveryCase, RECOVERY_REQUIRED, AutoOpenOnRobotFaultPauseSeconds, SelfResolvingPauseCodes, SelfResolvingGiveUpSeconds, RequireSourceSecured, SOURCE_SECURED, MaxRecoveryMoveAttempts, INTERVENTION_REQUIRED, EscalateNoRobotAfterSeconds, NO_ROBOT, EscalateNoPointAfterSeconds, NO_POINT, recovery_no_cargo, job.recovery_requested, job.recovery_escalated, job.recovery_assessed, EP-RECOVERY]
sources:
  - backend/src/Modules/WorkflowExecution/Execution/RecoveryOptions.cs
  - backend/src/Modules/WorkflowExecution/Execution/JobExecutionEngine.RecoveryCoordination.cs
  - backend/src/Modules/WorkflowExecution/Execution/JobExecutionEngine.PayloadRecovery.cs
---
- A recovery case is about **cargo on a robot that cannot continue**. Without cargo there is no case
  (`recovery_no_cargo`): the Job goes to another robot.
- **Auto-open:** a Job PAUSED by its robot's fault with cargo opens a case after
  `Recovery:AutoOpenOnRobotFaultPauseSeconds` (60 s). Pauses the system resolves by itself (traffic_robot_unavailable,
  NAVIGATION_BLOCKED, NAVIGATION_FAILED, POSE_UNCERTAIN, ROBOT_OFFLINE, ROBOT_RESTARTED, robot_offline, robot_lost) wait
  600 s first. **Bug fixed 2026-12-05:** before, ROBOT_OFFLINE/ROBOT_RESTARTED were missing from that list, so a robot
  off the network for ~1 minute got a recovery case — a case opened that early on an offline robot in older evidence is
  this bug, not an operator decision.
- **Who:** staff handle the cargo, a technician the failed robot (assesses it and confirms it stands secured —
  `RequireSourceSecured`), the system chooses the rescue robot; Administrators handle exceptions.
- **Escalations:** no robot sent for `EscalateNoRobotAfterSeconds` (120 s) → NO_ROBOT; no free queue/recovery point for
  `EscalateNoPointAfterSeconds` (60 s) → NO_POINT; a recovery MOVE re-sent more than `MaxRecoveryMoveAttempts` (3) →
  INTERVENTION_REQUIRED. The recovery point is the wait/queue point; the failed robot is secured in place.
- Many `job.recovery_*` events trace each step (requested, assessed, decided, escalated, resolved…).
