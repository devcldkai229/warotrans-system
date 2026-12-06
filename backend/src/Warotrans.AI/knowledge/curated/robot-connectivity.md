---
id: robot.connectivity
title: Robot connectivity — heartbeat, OFFLINE, reconnect, Host broker link
subsystem: connectivity
keys: [ROBOT_OFFLINE, ROBOT_RESTARTED, robot_offline, LINK_DOWN, HeartbeatTimeoutSeconds, OfflineGraceSeconds, robot.connectivity-changed, robot.gateway-restarted, bootId, MqttLinkHealth, heartbeat, telemetry, Last Will, reconnect, IoT Core, ROBOT_OFFLINE detector, LINK_DOWN detector, ROBOT_LOST]
sources:
  - backend/src/Modules/Fleet/Services/RobotConnectivityMonitorHostedService.cs
  - backend/src/Modules/Fleet/Services/InFlightCommandAborter.cs
  - backend/src/WaroTrans.BuildingBlocks/Mqtt/MqttLinkHealth.cs
  - backend/src/Modules/WorkflowExecution/Execution/JobExecutionEngine.cs (HandleOfflineRobotsAsync, ResumeJobsOfReconnectedRobotsAsync)
  - warotrans/ros2_ws/src/warotrans_fleet/warotrans_fleet/mqtt_publisher.py
---
**Signals.** Each robot publishes a heartbeat (~1 Hz, with `bootId` and sequence) and telemetry (~5 Hz) over MQTT.
The Host checks every second: a robot is marked **OFFLINE only when both** heartbeat and telemetry are older than
`Mqtt:HeartbeatTimeoutSeconds` (5 s). Then, in this order: the robot's in-flight commands are aborted with
`ROBOT_OFFLINE`, traffic quarantines it (`OFFLINE`, occupancy kept), event `robot.connectivity-changed`.

**Guards against false OFFLINE:** nothing is judged for 3 × timeout after the Host starts or takes over; nothing is
judged while the **Host's own broker link** is not steady (`MqttLinkHealth`) — if the Host loses the broker, every robot
looks silent although none is gone (fix 2026-12-05).

**Restart vs network.** A new `bootId` in the next heartbeat means the robot's gateway **process restarted**: in-flight
commands end `ROBOT_RESTARTED` (`robot.gateway-restarted`). Same bootId after a silence = the process lived through
it: network/Wi-Fi/broker, or the process was stalled. CPU load is not recorded anywhere, so a stall by load is an unknown to
check on the Pi, never a supported cause.

**The Job side.** After `Recovery:OfflineGraceSeconds` (120 s) of silence a live Job reacts: with cargo on board →
recovery; without → waits/requeues (`AutoRequeueWithoutCargo`). A robot back after a short outage resumes its trip
(`ResumeJobsOfReconnectedRobotsAsync`). Pauses with ROBOT_OFFLINE / ROBOT_RESTARTED are self-resolving: a recovery
case is opened only after 600 s (fixed 2026-12-05; before, the upper-case codes opened one after 60 s).

**On the robot.** The MQTT client reconnects with backoff (keepalive 30 s). While the link is down the gate closes
with `LINK_DOWN` (correct). The robot sets **no MQTT Last Will**, and the disconnect reason, RSSI and AP are **not
sent** anywhere — they exist only in the Pi's journald. So from Host/evidence data alone the root cause of a link loss
(Wi-Fi vs broker vs process) usually **cannot be determined**; say so, and use: other robots offline at the same time
(→ network/broker), bootId change (→ process restart), Host `host.started` (→ Host side), camera uploads continuing
during the outage (camera uses HTTP, not MQTT: video that keeps recording through an MQTT loss points at the MQTT
path, not the whole network).
