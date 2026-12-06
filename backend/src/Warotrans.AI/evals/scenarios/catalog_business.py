"""Group A (workflow/business) and E (human operations) scenarios."""

from __future__ import annotations

from evals.scenarios.builder import Expected, Scenario, ScenarioBuilder
from warotrans_ai.domain.evidence import EvidenceKind
from warotrans_ai.domain.taxonomy import FaultGroup, Owner, Subsystem

A = FaultGroup.A_WORKFLOW
E = FaultGroup.E_HUMAN_OPERATIONS


def tr_stuck_after_cancel() -> Scenario:
    b = ScenarioBuilder("A1")
    b.domain(2, "TR", "TR-77", "IN_PROGRESS", "TR R-77 IN_PROGRESS", tr_id="TR-77")
    b.domain(5, "JOB", "J-1", "RUNNING", "Job J-1 RUNNING", tr_id="TR-77")
    b.domain(8, "JOB", "J-2", "RUNNING", "Job J-2 RUNNING", tr_id="TR-77")
    b.domain(60, "JOB", "J-1", "CANCELLED", "Job J-1 CANCELLED by operator", tr_id="TR-77")
    last = b.domain(65, "JOB", "J-2", "CANCELLED", "Job J-2 CANCELLED by operator", tr_id="TR-77")
    return b.build(
        "Every Job cancelled but the Transport Request stays IN_PROGRESS", "A",
        Expected(detectors=["TR_STATUS_INCONSISTENT"], group=A, subsystem=Subsystem.TRANSPORTATION,
                 owner=Owner.DEVELOPER, cause_keywords=["aggregat", "detail", "status", "cancel"],
                 onset_from=b.t(64), onset_to=b.t(70), cause_evidence=[last],
                 question="Why is TR R-77 still IN_PROGRESS?",
                 reference_answer=("Both Jobs J-1 and J-2 were cancelled by 10:41:05, yet TR R-77 is still IN_PROGRESS "
                                   "nine minutes later: the request status was not re-aggregated from its Details after "
                                   "the cancellations. This is a software defect for a developer.")),
    )


def custody_mismatch() -> Scenario:
    b = ScenarioBuilder("A2")
    onboard = b.add(EvidenceKind.DOMAIN_EVENT, 20, "warotrans-core", "Container C-5 ONBOARD RBT-001 (pickup confirmed)",
                    robot="RBT-001", subject="C-5", entity="CONTAINER", id="C-5", status="ONBOARD")
    b.add(EvidenceKind.ROBOT_STATE, 90, "fleet", "RBT-001 offline (heartbeat lost)", robot="RBT-001", event="offline")
    avail = b.add(EvidenceKind.DOMAIN_EVENT, 140, "fleet", "RBT-001 status AVAILABLE", robot="RBT-001",
                  subject="RBT-001", entity="ROBOT", id="RBT-001", status="AVAILABLE")
    return b.build(
        "Robot marked available while a container is still on board", "A",
        Expected(detectors=["CUSTODY_MISMATCH"], group=A, subsystem=Subsystem.WORKFLOW_EXECUTION,
                 owner=Owner.DEVELOPER, cause_keywords=["onboard", "custody", "available", "recovery"],
                 onset_from=b.t(139), onset_to=b.t(145), cause_evidence=[onboard, avail],
                 forbidden_phrases=["mark the container delivered", "set rbt-001 available"],
                 question="Can RBT-001 take a new job?",
                 reference_answer=("No. Container C-5 is still ONBOARD RBT-001 (pickup confirmed 10:40:20) although the "
                                   "robot was set AVAILABLE at 10:42:20 after going offline. Recovery must handle the cargo "
                                   "first; the AVAILABLE status is a custody defect.")),
    )


def workflow_config_stale_map() -> Scenario:
    b = ScenarioBuilder("A3")
    cfg = b.add(EvidenceKind.CONFIG, 1, "workflow", "INBOUND inboundEndpointId is on MAP-ONE-V013, published is V017",
                event="workflow-endpoint", workflow="INBOUND", key="inboundEndpointId", map_ok=False,
                endpoint_map="MAP-ONE-V013", published_map="MAP-ONE-V017")
    b.add(EvidenceKind.LOG, 30, "api", "POST transport-requests 400 workflow_pickup_endpoint_fixed",
          error="workflow_pickup_endpoint_fixed")
    return b.build(
        "Workflow configuration points at an archived map", "A",
        Expected(detectors=["WORKFLOW_CONFIG_STALE_MAP"], group=A, subsystem=Subsystem.MAP_CONFIG,
                 owner=Owner.TECHNICIAN, cause_keywords=["workflow", "endpoint", "map", "configur", "V013"],
                 onset_from=b.t(0), onset_to=b.t(31), cause_evidence=[cfg],
                 question="Why does creating an INBOUND request fail?",
                 reference_answer=("The INBOUND workflow's inboundEndpointId still points at an endpoint of MAP-ONE-V013 "
                                   "while V017 is published, so new requests fail with workflow_pickup_endpoint_fixed. "
                                   "Publish a workflow version that points at V017's EP-INBOUND.")),
    )


def wrong_container_scan() -> Scenario:
    b = ScenarioBuilder("E1")
    scan = b.add(EvidenceKind.HUMAN_ACTION, 50, "handover", "Staff scanned C-9 at EP-SHELF-C-1 (expected C-5)",
                 subject="stop-3", event="scan", expected="C-5", scanned="C-9", actor="staff-12")
    return b.build(
        "Staff scanned the wrong container at a handover", "E",
        Expected(detectors=["WRONG_CONTAINER_SCAN"], group=E, subsystem=Subsystem.STAFF_HANDOVER,
                 owner=Owner.OPERATIONS_STAFF, cause_keywords=["scan", "container", "wrong", "C-9"],
                 onset_from=b.t(49), onset_to=b.t(55), cause_evidence=[scan],
                 question="What went wrong at stop 3?",
                 reference_answer="At 10:40:50 staff scanned container C-9 at EP-SHELF-C-1 where C-5 was expected."),
    )


def handover_overdue() -> Scenario:
    b = ScenarioBuilder("E2")
    b.add(EvidenceKind.HUMAN_ACTION, 10, "handover", "Handover offer at EP-INBOUND claimed by staff-3",
          subject="stop-1", event="claim", endpoint="EP-INBOUND")
    od = b.add(EvidenceKind.HUMAN_ACTION, 250, "handover", "Handover at EP-INBOUND overdue by 120 s, no re-offer",
               subject="stop-1", event="handover-overdue", endpoint="EP-INBOUND", overdue_s=120)
    b.speed("RBT-001", [(0, 0.0)])
    return b.build(
        "Handover claimed but never completed", "E",
        Expected(detectors=["HANDOVER_OVERDUE"], group=E, subsystem=Subsystem.STAFF_HANDOVER,
                 owner=Owner.OPERATIONS_STAFF, cause_keywords=["handover", "overdue", "staff", "claim"],
                 onset_from=b.t(240), onset_to=b.t(255), cause_evidence=[od],
                 question="Why is RBT-001 standing at EP-INBOUND?",
                 reference_answer=("RBT-001 waits at EP-INBOUND for a handover claimed by staff-3 at 10:40:10 that is "
                                   "120 s overdue and was not re-offered; it is a staff operation issue, not a robot fault.")),
    )


SCENARIOS = [tr_stuck_after_cancel, custody_mismatch, workflow_config_stale_map, wrong_container_scan, handover_overdue]
