"""Fault categories (A–E), subsystems and severities. Pure enums, shared by detectors, agents and the API."""

from __future__ import annotations

from enum import StrEnum


class FaultGroup(StrEnum):
    A_WORKFLOW = "A_WORKFLOW"            # workflow / business state
    B_NAVIGATION_TRAFFIC = "B_NAVIGATION_TRAFFIC"
    C_HARDWARE = "C_HARDWARE"
    D_CONNECTIVITY_INFRA = "D_CONNECTIVITY_INFRA"
    E_HUMAN_OPERATIONS = "E_HUMAN_OPERATIONS"


class Subsystem(StrEnum):
    TRANSPORTATION = "TRANSPORTATION"
    WORKFLOW_EXECUTION = "WORKFLOW_EXECUTION"
    WAREHOUSE = "WAREHOUSE"
    TRAFFIC_COORDINATOR = "TRAFFIC_COORDINATOR"
    ROBOT_GATE = "ROBOT_GATE"
    NAV2 = "NAV2"
    LOCALIZATION = "LOCALIZATION"
    MAP_CONFIG = "MAP_CONFIG"
    DRIVE_HARDWARE = "DRIVE_HARDWARE"
    SENSORS = "SENSORS"
    POWER = "POWER"
    MQTT_LINK = "MQTT_LINK"
    BACKEND_HOST = "BACKEND_HOST"
    CLOCK = "CLOCK"
    STAFF_HANDOVER = "STAFF_HANDOVER"
    UNKNOWN = "UNKNOWN"


class Severity(StrEnum):
    S1_SAFETY = "S1_SAFETY"
    S2_BUSINESS = "S2_BUSINESS"
    S3_FUNCTIONAL = "S3_FUNCTIONAL"
    S4_DEGRADATION = "S4_DEGRADATION"

    @property
    def rank(self) -> int:
        return {"S1_SAFETY": 1, "S2_BUSINESS": 2, "S3_FUNCTIONAL": 3, "S4_DEGRADATION": 4}[self.value]


class Owner(StrEnum):
    """Who acts on a diagnosis."""

    TECHNICIAN = "TECHNICIAN"
    DEVELOPER = "DEVELOPER"
    OPERATIONS_STAFF = "OPERATIONS_STAFF"
