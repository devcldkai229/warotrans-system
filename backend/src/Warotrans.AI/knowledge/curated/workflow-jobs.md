---
id: workflow.jobs
title: Transport Requests, Jobs, Steps — statuses, pauses and what moves them
subsystem: workflow
keys: [Transport Request, TR, Job, JobStep, JobStatus, JobStepStatus, CREATED, QUEUED, ASSIGNED, RUNNING, PAUSED, REASSIGNING, RECOVERY_REQUIRED, COMPLETED, FAILED, CANCELLED, PENDING, READY, EXECUTING, WAITING, SKIPPED, job.status-changed, job.step-status-changed, job.paused, job.resumed, job.reassigned, FailureCode, requeued_after_robot_lost, AutoRequeueWithoutCargo, TR_STATUS_INCONSISTENT, CUSTODY_MISMATCH, GOAL_WAIT_LIVELOCK, ONBOARD]
sources:
  - backend/src/Modules/WorkflowExecution/Enums/JobStatus.cs
  - backend/src/Modules/WorkflowExecution/Enums/JobStepStatus.cs
  - backend/src/Modules/WorkflowExecution/Execution/JobExecutionEngine.cs
  - backend/src/Modules/WorkflowExecution/Execution/JobActionPolicy.cs
---
**Structure.** A Transport Request (TR, code like R051226009) is served by one or more Jobs; a Job runs a published
workflow as tasks and steps (MOVE to an endpoint, HUMAN_INTERACTION confirmations, WAIT, inspection, …) on one robot.
Containers ride as JobContainers (status ONBOARD while on the robot). The Evidence Recorder keeps one journal per TR.

**Job status:** CREATED → QUEUED → ASSIGNED → RUNNING → COMPLETED; or PAUSED (with a FailureCode), REASSIGNING (its
robot was lost; another robot may take it), RECOVERY_REQUIRED (a person must recover cargo), FAILED, CANCELLED.
**Step status:** PENDING, READY, EXECUTING, WAITING (goal queue, retreat hold — waiting, not stuck), PAUSED, COMPLETED,
FAILED, CANCELLED, SKIPPED.

**Who pauses a Job and why** (FailureCode):
- the robot's result: NAVIGATION_BLOCKED, NAVIGATION_FAILED, NAVIGATION_CANCELED, ROBOT_OFFLINE, ROBOT_RESTARTED,
  traffic_robot_unavailable, POSE_UNCERTAIN… — `StoppedByRobotFault`;
- a person: operator pause (not a robot fault; never opens a recovery by itself).
A Job stopped by its robot's fault is resumed/reassigned only by an Administrator or by the system's own retries.

**Lost robot without cargo:** the trip goes back to the queue (`requeued_after_robot_lost`) and the current stop's
steps restart on the next robot. **With cargo on board:** payload recovery (see workflow.recovery).

**Consistency rules the AI may check:** every Job terminal but the TR still open after 60 s (TR_STATUS_INCONSISTENT;
a TR in CANCELLING waiting for recovery is fine); a robot AVAILABLE while a container is ONBOARD (CUSTODY_MISMATCH);
a MOVE re-entering WAITING ≥ 10 times over ≥ 60 s without completing (GOAL_WAIT_LIVELOCK).
Do not invent transitions: valid transitions are those in the engine; when unsure say UNKNOWN.
