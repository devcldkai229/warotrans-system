---
id: traffic.deadlock
title: Wait-for cycles, deadlock rejects, retreats, STEP_BACK and the deadlock breaker
subsystem: traffic
keys: [DeadlockRisk, deadlock-reject, deadlock-reject-semantic, deadlock-reject-extend, deadlock-retreat, zones-wait-cycle, DeadlockRetreatEndpointCodes, EP-WAIT, STEP_BACK, EscapeManeuverPlanner, DeadlockBreakerHostedService, ResolveDeadlocksAsync, DEADLOCK_LIVELOCK, DEADLOCK_RISK_PERSISTENT, livelock]
sources:
  - backend/src/Modules/Fleet/Traffic/TrafficState.cs
  - backend/src/Modules/WorkflowExecution/Services/DeadlockBreakerHostedService.cs
  - backend/src/Modules/WorkflowExecution/Services/EscapeManeuverPlanner.cs
  - backend/src/Modules/WorkflowExecution/Services/WaitPoints.cs
---
**Detection.** When granting a plan would close a wait-for cycle (A waits for B, B waits for A, possibly through
zones), the coordinator refuses it: `deadlock-reject*` (kind `plan-rejected`), and the robot's waiting reason becomes
`DeadlockRisk`. In the Zones model the cycle is `zones-wait-cycle`.

**Resolution.** The Job engine's deadlock breaker (`ResolveDeadlocksAsync`, own 0.5 s tick since 2026-12-01) makes one
robot give way:
- **retreat**: send it to a wait point (`EP-QUEUE*`, `EP-WAIT`, `EP-RECOVERY`, parking, or
  `Traffic:DeadlockRetreatEndpointCodes`); evidence `deadlock-retreat` with `waited-for=<other>`;
- **STEP_BACK** (escape maneuver): when the two stand too close to pass, back 0.15–0.45 m and turn in place up to
  1.2 rad, choosing a pose that touches no wall/keep-out, keeps 0.04 m from the other body and enters no zone the
  other holds (`EscapeManeuverPlanner`). It may find no safe way out (returns null) — then a person must help.
- Idle robots that stand in the way are made to yield (they move to a wait point).

**Normal vs abnormal.**
- One reject followed by one retreat and both robots continuing: **the system working as designed**.
- The same pair retreating 3+ times within ~3 minutes: **livelock** (detector DEADLOCK_LIVELOCK). Look at the geometry
  (both goals inside one bay? wait point inside the other's path?) and at the retreat targets.
- `DeadlockRisk` held for a minute with no retreat: the breaker did not act (no wait point free? escape found no pose?
  robot offline/quarantined?) (detector DEADLOCK_RISK_PERSISTENT).
- Coordination waits never count against a NAVIGATE's RESULT deadline (`RobotCommandTimeoutMonitorHostedService`), and
  the robot pauses its own timeout while waiting behind traffic.
