---
id: traffic.overview
title: How WaroTrans traffic control works (Semantic mode, Zones model)
subsystem: traffic
keys: [Semantic, Zones, grant, grant-semantic, plan-granted, traffic_plan, authority, epoch, RENEW, EXTEND, coordinator lease, RequireCoordinatorLease, AuthorityTtlSec, AuthorityRenewIntervalSec]
sources:
  - backend/src/Modules/Fleet/Traffic/TrafficState.cs
  - backend/src/Modules/Fleet/Traffic/SegmentedTrafficCoordinator.cs
  - backend/src/Modules/Fleet/Traffic/TrafficOptions.cs
  - backend/src/Modules/Fleet/Traffic/TrafficZones.cs
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/semantic_traffic_client.py
  - backend/src/WaroTrans.Host/Properties/launchSettings.json (profile RealRobot)
---
**Who decides motion.** The Host's traffic coordinator (`SegmentedTrafficCoordinator`, a single-writer actor around
`TrafficState`) is the only authority that lets a robot move. The real robots run `Traffic:Mode = Semantic` with
`SemanticResourceModel = Zones` (RealRobot launch profile, 2026-12). Shadow/Active are older modes.

**The loop for one MOVE (NAVIGATE):**
1. The Host sends NAVIGATE (goal endpoint) over MQTT. The robot plans with Nav2 and sends a `traffic_plan`
   (path poses, plan revision, plan hash, map fingerprint) to the Host.
2. The coordinator checks the plan (fingerprint of the map bundle, keep-out, quarantined robots, deadlock risk,
   zones held by others) and answers with a **grant** (log `grant-semantic`, evidence kind `plan-granted`) or a
   **reject** (`semantic-reject-*`, `deadlock-reject-*`, kind `plan-rejected`) or queues it (`semantic-queue`, `wait`).
3. A grant is an *authority*: authority id, epoch, plan revision/hash, the resources (zones, cells) the robot may use,
   and `expiresAt` (`AuthorityTtlSec` 30 s). The Host renews it every `AuthorityRenewIntervalSec` (1.5 s) while the
   robot drives (`renew`, `extend`; these are per-tick lines, not evidence decisions).
4. On the robot, the **motion gate** (`semantic_traffic_client.py`) only lets `cmd_vel` through while the grant is
   valid: link up, epoch current, renewal heard within `authority_loss_timeout_sec` (3 s, robot monotonic clock),
   not expired, body inside the granted resources. Otherwise the gate closes and reports a reason (see card
   robot.motion-gate).
5. When the robot has left a zone, the Host releases it (`zone-chain-left`, `release-unentered`); at the goal the route
   completes (`route-complete`).

**Prefix grant** (`SemanticPrefixGrant = true`): a plan that conflicts is granted *up to the conflict*, so the robot
drives on and stops just before the zone or robot in its way (`WaitBodyGapMeters` 0.10 m on RealRobot) instead of not
moving at all. A robot stopped at the end of a prefix grant is **waiting, not faulty**.

**Coordinator lease and epoch** (`RequireCoordinatorLease = true`): grants wait until this Host holds the lease for the
map and has announced its epoch. After a Host restart the epoch changes; old grants become `STALE_EPOCH` on the robot
and every robot is reconciled (`reconcile`, `seed`). A burst of STALE_EPOCH right after `host.started` is expected.

**What is normal:** short waits (seconds to a few tens of seconds) behind another robot, gate closures with
NO_GRANT / EXPIRED between grants, a revoke followed by a replan. **What is not:** a robot holding a grant while its
gate stays closed for a reason other than waiting (see robot.motion-gate), a wait that never ends while the blocker is
idle, quarantines that are not lifted, the same pair of robots backing off repeatedly (livelock).
