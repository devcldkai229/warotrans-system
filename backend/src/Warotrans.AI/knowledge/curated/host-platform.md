---
id: host.platform
title: Host restarts, stale command results, coordinator lease
subsystem: backend-host
keys: [host.started, HOST_RESTART_MID_JOB, STALE_COMMAND_RESULT, superseded, late result, CANCELED, coordinator-open, coordinator-closed, lease, epoch, seed, seed-online, reconcile, PersistentSession, outbox]
sources:
  - backend/src/Modules/Fleet/Traffic/TrafficCoordinatorLeaseHostedService.cs
  - backend/src/Modules/Fleet/Traffic/TrafficState.cs (seed, reconcile)
  - backend/src/WaroTrans.BuildingBlocks/Options/InfrastructureOptions.cs (MqttOptions)
---
**Host restart** (`host.started`, detector HOST_RESTART_MID_JOB): the coordinator state is in memory. After a restart
the Host re-acquires the lease (`coordinator-open`), announces a new epoch, seeds occupancy from each robot's pose
(`seed`, `seed-online`; overlaps → SEED_CONFLICT quarantine) and reconciles robots. Robots see STALE_EPOCH until
re-granted. Traffic decisions held in memory before the restart are lost (only those already sent to the Recorder
remain). A Job RUNNING across a restart may pause or resume; check what the engine did after `host.started`.
With `Mqtt:PersistentSession` the broker keeps robot uplinks (ACKs, RESULTs) for the Host while it is down; without it
(local mosquitto default) RESULTs sent during the outage are lost and the step waits until its RESULT timeout.

**Stale command results** (STALE_COMMAND_RESULT): a RESULT that arrives for a command the Host already cancelled or
replaced. Usually a race (the robot finished/aborted while the cancel was in flight) — harmless if the Host ignored it.
A CANCELED result answering the Host's own cancel is **not** stale. It matters only if a late result changed a newer
step's state (then it is a correlation bug: command id / sequence not checked).
