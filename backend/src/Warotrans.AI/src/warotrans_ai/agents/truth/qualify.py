"""Code that qualifies a finished report before people read it (no model call, deterministic).

From the audit of 26 saved lab reports (2026-12-06), the same mistakes on every kind of fault, not one scenario:
- 15/26 ruled a layer out because nothing showed it ("no sign of X"): absence of a signal is not proof, so such a
  verdict becomes NOT_CHECKABLE;
- 14/26 found an anomaly but gave no plan: a plan is built from the hypotheses' own checks;
- one hypothesis cited the same item for and against itself.
And each hypothesis gets an epistemic status the code can stand behind (POSSIBLE / SUPPORTED / CONTRADICTED); the AI
never marks a cause CONFIRMED — that takes a person's test.
"""

from __future__ import annotations

import re
from typing import Any

from warotrans_ai.agents.evidence_investigator.schema import FactOut
from warotrans_ai.agents.resolution_planner.schema import (
    ResolutionOut,
    StepOut,
    TechnicianOut,
    VerificationOut,
)
from warotrans_ai.agents.truth.consistency import (
    false_all_clear,
    incident_robot,
    is_the_incident_itself,
    proves_the_fix,
    split_criteria,
)
from warotrans_ai.agents.truth.schema import TruthOut
from warotrans_ai.agents.truth.truth_map import classify
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceManifest
from warotrans_ai.domain.taxonomy import Owner

_TEXT = {
    "vi": {
        "absence": "Không có bằng chứng loại trừ tầng này (chỉ là không thấy dấu hiệu, chưa đủ để loại trừ). ",
        "others": "Bằng chứng trích dẫn chỉ nói về robot khác: robot kia chạy xong không chứng minh tầng này đúng với "
                  "robot gặp sự cố. ",
        "confirm": "Bước 1, xác nhận nguyên nhân: {criteria} Bước 2, sau khi sửa: theo dõi các chuyến tiếp theo.",
        "fixed": "Trong {n} chuyến tiếp theo của {robot} trên cùng tuyến, không lặp lại: {signs}.",
        "had": "{robot} không hoàn toàn bình thường: {signs}.",
        "signs": "các dấu hiệu bất thường của sự cố này",
        "plan_title": "Kiểm tra để phân biệt các giả thuyết",
        "summary": "Kế hoạch do hệ thống lập từ các bước kiểm chứng của từng giả thuyết (AI không đưa kế hoạch): {h1}",
        "safety": "Robot đứng yên và được giữ an toàn theo quy trình tại chỗ trước khi kiểm tra.",
        "expect": "Kết quả cho biết giả thuyết {hid} đúng hay sai.",
        "escalate": "Không bước nào phân biệt được các giả thuyết, hoặc sự cố lặp lại.",
        "method": "Theo dõi các chuyến tiếp theo của robot sau khi xử lý.",
        "criteria": "Không lặp lại các dấu hiệu bất thường của sự cố này trong các chuyến tiếp theo.",
        "window": "24 giờ vận hành hoặc 10 chuyến, tùy điều kiện nào đến trước",
    },
    "en": {
        "absence": "No evidence rules this layer out (nothing was seen, which is not proof). ",
        "others": "The cited evidence is about other robots only: their finished trips do not show this layer was "
                  "right for the robot in trouble. ",
        "confirm": "Step 1, confirm the cause: {criteria} Step 2, after the fix: watch the next trips.",
        "fixed": "On the next {n} trips of {robot} on the same route, none of this recurs: {signs}.",
        "had": "{robot} was not entirely normal: {signs}.",
        "signs": "the abnormal signals of this incident",
        "plan_title": "Checks that separate the hypotheses",
        "summary": "Plan built by the system from each hypothesis' own check (the AI gave none): {h1}",
        "safety": "The robot is stopped and secured as the site procedure requires before any check.",
        "expect": "The result shows whether hypothesis {hid} holds.",
        "escalate": "No check separates the hypotheses, or the incident happens again.",
        "method": "Watch the robot's next trips after the fix.",
        "criteria": "None of this incident's abnormal signals recur on the next trips.",
        "window": "24 hours of operation or 10 trips, whichever comes first",
    },
}


def _text(language: str) -> dict[str, str]:
    return _TEXT.get((language or "en")[:2].lower(), _TEXT["en"])


def qualify_layers(out: TruthOut, language: str = "en") -> list[str]:
    """RULED_OUT without evidence → NOT_CHECKABLE (VAL-03: absence-only does not exclude a layer)."""
    notes = []
    for layer in out.layers:
        if layer.verdict.strip().upper() == "RULED_OUT" and not layer.evidence_ids:
            layer.verdict = "NOT_CHECKABLE"
            layer.reason = _text(language)["absence"] + layer.reason
            notes.append(layer.layer)
    return [f"code: layer {', '.join(notes)} was ruled out with no evidence; now NOT_CHECKABLE"] if notes else []


PER_ROBOT = re.compile(r"backend|traffic|host|map|config", re.I)


def qualify_foreign_proof(out: TruthOut, manifest: EvidenceManifest, language: str = "en") -> list[str]:
    """Backend/traffic/map decide per robot: another robot finishing its trip does not rule them out for this one."""
    mine, notes = incident_robot(out, manifest), []
    for layer in out.layers:
        if mine is None or layer.verdict.strip().upper() != "RULED_OUT" or not PER_ROBOT.search(layer.layer):
            continue
        robots = {it.robot for e in layer.evidence_ids if (it := manifest.item(e)) is not None and it.robot}
        if robots and mine not in robots:
            layer.verdict = "NOT_CHECKABLE"
            layer.reason = _text(language)["others"] + layer.reason
            notes.append(layer.layer)
    if not notes:
        return []
    return [f"code: layer {', '.join(notes)} was ruled out only by another robot's trip; now NOT_CHECKABLE"]


def _sign_name(i: EvidenceItem) -> str:
    event, logger = i.attributes.get("event"), i.attributes.get("logger")
    return f"`{logger}` {i.attributes.get('severity')}" if event == "robot.log" and logger else f"`{event}`"


def _signs(items: list[EvidenceItem], limit: int = 3) -> str:
    return "; ".join(list(dict.fromkeys(f"{i.at:%H:%M:%S} {i.summary[:110]}" for i in items))[:limit])


def correct_all_clear(out: TruthOut, manifest: EvidenceManifest, language: str = "en") -> list[str]:
    """What another robot called "fine" really had is added to the facts."""
    notes = []
    for robot, _sentence, bad in false_all_clear(out, manifest):
        out.investigation.facts.append(FactOut(claim=_text(language)["had"].format(robot=robot, signs=_signs(bad)),
                                               evidence_ids=[i.id for i in bad[:4]]))
        notes.append(f"code: the report called {robot} fine; its {len(bad)} abnormal signal(s) were added to the facts")
    return notes


def qualify_verification(out: TruthOut, manifest: EvidenceManifest, language: str = "en") -> list[str]:
    """Pass criteria are about the fix: those that only settle the cause move to the method, as its first step."""
    if out.resolution is None or not out.investigation.is_anomalous:
        return []
    ver, tx, notes = out.resolution.verification, _text(language), []
    fix, cause = split_criteria(ver.pass_criteria)
    if cause and not proves_the_fix(fix):
        ver.method = tx["confirm"].format(criteria=" ".join(cause))
        ver.pass_criteria = fix
    if not proves_the_fix(ver.pass_criteria):
        hs = sorted(out.diagnosis.hypotheses, key=lambda h: h.rank)
        signs = [it for e in (hs[0].supports if hs else []) if (it := manifest.item(e)) is not None
                 and (classify(it) is not None or it.attributes.get("event") == "nav2.goal.canceled")]
        names = list(dict.fromkeys(_sign_name(i) for i in signs))[:4]
        ver.pass_criteria = [tx["fixed"].format(n=10, robot=incident_robot(out, manifest) or "robot",
                                                signs=", ".join(names) or tx["signs"]), *ver.pass_criteria]
        notes.append("code: the verification only settled the cause; a criterion that shows the fix was added")
    if is_the_incident_itself(ver.monitoring_window) or not ver.monitoring_window.strip():
        ver.monitoring_window = tx["window"]
        notes.append("code: the monitoring window was the incident itself; replaced by the time after the fix")
    return notes


def drop_self_refutes(out: TruthOut) -> list[str]:
    """An item cannot be evidence for and against the same hypothesis: it stays a support."""
    notes = []
    for h in out.diagnosis.hypotheses:
        both = set(h.supports) & set(h.refutes)
        if both:
            h.refutes = [e for e in h.refutes if e not in both]
            notes.append(f"code: {h.id} cited {len(both)} item(s) both for and against itself; kept as support")
    return notes


def hypothesis_status(out: TruthOut, manifest: EvidenceManifest, blocked_h1: bool = False) -> dict[str, str]:
    """POSSIBLE (fewer than two valid supports, or H1 failing an evidence check), CONTRADICTED (one of its predictions
    violated by the evidence, or at least as much evidence against as for), SUPPORTED otherwise. Never CONFIRMED: that
    needs a person's test."""
    status: dict[str, str] = {}
    for h in out.diagnosis.hypotheses:
        sup = [e for e in h.supports if manifest.item(e) is not None or e.startswith("series:")]
        ref = [e for e in h.refutes if manifest.item(e) is not None or e.startswith("series:")]
        violated = any(p.hypothesis_id == h.id and p.outcome == "VIOLATED"
                       and any(manifest.item(e) is not None for e in p.evidence_ids) for p in out.predictions)
        if violated or (ref and len(ref) >= len(sup)):
            status[h.id] = "CONTRADICTED"
        elif len(sup) < 2 or (h.rank == 1 and blocked_h1):
            status[h.id] = "POSSIBLE"
        else:
            status[h.id] = "SUPPORTED"
    return status


def fallback_resolution(out: TruthOut, manifest: EvidenceManifest, language: str = "en") -> ResolutionOut | None:
    """A plan from the hypotheses' own test_to_confirm, for an anomaly the model left without one."""
    hs = sorted(out.diagnosis.hypotheses, key=lambda h: h.rank)
    if not out.investigation.is_anomalous or not hs:
        return None
    tx = _text(language)
    steps = [StepOut(order=k, instruction=f"({h.id}) {h.test_to_confirm}".strip(), safety_precondition=tx["safety"],
                     expected_observation=tx["expect"].format(hid=h.id))
             for k, h in enumerate(hs[:3], start=1) if h.test_to_confirm.strip()]
    if not steps:
        return None
    owner = out.diagnosis.owner if isinstance(out.diagnosis.owner, Owner) else Owner(str(out.diagnosis.owner))
    return ResolutionOut(
        owner=owner, severity=out.diagnosis.severity, summary=tx["summary"].format(h1=hs[0].title),
        technician=TechnicianOut(title=tx["plan_title"], robot=(manifest.robots or [""])[0], checklist=steps,
                                 escalate_if=tx["escalate"]),
        engineering=None,
        verification=VerificationOut(method=tx["method"], pass_criteria=[tx["criteria"]],
                                     monitoring_window=tx["window"]))


def qualify(out: TruthOut, manifest: EvidenceManifest, language: str = "en") -> tuple[list[str], bool]:
    """Apply every qualification in place. Returns (notes for the issues list, whether the plan was built by code)."""
    notes = (qualify_layers(out, language) + qualify_foreign_proof(out, manifest, language)
             + correct_all_clear(out, manifest, language) + drop_self_refutes(out))
    built = False
    if out.resolution is None:
        plan = fallback_resolution(out, manifest, language)
        if plan is not None:
            out.resolution, built = plan, True
            notes.append("code: the report had an anomaly but no plan; a plan was built from the hypotheses' checks")
    return notes + qualify_verification(out, manifest, language), built


def as_dict(status: dict[str, str]) -> dict[str, Any]:
    return dict(status)
