---
id: robot.clock-sensors
title: Robot clock offset and sensor staleness
subsystem: robot
keys: [clock.anchor, offsetMs, errorBoundMs, synchronized, CLOCK_JUMP, chrony, EXPIRED_ON_ARRIVAL, sensor.stale, sensor.recovered, SENSOR_STALE, lidar, scan, camera, SCAN_STALE, NO_SCAN, camera.error]
sources:
  - warotrans/ros2_ws/src/warotrans_evidence_agent
  - backend/src/Warotrans.AI/src/warotrans_ai/evidence/journal_mapper.py (clock.anchor, sensor.*)
---
**Clock.** The robot's evidence agent sends `clock.anchor` events: `offsetMs` (robot minus reference), `errorBoundMs`,
`synchronized` (chrony). Grants carry an absolute `expiresAt`: with the robot clock far ahead, a fresh grant is already
expired on arrival (`EXPIRED_ON_ARRIVAL`) or expires early (gate EXPIRED), so the robot keeps stopping although traffic
granted it. With the clock behind, it may keep a grant too long (the monotonic `authority_loss_timeout_sec` still
protects). A jump in `offsetMs` between anchors = clock jump (detector CLOCK_JUMP). Event ordering across robot and
Host is only reliable within the error bound; inside it, do not claim which came first.

**Sensors.** Each robot declares a 2D lidar and a camera. The gateway emits `sensor.stale` when a sensor stops
publishing (with `silentS`) and `sensor.recovered`. A stale lidar makes recovery moves refuse (`SCAN_STALE`, `NO_SCAN`)
and degrades localization and obstacle avoidance; Nav2 may abort. Camera problems (`camera.error`) affect only the
video evidence, not motion. A sensor that goes silent on one robot only, with the robot otherwise online, points to that
robot (driver, cable, USB power, CPU load), not to the network.
