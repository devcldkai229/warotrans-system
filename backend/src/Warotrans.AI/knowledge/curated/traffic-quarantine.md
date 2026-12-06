---
id: traffic.quarantine
title: Traffic quarantine — why a robot is quarantined and how it is lifted
subsystem: traffic
keys: [quarantine, quarantined, Quarantined, QuarantinedPeer, OFFLINE, LOCALIZATION_LOSS, RECONNECT_UNVERIFIED, SEED_CONFLICT, POSE_UNCERTAIN, EXIT_UNCERTAIN, RECONCILE_CONFLICT, RECONCILE_IN_MOTION, RECONCILE_LOCALIZATION, RECONCILE_UNCERTAIN, CANCEL_WHILE_OCCUPIED, BLOCKED, AUTHORITY_REFUSED, recover-online, recover-loc, op-release, reconcile, reconcile-semantic, reconcile-robot, mark-online-unverified, mark-online-keep, semantic-reject-quarantined, ROBOT_QUARANTINED]
sources:
  - backend/src/Modules/Fleet/Traffic/TrafficState.cs (Quarantine, MarkOnline*, RecoverLocalization, OperatorRelease, Reconcile*)
  - backend/src/Modules/Fleet/Traffic/TrafficDecision.cs
---
**What quarantine is.** `Quarantine(robot, reason)` puts the robot in phase `Quarantined`; other robots that need its
space see waiting reason `QuarantinedPeer`. **Its occupancy stays held** (no auto-release): the coordinator does not
know where the robot really is, so it keeps its cells/zones blocked. Its plans are refused
(`semantic-reject-quarantined`). For reasons other than OFFLINE and LOCALIZATION_LOSS the authority is revoked at once.
Evidence: traffic.decision kind `quarantined`, code `quarantine`, detail = reason.

**Reasons** (generated cards `traffic.quarantine.*` show each site):
- `OFFLINE` — heartbeat and telemetry silent past `Mqtt:HeartbeatTimeoutSeconds` (5 s). A symptom of a link/process
  problem, not a cause by itself.
- `LOCALIZATION_LOSS` — pose lost while moving. Recovers in place when the pose comes back while the authority is
  still held (`recover-loc`).
- `RECONNECT_UNVERIFIED` — the robot came back online but its pose could not be verified against the cells it holds
  (`mark-online-unverified`). Needs a verified pose / reconcile.
- `SEED_CONFLICT` — on seeding occupancy (Host start, robot joining) its pose overlaps cells already held by another.
- `POSE_UNCERTAIN`, `EXIT_UNCERTAIN`, `RECONCILE_*` — the coordinator could not prove where the body is.
- `BLOCKED:<reason>` — marked blocked; `BLOCKED:AUTHORITY_REFUSED…` = the robot refused its grant (clock off, wrong
  map bundle); a heartbeat does not fix it, an operator does.
- `CANCEL_WHILE_OCCUPIED`, `NAVIGATE…` — command cancelled/failed while it occupied resources.

**How it ends (there is NO "quarantine-lifted" event).** The first of:
`recover-online` (verified heartbeat; OFFLINE/NAVIGATE/CANCEL/soft faults), `recover-loc` (LOCALIZATION_LOSS with the
pose back), `op-release` (an operator released the robot), `reconcile:ok` / `reconcile-semantic:ok` (reconcile
succeeded), `reconcile-robot:…:released` (robot reconcile released cells). A traffic snapshot of the robot in another
phase also shows it ended. Before 2026-12-05 the reconcile codes did not reach the evidence; an old journal may
therefore show a quarantine that "never ended".
`mark-online-keep` = still quarantined on purpose (pose/authority reasons need telemetry evidence or an operator).

**Interpretation.** Quarantine is the coordinator *protecting* the floor: correct behaviour given its input. The
investigation question is the input: why the robot went offline / lost localization / overlapped — and, if it lasts,
why nothing lifted it (robot still offline? pose still unverified? nobody reconciled?).
