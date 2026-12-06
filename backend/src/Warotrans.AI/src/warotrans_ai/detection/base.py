"""Detector contract. Detectors are pure functions over a manifest: no I/O, no model, fully unit-testable."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from warotrans_ai.domain.evidence import EvidenceItem, EvidenceKind, EvidenceManifest
from warotrans_ai.domain.taxonomy import FaultGroup, Severity, Subsystem


@dataclass(frozen=True)
class DetectorSpec:
    code: str
    title: str
    group: FaultGroup
    subsystem: Subsystem
    severity: Severity
    inputs: tuple[str, ...]
    threshold: str
    false_positive_guards: tuple[str, ...] = ()


@dataclass
class Occurrence:
    code: str
    title: str
    group: FaultGroup
    subsystem: Subsystem
    severity: Severity
    start: datetime
    end: datetime
    robots: list[str]
    subjects: list[str]
    evidence_ids: list[str]
    detail: str = ""
    keys: tuple[str, ...] = field(default=())   # extra fingerprint keys (pair of robots, resource, …)


class Detector(ABC):
    spec: DetectorSpec

    @abstractmethod
    def detect(self, manifest: EvidenceManifest) -> list[Occurrence]: ...

    # helpers shared by rules -------------------------------------------------
    @staticmethod
    def items(manifest: EvidenceManifest, kind: EvidenceKind, event: str | None = None) -> list[EvidenceItem]:
        out = [i for i in manifest.items if i.kind == kind and (event is None or i.attributes.get("event") == event)]
        return sorted(out, key=lambda i: i.at)

    def occurrence(
        self,
        items: Sequence[EvidenceItem],
        detail: str,
        robots: Iterable[str | None] = (),
        subjects: Iterable[str | None] = (),
        keys: tuple[str, ...] = (),
        span: tuple[datetime, datetime] | None = None,
    ) -> Occurrence:
        """``span``: the measured (start, end) of a held state (held_state), which outlasts its items when the
        evidence records changes only. Lab 2026-12-06 TRA-01: one snapshot held a robot 195 s, the node said 0 s,
        and the longest-violation check could not see it."""
        s = self.spec
        robot_list = sorted({r for r in robots if r} | {i.robot for i in items if i.robot})
        subject_list = sorted({x for x in subjects if x} | {i.subject for i in items if i.subject})
        return Occurrence(
            code=s.code, title=s.title, group=s.group, subsystem=s.subsystem, severity=s.severity,
            start=min(i.at for i in items) if span is None else min(span[0], *(i.at for i in items)),
            end=max(i.at for i in items) if span is None else max(span[1], *(i.at for i in items)),
            robots=robot_list,
            subjects=subject_list, evidence_ids=[i.id for i in items], detail=detail, keys=keys,
        )


def held_for(items: Sequence[EvidenceItem], predicate_true: bool, minimum: timedelta) -> list[EvidenceItem]:
    """Consecutive run of snapshot items (already filtered to the condition) lasting at least `minimum`."""
    if not items:
        return []
    run: list[EvidenceItem] = [items[0]]
    best: list[EvidenceItem] = []
    for prev, cur in zip(items, items[1:], strict=False):
        if (cur.at - prev.at) <= timedelta(seconds=10):
            run.append(cur)
        else:
            run = [cur]
        if run[-1].at - run[0].at >= minimum and len(run) > len(best):
            best = list(run)
    return best if predicate_true else []


def held_state(states: Sequence[EvidenceItem], holds: Callable[[EvidenceItem], bool], until: datetime,
               minimum: timedelta) -> list[tuple[list[EvidenceItem], datetime, datetime]]:
    """Runs where a state holds, for evidence that records CHANGES (the Recorder) as well as periodic samples.

    ``states`` are all state items of one subject in time order (every reason, not only the matching one): each holds
    until the next item, the last one until ``until`` (end of the window). Returns (items, start, end) per run lasting
    at least ``minimum``. Lab 2026-11-24: one "waits: Capacity" event held RBT-001 for 11 min and the sample-based
    test saw a run of length zero.
    """
    out: list[tuple[list[EvidenceItem], datetime, datetime]] = []
    run: list[EvidenceItem] = []
    for idx, it in enumerate(states):
        end = states[idx + 1].at if idx + 1 < len(states) else until
        if holds(it):
            run.append(it)
            run_end = end
            continue
        if run and run_end - run[0].at >= minimum:
            out.append((run, run[0].at, run_end))
        run = []
    if run and run_end - run[0].at >= minimum:
        out.append((run, run[0].at, run_end))
    return out
