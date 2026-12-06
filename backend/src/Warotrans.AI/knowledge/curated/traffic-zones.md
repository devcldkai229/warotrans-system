---
id: traffic.zones
title: Traffic zones, queue points and the Zones resource model
subsystem: traffic
keys: [zone, Bay, Transit, Yard, Slot, traffic_zones.json, SemanticZoneLookahead, SemanticZoneRequestMeters, zones-window, zones-route, zones-wait-cycle, zones-stand-off, zones-separate, zones-no-creep, zones-shared-seed, zone-chain-keep, zone-chain-left, HoldPoses, QueueEndpointCodes, EP-QUEUE]
sources:
  - backend/src/Modules/Fleet/Traffic/TrafficZones.cs
  - backend/src/Modules/Fleet/Traffic/TrafficOptions.cs
  - backend/src/Modules/WorkflowExecution/Services/WaitPoints.cs
---
**Zones.** The map bundle carries `traffic_zones.json`, a partition of the floor into zones (resource id `zone:<code>`,
capacity 1):
- **Bay**: a work place with endpoints (shelf bay, INBOUND, OUTBOUND). One robot at a time. Has queue points.
- **Transit**: a corridor or crossing. One robot at a time and **no robot stops in it**. Taken in one piece, through
  to the first zone where the robot may stop, so two robots never meet head-on inside a corridor.
- **Yard**: an open room around stop slots (parking, charger, queue). One robot drives in it at a time.
- **Slot**: a stop slot around one endpoint (parking, charger, queue point, inspection). The robot standing there holds it.
A slot drawn inside a yard owns its own area (precedence slot > bay > transit/yard, smaller first).

**Zones model** (`SemanticResourceModel = Zones`, lab 2026-11-26 on): a robot holds the zone it is in and at most
`SemanticZoneLookahead` (4) zones ahead. A zone ahead is requested only when the body would touch it within
`SemanticZoneRequestMeters` (0.6 m). Cells are only the gate's permit, never a conflict between robots.

**Queue / wait points.** Each zone lists `QueueEndpointCodes` where a robot sent into the zone waits while another
robot is in it; some zones have `HoldPoses` on the lane leading in. `WaitPoints.cs`: every place a robot may stand
aside in (endpoint codes starting `EP-QUEUE`, `EP-WAIT`, `EP-RECOVERY`, or configured) — used to make way while idle,
to back off from a wait-for cycle, to wait while its goal is taken, when parking is full, and for recovery.

**Reading the evidence:**
- A robot waiting at a queue point or a hold pose while another robot works in the bay is **expected**.
- `zones-wait-cycle`: two robots each need a zone the other holds — a deadlock candidate (see traffic.deadlock).
- `zones-stand-off`: the coordinator keeps a robot a stand-off distance from another.
- A robot that stopped *inside a Transit zone* holds it and blocks everyone who needs that corridor: abnormal, look
  for why it stopped (gate reason, Nav2 abort, obstacle, localization).
- Waiting reason `Capacity` with a `blocking_owner` = the robot that holds the zone. If the owner id is not a
  registered robot, the reservation is orphaned/stale (lab 2026-11-25), not traffic from another robot.
