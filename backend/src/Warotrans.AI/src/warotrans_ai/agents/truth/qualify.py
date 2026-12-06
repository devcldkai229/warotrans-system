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

from typing import Any

from warotrans_ai.agents.resolution_planner.schema import (
    ResolutionOut,
    StepOut,
    TechnicianOut,
    VerificationOut,
)
from warotrans_ai.agents.truth.schema import TruthOut
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.domain.taxonomy import Owner

_TEXT = {
    "vi": {
        "absence": "Không có bằng chứng loại trừ tầng này (chỉ là không thấy dấu hiệu, chưa đủ để loại trừ). ",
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
    """POSSIBLE (fewer than two valid supports, or H1 failing an evidence check), CONTRADICTED (at least as much
    evidence against as for), SUPPORTED otherwise. Never CONFIRMED: that needs a person's test."""
    status: dict[str, str] = {}
    for h in out.diagnosis.hypotheses:
        sup = [e for e in h.supports if manifest.item(e) is not None or e.startswith("series:")]
        ref = [e for e in h.refutes if manifest.item(e) is not None or e.startswith("series:")]
        if ref and len(ref) >= len(sup):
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
    notes = qualify_layers(out, language) + drop_self_refutes(out)
    built = False
    if out.resolution is None:
        plan = fallback_resolution(out, manifest, language)
        if plan is not None:
            out.resolution, built = plan, True
            notes.append("code: the report had an anomaly but no plan; a plan was built from the hypotheses' checks")
    return notes, built


def as_dict(status: dict[str, str]) -> dict[str, Any]:
    return dict(status)
