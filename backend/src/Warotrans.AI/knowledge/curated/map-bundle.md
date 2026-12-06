---
id: map.bundle
title: Map versions, semantic bundles and fingerprints
subsystem: map
keys: [map bundle, fingerprint, FINGERPRINT_MISMATCH, semantic-reject-fingerprint, MAP_FINGERPRINT_MISMATCH, map.published, SemanticMapDirectory, traffic_zones.json, keepout, keepout_planning.pgm, map_one, MAP-ONE, V032, bind-semantic, bind-refused, SEMANTIC_POLICY_UNBOUND]
sources:
  - backend/src/Modules/Fleet/Traffic/SemanticReservation.cs
  - backend/src/Modules/Fleet/Traffic/TrafficState.cs (semantic-reject-fingerprint, bind-*)
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/semantic_traffic_client.py
---
- A **map version** is published in the Host (`map.published`). The robots and the Host's traffic coordinator use a
  **semantic bundle** of that map: map.pgm/yaml, lanes, `traffic_zones.json`, keep-out masks. The Host reads it from
  `Traffic:SemanticMapDirectory` (RealRobot: `map_one_v032`); each robot has its own copy deployed on its Pi.
- Each bundle has a **fingerprint**. A robot's traffic_plan carries its fingerprint; if it differs from the Host's the
  plan is refused `semantic-reject-fingerprint` (detail `robot=<fp> host=<fp>`), and on the robot a grant for another
  bundle is refused `FINGERPRINT_MISMATCH`. The robot cannot move under traffic at all.
- **Cause is almost always deployment**: the robot runs an older/newer bundle than the Host (a new map was published but
  not deployed to the Pi, or the Host points at another directory). The Host does **not** check which map a robot runs
  before dispatching it (seen 2026-11-15). Fix: deploy the published bundle to the robot (or point the Host at the same
  one), then restart the gateway. Not a traffic-coordinator bug.
- `bind-refused` / `SEMANTIC_POLICY_UNBOUND`: the coordinator could not bind a semantic policy for the map at all.
