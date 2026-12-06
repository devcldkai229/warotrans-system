---
id: evidence.model
title: What the evidence contains — and what it cannot show
subsystem: evidence
keys: [journal, robot run, Evidence Recorder, events, trajectory, plans, video, camera recording, missing evidence, robot logs, journald, rosout, Last Will, RSSI, traffic.decision, traffic.wait-changed, retention, lab events]
sources:
  - backend/src/WaroTrans.Evidence/Recorder/Features/Integrations/IngestTransportEvents/IngestTransportEventsHandler.cs
  - backend/src/Warotrans.AI/src/warotrans_ai/evidence/journal_mapper.py
---
**What exists.** One journal per Transport Request; one robot run per robot serving it. Events come from the Host
(job/step/command lifecycle, traffic decisions and wait changes, connectivity, host.started, recovery…) and from the
robot's evidence agent (gate, nav2.goal.*, clock.anchor, sensor.stale, localization.*), plus trajectory points, route
plans and camera video segments (uploaded over HTTP, independent of MQTT).

**Known blind spots (state the gap instead of guessing):**
- Robot-level events are stored only while the robot has an open run in some journal; what happens between trips is
  invisible.
- No robot logs (rosout, journald, Nav2 behaviour-tree detail) are uploaded; no MQTT disconnect reason, no Wi-Fi RSSI/AP.
- Traffic decisions are kept by the Host only in memory (2048 entries) — the evidence has only those emitted while a
  run was open. Renewals/extends (per tick) are never recorded.
- Command ACK/publish timestamps and raw RESULT payloads are not in the evidence (only lifecycle events).
- The Host's own logs are console-only. Effective configuration and software versions are not recorded per journal.
- Old journals (before 2026-12-05) lack the reconcile codes that lift a quarantine, and refused scans.

**Timing.** All evidence times are UTC. Robot and Host clocks differ by the robot's clock offset (clock.anchor);
treat orderings within the error bound as uncertain.
**Lab events** (`lab.*`, Fault Injection Lab) are removed before the AI sees the evidence.
