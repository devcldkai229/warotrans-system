---
id: workflow.human-steps
title: Staff confirmations, scans and handovers
subsystem: human-operations
keys: [HUMAN_INTERACTION, confirmation, handover, scan, staff.scan-rejected, WRONG_CONTAINER_SCAN, HANDOVER_OVERDUE, HUMAN_STEP_WAITING_TOO_LONG, HumanConfirmTimeoutSec, HumanStepMinutes, StalledWork, job.handover_stop_confirm, job.handover_batch_confirmed, labelBarcode, inspectionResult, confirm_button]
sources:
  - backend/src/Modules/WorkflowExecution/Services/HumanConfirmTimeoutHostedService.cs
  - backend/src/Modules/WorkflowExecution/Services/StalledWorkOptions.cs
  - backend/src/Modules/Fleet/Traffic/TrafficOptions.cs (HumanConfirmTimeoutSec)
---
- A HUMAN_INTERACTION step waits for staff (mobile app confirm, scan, physical button on the robot). While it waits
  the robot stands at the endpoint and holds its zone — other robots queue behind it (expected).
- `Traffic:HumanConfirmTimeoutSec` (300 s): after this the wait is escalated to operations (the hold is kept).
  `StalledWork:HumanStepMinutes` (15) flags a stalled human step. Detector HUMAN_STEP_WAITING_TOO_LONG fires at 180 s.
  A long wait is an **operations** issue (nobody came), not a robot or software fault, unless the confirmation was
  sent and not received (look for the confirm event / API refusal).
- **Scans:** the staff scans the container label; a wrong container is refused (HTTP 400). Since 2026-12 the refusal is
  recorded as `staff.scan-rejected` (expected vs scanned). In older journals a refused scan left **no evidence**: the AI
  cannot see it — say the evidence is missing rather than guessing.
- Handover deadlines: a handover still inside its deadline is a normal wait (HANDOVER_OVERDUE only past it).
