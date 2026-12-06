"""All detectors, and running them over a manifest."""

from __future__ import annotations

from warotrans_ai.detection.base import Detector, Occurrence
from warotrans_ai.detection.rules import platform, robot, traffic, workflow
from warotrans_ai.domain.evidence import EvidenceManifest

ALL_DETECTORS: list[Detector] = [*traffic.DETECTORS, *workflow.DETECTORS, *platform.DETECTORS, *robot.DETECTORS]


def run_detectors(manifest: EvidenceManifest, detectors: list[Detector] | None = None) -> list[Occurrence]:
    out: list[Occurrence] = []
    for d in detectors or ALL_DETECTORS:
        out.extend(d.detect(manifest))
    return sorted(out, key=lambda o: (o.severity.rank, o.start))


def detector_catalog() -> list[dict[str, object]]:
    return [
        {"code": d.spec.code, "title": d.spec.title, "group": d.spec.group, "subsystem": d.spec.subsystem,
         "severity": d.spec.severity, "inputs": list(d.spec.inputs), "threshold": d.spec.threshold,
         "guards": list(d.spec.false_positive_guards)}
        for d in ALL_DETECTORS
    ]
