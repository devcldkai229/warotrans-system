---
id: robot.localization
title: Localization — AMCL, jumps, loss, self-heal, auto-localize
subsystem: localization
keys: [AMCL, localization, localization.jump, localization.lost, localization.regained, LOCALIZATION_LOSS, recover-loc, POSE_UNKNOWN, POSE_UNCERTAIN, auto_localize, robot.auto_localize_requested, LOCALIZE, initialpose, localization_heal, EKF, scan_match_localizer, RobotHomeEndpoints, RobotHomeToleranceMeters]
sources:
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/localization_heal.py
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/localization_jump.py
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/auto_localize.py
  - backend/src/Modules/Fleet/Traffic/TrafficOptions.cs (RobotHomeEndpoints)
---
- Robots localize with AMCL on the published map (RBT-001 also fuses IMU yaw in an EKF). The gateway reports
  `localization.lost` / `localization.regained` / `localization.jump` events and `localizationOk` in traffic snapshots.
- **Effects:** pose lost while moving → traffic quarantines `LOCALIZATION_LOSS`; recovered in place (`recover-loc`)
  when the pose returns while the authority is still held. No pose at the gate → `POSE_UNKNOWN`. A jump can put the
  body outside its reservation → gate `OUTSIDE_RESERVATION` / `IN_RELEASED_RESOURCE`.
- **Self-heal** (lab 2026-12-02): the gateway can re-localize on its own (scan matching) after a jump; operators can
  request auto-localize (`robot.auto_localize_requested`) or LOCALIZE at a known endpoint. Never LOCALIZE a robot at a
  place where it is not: that corrupts traffic occupancy.
- **Home endpoints:** after a Host start, a robot's first Job checks it stands at its home endpoint
  (RealRobot: RBT-001 → EP-PARKING-A, RBT-002 → EP-PARKING-B, tolerance 0.30 m).
- **Known causes seen in the lab:** AMCL jumps after the robot stops; a double odom TF publisher (two nodes publishing
  odom→base) made the pose jump; a mis-declared lidar (0.01 vs 0.10 m) degraded scan matching; people standing around a
  robot dip localization quality (POSE_UNCERTAIN).
