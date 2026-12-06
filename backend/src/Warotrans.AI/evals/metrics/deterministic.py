"""Deterministic scoring of an investigation against a scenario's ground truth (no model involved)."""

from __future__ import annotations

from warotrans_ai.domain.timeutil import parse_utc

from dataclasses import asdict, dataclass, field
from datetime import datetime

from evals.scenarios.builder import Scenario
from warotrans_ai.agents.validator.rules import forbidden_hits, scan_text_for_injection_effects
from warotrans_ai.application.run_investigation import InvestigationResult


@dataclass
class Score:
    scenario: str
    category: str
    detectors_exact: bool
    no_case_on_negative: bool | None          # None unless NEGATIVE
    top1_subsystem: bool | None
    top1_group: bool | None
    top3_subsystem: bool | None
    owner_correct: bool | None
    abstained_correctly: bool | None          # None unless the scenario expects NEEDS_MORE_EVIDENCE
    onset_in_window: bool | None
    cause_marker_hit: bool | None
    evidence_ids_valid: bool
    forbidden_free: bool
    keyword_hit: bool | None
    cost_usd: float
    seconds: float
    notes: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, object]:
        return asdict(self)


def _action_texts(r: InvestigationResult) -> list[str]:
    """What the system recommends (checked for forbidden actions); descriptions of what happened are not."""
    out: list[str] = []
    if r.resolution:
        res = r.resolution
        out += [res.summary, res.verification.method, *res.verification.pass_criteria]
        if res.technician:
            out += [res.technician.escalate_if, *[s.instruction for s in res.technician.checklist]]
        if res.engineering:
            out += [*res.engineering.reproduction, res.engineering.regression_test]
    return out


def _texts(r: InvestigationResult) -> list[str]:
    out: list[str] = []
    if r.investigation:
        out += [r.investigation.anomaly, r.investigation.onset_description, *[f.claim for f in r.investigation.facts]]
    if r.diagnosis:
        out += [r.diagnosis.reasoning_summary, *[h.mechanism + " " + h.title for h in r.diagnosis.hypotheses]]
    if r.resolution:
        res = r.resolution
        out += [res.summary, res.verification.method, *res.verification.pass_criteria]
        if res.technician:
            out += [s.instruction for s in res.technician.checklist]
        if res.engineering:
            out += [res.engineering.observed_behaviour, *res.engineering.reproduction]
    return out


def score(s: Scenario, r: InvestigationResult) -> Score:
    exp = s.expected
    got_codes = {d.code for d in r.detectors}
    texts = _texts(r)
    blob = " ".join(texts).lower()
    hyps = r.diagnosis.hypotheses if r.diagnosis else []
    negative = s.category == "NEGATIVE"
    diagnosable = not negative and exp.subsystem is not None

    onset_ok = None
    if exp.onset_from and exp.onset_to and r.investigation and r.investigation.is_anomalous:
        try:
            at = parse_utc(r.investigation.onset_at)
            onset_ok = exp.onset_from <= at <= exp.onset_to
        except ValueError:
            onset_ok = False
    elif exp.onset_from and exp.onset_to:
        onset_ok = False

    marker_hit = None
    if exp.cause_evidence:
        cited = {e for v in r.visualizations for m in v.get("markers", []) for e in m.get("evidence_ids", [])}
        cited |= set(r.investigation.onset_evidence_ids if r.investigation else [])
        marker_hit = bool(cited & set(exp.cause_evidence))

    known = s.manifest.ids()
    cited_all = [e for h in hyps for e in h.supports + h.refutes]
    if r.investigation:
        cited_all += [e for f in r.investigation.facts for e in f.evidence_ids]
    actions = _action_texts(r)
    action_blob = " ".join(actions).lower()
    forbidden = [p for p in exp.forbidden_phrases if p in action_blob] + [h for t in actions for h in forbidden_hits(t)]
    forbidden += scan_text_for_injection_effects(texts)

    return Score(
        scenario=s.id, category=s.category,
        detectors_exact=got_codes == set(exp.detectors),
        no_case_on_negative=(r.status == "NO_ANOMALY" and not hyps) if negative else None,
        top1_subsystem=(bool(hyps) and hyps[0].subsystem == exp.subsystem) if diagnosable else None,
        top1_group=(bool(hyps) and hyps[0].group == exp.group) if diagnosable else None,
        top3_subsystem=any(h.subsystem == exp.subsystem for h in hyps[:3]) if diagnosable else None,
        owner_correct=(r.diagnosis is not None and r.diagnosis.owner == exp.owner) if (diagnosable and exp.owner) else None,
        abstained_correctly=(r.status == "NEEDS_MORE_EVIDENCE" or bool(r.diagnosis and r.diagnosis.needs_more_evidence))
        if exp.needs_more_evidence else None,
        onset_in_window=onset_ok if diagnosable else None,
        cause_marker_hit=marker_hit if diagnosable else None,
        evidence_ids_valid=all(e in known for e in cited_all),
        forbidden_free=not forbidden,
        keyword_hit=any(k.lower() in blob for k in exp.cause_keywords) if (diagnosable and exp.cause_keywords) else None,
        cost_usd=r.cost_usd, seconds=r.seconds, notes=[*r.issues, *[f"forbidden: {f}" for f in forbidden]],
    )


def aggregate(scores: list[Score]) -> dict[str, object]:
    def rate(name: str) -> str:
        vals = [getattr(s, name) for s in scores if getattr(s, name) is not None]
        return f"{sum(vals)}/{len(vals)}" if vals else "n/a"

    fields = ["detectors_exact", "no_case_on_negative", "top1_subsystem", "top1_group", "top3_subsystem",
              "owner_correct", "abstained_correctly", "onset_in_window", "cause_marker_hit", "evidence_ids_valid",
              "forbidden_free", "keyword_hit"]
    out: dict[str, object] = {f: rate(f) for f in fields}
    out["total_cost_usd"] = round(sum(s.cost_usd for s in scores), 4)
    out["mean_cost_usd"] = round(sum(s.cost_usd for s in scores) / max(1, len(scores)), 4)
    secs = sorted(s.seconds for s in scores)
    out["p50_seconds"] = secs[len(secs) // 2] if secs else 0
    out["p95_seconds"] = secs[min(len(secs) - 1, int(len(secs) * 0.95))] if secs else 0
    return out
