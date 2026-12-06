---
id: fleet.robots
title: The robots — RBT-001 and RBT-002, hardware and profiles
subsystem: robot
keys: [RBT-001, RBT-002, RRC Lite, Raspberry Pi, Pi load, footprint, RobotFootprints, EKF, IMU, Nav2, speed, warotrans-rbt2, SafetyState, RrcLiteStatus, motors, evidence agent, camera]
sources:
  - backend/src/WaroTrans.Host/Properties/launchSettings.json (RealRobot)
  - warotrans/ros2_ws/src/warotrans_navigation/config/nav2_params_rbt001.yaml
  - warotrans-rbt2 repository (RBT-002 RRC Lite stack)
---
- **Two real robots**, each a Raspberry Pi running ROS 2 (Nav2, AMCL, the WaroTrans robot gateway and an evidence
  agent that uploads events, trajectory, plans and camera video to the Evidence Recorder).
- **RBT-001**: body 0.32 × 0.26 m, body centre 0.05 m ahead of the turning centre; IMU-yaw EKF; cruise ~0.35 m/s.
- **RBT-002**: body 0.27 × 0.24 m; motor board "RRC Lite" (its own repo `warotrans-rbt2`; reports SafetyState and
  RrcLiteStatus — CRC errors, watchdog, rx age — on the robot only, not stored on the Host). Its Pi was seen heavily loaded
  (load ~13–16) while recording video on one lab day. **No CPU/load telemetry is recorded** (not in heartbeats, not in
  the evidence), so CPU load is never a supported cause: name it at most in unknowns / test_to_confirm ("check the Pi's
  load during the aborts"), never in H1.
- Both robots run the same gateway code (warotrans_fleet) and talk MQTT to the Host's broker (local mosquitto or AWS IoT
  Core); robot names resolve by mDNS on the lab Wi-Fi.
- Hardware/driver faults (motor board, lidar USB, camera) usually show as one robot only: sensor stale, motion gate
  safety reasons, Nav2 aborts with the robot not moving, or a gateway restart (new bootId).
