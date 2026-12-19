"""Statements of a report the code can test against the evidence, whoever wrote them (no model call).

Lab 2026-12-19 (R191226001), four mistakes a reader found by hand in one report:
- "Step 10/20 moves to SHELF-B-1": the step's own record says SHELF-A-1 (B-1 is step 17);
- H1 blamed localization/EKF, whose first sign came 7 s AFTER the failure it was to explain;
- "RBT-002 finished normally", while RBT-002 had a Nav2 goal cancelled in the same minutes;
- "how we will know it is fixed" listed what would prove the cause, not what would prove the fix.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from datetime import timedelta
from typing import Any

from warotrans_ai.agents.truth.schema import TruthOut
from warotrans_ai.agents.truth.truth_map import classify
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceManifest

SENTENCE = re.compile(r"(?<=[.;!?])\s+|\n")
STEP = re.compile(r"(?:\bstep|\bbước)\s*(\d+)\s*/\s*(\d+)", re.I)
JOB = re.compile(r"\bJ\d{9,}\b")
ROBOT = re.compile(r"\bRBT-\d{3}\b")
MOVING = re.compile(r"\bmove\b|di chuyển|điều hướng|navigat|đang đi|đi tới|đến kệ", re.I)


def _event(i: EvidenceItem) -> str:
    return str(i.attributes.get("event") or "")


# ------------------------------------------------------------------ destinations
def _move_steps(manifest: EvidenceManifest) -> list[EvidenceItem]:
    return [i for i in manifest.items if i.attributes.get("entity") == "STEP" and i.attributes.get("target")]


def _endpoints(manifest: EvidenceManifest) -> dict[str, str]:
    """Every way a destination is written ("EP-SHELF-A-1", "SHELF-A-1") → its code."""
    out: dict[str, str] = {}
    for i in _move_steps(manifest):
        code = str(i.attributes["target"])
        out[code] = code
        if code.startswith("EP-"):
            out[code[3:]] = code
    return out


def _text_fields(node: Any, skip: tuple[str, ...], visit: Callable[[str, str], str], path: str = "") -> Any:
    if isinstance(node, dict):
        return {k: (v if k in skip else _text_fields(v, skip, visit, f"{path}.{k}")) for k, v in node.items()}
    if isinstance(node, list):
        return [_text_fields(v, skip, visit, path) for v in node]
    return visit(path, node) if isinstance(node, str) else node


_NOT_TEXT = ("evidence_ids", "onset_evidence_ids", "supports", "refutes", "id", "node_id", "hypothesis_id",
             "cause_node_id", "knowledge_used", "onset_at")


def fix_destinations(out: TruthOut, manifest: EvidenceManifest) -> tuple[TruthOut, list[str]]:
    """A step's destination comes from its record. A sentence naming one step and one other destination is corrected;
    so is the description of the incident when it names a destination the robot was not driving to at the onset."""
    codes = _endpoints(manifest)
    if not codes:
        return out, []
    any_code = "|".join(sorted(map(re.escape, codes), key=len, reverse=True))
    names = re.compile(rf"(?<![\w-])(?:{any_code})(?![\w-])")
    by_step: dict[tuple[str, str], set[tuple[str, str]]] = {}
    for i in _move_steps(manifest):
        key = (str(i.attributes.get("position")), str(i.attributes.get("count")))
        by_step.setdefault(key, set()).add((str(i.subject or ""), str(i.attributes["target"])))
    driving = _driving_to(out, manifest)
    notes: list[str] = []

    def visit(path: str, text: str) -> str:
        parts = []
        for s in re.split(r"((?<=[.;!?])\s+|\n)", text):
            found = {codes[m] for m in names.findall(s)}
            steps = set(STEP.findall(s))
            want = None
            if len(found) == 1 and len(steps) == 1:
                jobs = set(JOB.findall(s))
                targets = {t for job, t in by_step.get(next(iter(steps)), set()) if not jobs or job in jobs}
                want = next(iter(targets)) if len(targets) == 1 else None
            elif len(found) == 1 and not steps and driving and MOVING.search(s) \
                    and path.endswith((".anomaly", ".onset_description")) \
                    and set(ROBOT.findall(s)) <= {driving[0]}:
                want = driving[1]
            if want and want not in found:
                wrong = next(iter(found))
                s = names.sub(lambda m, w=want: w if m.group(0).startswith("EP-") else w.removeprefix("EP-"), s)
                notes.append(f"code: the report named {wrong} where the step's record says {want}; corrected "
                             f"({path.lstrip('.').split('.')[-1]})")
            parts.append(s)
        return "".join(parts)

    fixed = _text_fields(out.model_dump(), _NOT_TEXT, visit)
    return (TruthOut.model_validate(fixed) if notes else out), list(dict.fromkeys(notes))


def incident_robot(out: TruthOut, manifest: EvidenceManifest) -> str | None:
    ids = list(out.investigation.onset_evidence_ids)
    hs = sorted(out.diagnosis.hypotheses, key=lambda h: h.rank)
    ids += hs[0].supports if hs else []
    robots = [it.robot for e in ids if (it := manifest.item(e)) is not None and it.robot]
    return max(set(robots), key=robots.count) if robots else None


def _driving_to(out: TruthOut, manifest: EvidenceManifest) -> tuple[str, str] | None:
    """(robot, destination) of the MOVE step running at the onset."""
    robot = incident_robot(out, manifest)
    at = min((it.at for e in out.investigation.onset_evidence_ids if (it := manifest.item(e)) is not None),
             default=None)
    if robot is None or at is None:
        return None
    last = None
    for i in _move_steps(manifest):
        if i.robot == robot and i.at <= at + timedelta(seconds=1):
            last = i
    return (robot, str(last.attributes["target"])) if last is not None \
        and last.attributes.get("status") not in ("COMPLETED", "CANCELLED", "FAILED") else None


# ------------------------------------------------------------------ a cause starts before its effect
def _logger(i: EvidenceItem, *names: str) -> bool:
    return any(n in str(i.attributes.get("logger") or "") for n in names)


# What H1 blames → how that shows in the evidence, and how late that sign may honestly come (seconds).
BLAMED: list[tuple[str, re.Pattern[str], Callable[[EvidenceItem], bool], float]] = [
    ("localization", re.compile(r"locali[sz]|định vị|\bamcl\b|\bekf\b", re.I),
     lambda i: _event(i) in ("localization.lost", "localization.jump") or _logger(i, "ekf", "amcl"), 2.0),
    ("CPU overload", re.compile(r"\bcpu\b|quá tải|overload", re.I), lambda i: _event(i) == "system.overload", 15.0),
    ("a silent sensor", re.compile(r"\blidar\b|\bsensor|cảm biến", re.I),
     lambda i: _event(i) == "sensor-stale", 20.0),
    ("a lost link", re.compile(r"mqtt|wi-?fi|mất kết nối|mất mạng|link down|disconnect", re.I),
     lambda i: _event(i) == "offline", 60.0),
]


def _failure(i: EvidenceItem) -> bool:
    if _event(i) in ("nav2.goal.canceled", "nav2.goal.aborted"):
        return True
    return classify(i) is not None and str(i.attributes.get("severity") or "").upper() in ("ERROR", "CRITICAL")


def late_cause(out: TruthOut, manifest: EvidenceManifest, title: str) -> tuple[str, EvidenceItem, EvidenceItem] | None:
    """(what H1 blames, its first sign, the earlier failure H1 is to explain) when the order is impossible."""
    hs = sorted(out.diagnosis.hypotheses, key=lambda h: h.rank)
    robot = incident_robot(out, manifest)
    if not hs or robot is None:
        return None
    cited = set(hs[0].supports) | set(out.investigation.onset_evidence_ids)
    for what, blamed, sign, slack in BLAMED:
        if not blamed.search(title):
            continue
        signs = [i for i in manifest.items if i.robot == robot and sign(i)]
        effects = [i for i in manifest.items if i.id in cited and i.robot == robot and not sign(i) and _failure(i)]
        if not signs or not effects:
            continue
        first, effect = min(signs, key=lambda i: i.at), min(effects, key=lambda i: i.at)
        if first.at > effect.at + timedelta(seconds=slack):
            return what, first, effect
    return None


# ------------------------------------------------------------------ "the other robot was fine"
FINE = re.compile(r"bình thường|không (?:hề )?(?:bị ảnh hưởng|gặp (?:lỗi|sự cố)|có (?:lỗi|sự cố|dấu hiệu lỗi)|lỗi)|"
                  r"\bnormal(?:ly)?\b|\bunaffected\b|\bhealthy\b|\bno (?:errors?|problems?|faults?)\b|"
                  r"without (?:any )?(?:errors?|problems?|faults?)", re.I)


def troubles(manifest: EvidenceManifest, robot: str) -> list[EvidenceItem]:
    bad = [i for i in manifest.items if i.robot == robot
           and (_failure(i) or _event(i) in ("localization.lost", "offline", "quarantined", "system.overload"))]
    return sorted(bad, key=lambda i: i.at)


def false_all_clear(out: TruthOut, manifest: EvidenceManifest) -> list[tuple[str, str, list[EvidenceItem]]]:
    """(robot, the sentence, its troubles) for every sentence calling another robot fine although it had troubles."""
    mine = incident_robot(out, manifest)
    found: dict[str, tuple[str, str, list[EvidenceItem]]] = {}
    inv = out.investigation
    texts = [inv.anomaly, inv.ordering_notes, *[f.claim for f in inv.facts], *[la.reason for la in out.layers],
             *[t for h in out.diagnosis.hypotheses for t in (h.title, h.mechanism)], *[a.note for a in out.accounting]]
    for s in (s for t in texts for s in SENTENCE.split(t or "")):
        for robot in set(ROBOT.findall(s)) - {mine}:
            if robot in found or not FINE.search(s) or mine is None or mine in s:
                continue
            bad = troubles(manifest, robot)
            if bad:
                found[robot] = (robot, s.strip(), bad)
    return list(found.values())


# ------------------------------------------------------------------ "how we will know it is fixed"
ABOUT_CAUSE = re.compile(r"\bH\d\b|giả thuyết|nguyên nhân|hypothes|root cause|the cause|"
                         r"xác định (?:rõ )?(?:sự kiện|được)|kết luận|đủ (?:chuỗi )?(?:log|dữ liệu|bằng chứng)|"
                         r"enough (?:logs?|evidence|data)|conclu", re.I)
ABOUT_FIX = re.compile(r"chuyến|\btrips?\b|\blần\b|lặp lại|tái diễn|recur|\bnext\b|tiếp theo|không còn|no more|"
                       r"no longer|\bruns?\b|\bgiờ\b|\bhours?\b|\bngày\b|\bdays?\b", re.I)
CLOCK = re.compile(r"\d{1,2}:\d{2}")


def split_criteria(criteria: list[str]) -> tuple[list[str], list[str]]:
    """(criteria of the fix, criteria that only settle which cause it was)."""
    fix = [c for c in criteria if not ABOUT_CAUSE.search(c) 
           or (ABOUT_FIX.search(c) and not re.search(r"\bH\d\b", c))]
    return fix, [c for c in criteria if c not in fix]


def proves_the_fix(criteria: list[str]) -> bool:
    return any(ABOUT_FIX.search(c) for c in criteria)


def is_the_incident_itself(window: str) -> bool:
    """A monitoring window given as clock times is the incident's past, not a time to watch after the fix."""
    return bool(CLOCK.search(window)) and not ABOUT_FIX.search(window)


