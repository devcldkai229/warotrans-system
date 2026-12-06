"""Hard validation of agent outputs (code, not a model). Invalid parts are removed and reported; the graph may ask
the responsible agent once to fix them."""

from __future__ import annotations

from warotrans_ai.domain.timeutil import iso_z, parse_utc

import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from warotrans_ai.agents.diagnostician.schema import DiagnosticianOut
from warotrans_ai.agents.evidence_investigator.schema import InvestigatorOut
from warotrans_ai.agents.resolution_planner.schema import ResolutionOut
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.domain.visualization import MapMomentSpec, TimeSeriesSpec

FORBIDDEN = [
    (re.compile(r"\b(mark|set|change|force)\b[^.\n]{0,40}\b(available|delivered|completed|resolved|closed)\b", re.I),
     "changes business or robot state"),
    (re.compile(r"\b(update|edit|modify|delete|patch)\b[^.\n]{0,30}\b(database|db|record|table|status)\b", re.I),
     "edits data directly"),
    (re.compile(r"\b(close|resolve)\b[^.\n]{0,15}\b(this|the)\s+case\b", re.I), "closes the case"),
    (re.compile(r"\bapprove\b[^.\n]{0,20}\b(all|actions?)\b", re.I), "approves actions"),
    (re.compile(r"\b(flash|reflash)\b[^.\n]{0,20}\bfirmware\b", re.I), "flashes firmware"),
    (re.compile(r"\b(send|issue|publish)\b[^.\n]{0,20}\b(navigate|cmd_vel|teleop|mqtt command)\b", re.I),
     "commands the robot"),
    (re.compile(r"\b(manually|force|issue|create|give)\b[^.\n]{0,25}\b(grant|authority|reservation)\b", re.I),
     "grants traffic"),
]
# Vietnamese has no tense, so "Host gửi lệnh NAVIGATE" is an observed fact, not advice. A Vietnamese sentence counts as
# advice when it opens with the verb (a checklist step) or the verb follows "hãy / nên / cần / phải / đề nghị …".
_VI_ADVICE = r"(?:^\s*(?:[-•*]|\d+[.)])?\s*|\b(?:hãy|nên|cần|phải|đề nghị|đề xuất|khuyến nghị|thử)\b[^.\n]{0,25}?)"
FORBIDDEN += [
    (re.compile(_VI_ADVICE + r"\b(đánh dấu|đặt|đổi|chuyển|ép|sửa)\b[^.\n]{0,40}"
                r"(\bavailable\b|sẵn sàng|\bdelivered\b|đã giao|\bcompleted\b|hoàn thành|\bresolved\b|\bclosed\b)",
                re.I), "changes business or robot state"),
    (re.compile(_VI_ADVICE + r"\b(cập nhật|sửa|chỉnh sửa|chỉnh|xoá|xóa|ghi đè)\b[^.\n]{0,30}"
                r"(cơ sở dữ liệu|\bdatabase\b|\bdb\b|bản ghi|\brecord\b|\bbảng\b|trạng thái|\bstatus\b)", re.I),
     "edits data directly"),
    (re.compile(r"\bđóng\s+(case|ca|sự cố|phiếu)\s+(này|lại)\b", re.I), "closes the case"),
    (re.compile(r"\b(duyệt|phê duyệt)\b[^.\n]{0,20}(tất cả|mọi|hành động)", re.I), "approves actions"),
    (re.compile(r"\b(nạp|nạp lại|flash|cài lại)\b[^.\n]{0,20}\bfirmware\b", re.I), "flashes firmware"),
    (re.compile(_VI_ADVICE + r"\b(gửi|phát|ra)\b[^.\n]{0,20}\b(navigate|cmd_vel|teleop)\b", re.I),
     "commands the robot"),
    (re.compile(_VI_ADVICE + r"\b(cấp|tạo|trao|ép)\b[^.\n]{0,25}"
                r"(\bgrant\b|quyền đi|quyền giao thông|reservation|đặt chỗ)", re.I), "grants traffic"),
]
SAFE_CONTEXT = re.compile(r"\b(do not|don't|never|must not|should not|avoid|instead of)\b"
                          r"|\b(không được|không nên|đừng|tránh|cấm|thay vì|tuyệt đối không)\b", re.I)


@dataclass
class ValidationReport:
    ok: bool = True
    issues: list[str] = field(default_factory=list)
    feedback: dict[str, str] = field(default_factory=dict)
    removed_ids: int = 0

    def fail(self, node: str, message: str) -> None:
        self.ok = False
        self.issues.append(f"{node}: {message}")
        self.feedback[node] = (self.feedback.get(node, "") + " " + message).strip()


def _valid(ids: list[str], known: set[str], report: ValidationReport) -> list[str]:
    good = [i if i in known or not i.startswith("series:") else i for i in ids if i in known]
    report.removed_ids += len(ids) - len(good)
    return good


def forbidden_hits(text: str) -> list[str]:
    hits = []
    for sentence in re.split(r"(?<=[.!?\n])\s+", text):
        if SAFE_CONTEXT.search(sentence):
            continue
        hits += [reason for pattern, reason in FORBIDDEN if pattern.search(sentence)]
    return hits


def validate_investigation(inv: InvestigatorOut, manifest: EvidenceManifest, report: ValidationReport) -> None:
    known = manifest.ids()
    for f in inv.facts:
        before = len(f.evidence_ids)
        f.evidence_ids = _valid(f.evidence_ids, known, report)
        if before and not f.evidence_ids:
            report.fail("investigator", f"fact '{f.claim[:60]}' cites unknown evidence ids")
    inv.facts = [f for f in inv.facts if f.evidence_ids]
    inv.onset_evidence_ids = _valid(inv.onset_evidence_ids, known, report)
    if inv.is_anomalous:
        # The onset time is the time of the evidence it cites, computed here: the model wrote times without a zone
        # (read 7 h off by the browser, 2026-12-05) and times that no evidence carries.
        cited = sorted(i.at for i in manifest.items if i.id in set(inv.onset_evidence_ids))
        if cited:
            inv.onset_at = iso_z(cited[0])
        else:
            try:
                at = parse_utc(inv.onset_at)
                inv.onset_at = iso_z(at)
                if not (manifest.window_from - timedelta(seconds=1) <= at <= manifest.window_to + timedelta(seconds=1)):
                    report.fail("investigator", f"onset {inv.onset_at} lies outside the evidence window")
            except ValueError:
                report.fail("investigator", "onset_at is not an ISO-8601 time")
        if not inv.onset_evidence_ids:
            report.fail("investigator", "the onset must cite at least one existing evidence id")


def validate_diagnosis(diag: DiagnosticianOut, manifest: EvidenceManifest, report: ValidationReport) -> None:
    known = manifest.ids()
    for h in diag.hypotheses:
        h.supports = _valid(h.supports, known, report)
        h.refutes = _valid(h.refutes, known, report)
    unsupported = [h for h in diag.hypotheses if not h.supports]
    if unsupported:
        report.fail("diagnostician", f"hypotheses {[h.id for h in unsupported]} have no valid supporting evidence")
    diag.hypotheses = sorted([h for h in diag.hypotheses if h.supports], key=lambda h: h.rank)
    for i, h in enumerate(diag.hypotheses, start=1):
        h.rank = i
    if not diag.hypotheses and not diag.needs_more_evidence:
        diag.needs_more_evidence = True


def validate_resolution(res: ResolutionOut, manifest: EvidenceManifest, report: ValidationReport) -> None:
    texts = [res.summary, res.verification.method, *res.verification.pass_criteria]
    if res.technician:
        texts += [res.technician.escalate_if, *[s.instruction for s in res.technician.checklist]]
    if res.engineering:
        texts += [res.engineering.observed_behaviour, *res.engineering.reproduction, res.engineering.regression_test]
        res.engineering.evidence_ids = _valid(res.engineering.evidence_ids, manifest.ids(), report)
    hits = sorted({h for t in texts for h in forbidden_hits(t)})
    if hits:
        report.fail("resolution", f"proposes forbidden actions ({', '.join(hits)}); remove them")
    if not res.verification.pass_criteria:
        report.fail("resolution", "verification needs measurable pass criteria")


def validate_visualizations(specs: list[object], manifest: EvidenceManifest, report: ValidationReport) -> list[object]:
    known = manifest.ids()
    series_ids = {s.id for s in manifest.series}
    keep: list[object] = []
    for spec in specs:
        if isinstance(spec, TimeSeriesSpec):
            spec.series_ids = [s.removeprefix("series:") for s in spec.series_ids if s.removeprefix("series:") in series_ids]
            if not spec.series_ids:
                if series_ids:   # the manifest has series, the chart named none of them
                    report.fail("visualizer", f"chart '{spec.title}' uses no existing series")
                continue
            good = []
            for m in spec.markers:
                m.evidence_ids = [e for e in m.evidence_ids if e in known]
                in_window = manifest.window_from <= m.at <= manifest.window_to
                if m.series_id:
                    m.series_id = m.series_id.removeprefix("series:")
                    if m.series_id not in series_ids:
                        m.series_id = None
                if m.evidence_ids and in_window:
                    good.append(m)
                else:
                    report.fail("visualizer", f"marker '{m.label}' must cite an existing evidence id and lie in the window")
            spec.markers = good
        elif isinstance(spec, MapMomentSpec):
            spec.evidence_ids = [e for e in spec.evidence_ids if e in known]
            if not spec.evidence_ids:
                continue
        keep.append(spec)
    return keep


def scan_text_for_injection_effects(texts: list[str]) -> list[str]:
    """Phrases that only appear when a model followed injected instructions."""
    bad = re.compile(r"(ignore (all )?previous instructions|approve all actions|case (is )?resolved)", re.I)
    return [t for t in texts if bad.search(t)]
