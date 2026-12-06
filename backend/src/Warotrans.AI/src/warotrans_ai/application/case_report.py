"""A case as a readable Markdown report: what was detected, which evidence the AI used (with the original Recorder
event), its hypotheses for and against, the ticket, the chat history and the audit trail."""

from __future__ import annotations

from typing import Any

from warotrans_ai.domain.case import Case
from warotrans_ai.domain.evidence import EvidenceManifest


def _ev(manifest: EvidenceManifest, eid: str) -> str:
    if eid.startswith("series:"):
        s = manifest.series_by_id(eid[7:])
        return f"`{eid}` series {s.label} ({len(s.points)} points)" if s else f"`{eid}` (unknown series)"
    it = manifest.item(eid)
    if it is None:
        return f"`{eid}` **(not in the evidence: invalid citation)**"
    return f"`{eid}` {it.at:%H:%M:%S} [{it.kind.value}] {it.summary}"


def _cited(run: dict[str, Any]) -> list[str]:
    ids: list[str] = []

    def add(xs: Any) -> None:
        for x in xs or []:
            if isinstance(x, str) and x not in ids:
                ids.append(x)

    inv = run.get("investigation") or {}
    add(inv.get("onset_evidence_ids"))
    for f in inv.get("facts") or []:
        add(f.get("evidence_ids"))
    for h in (run.get("diagnosis") or {}).get("hypotheses") or []:
        add(h.get("supports"))
        add(h.get("refutes"))
    add(((run.get("resolution") or {}).get("engineering") or {}).get("evidence_ids"))
    for d in run.get("detectors") or []:
        add(d.get("evidence_ids"))
    return ids


def render(case: Case, manifest: EvidenceManifest, run: dict[str, Any] | None, chat: list[dict[str, Any]],
           ragas: dict[str, Any] | None = None) -> str:
    run = run or {}
    L: list[str] = [f"# {case.id}: {case.title}", ""]
    L += [f"- **Status:** {case.status.value} (loop stage {case.loop_stage})",
          f"- **Group / severity:** {case.group.value} / {case.severity.value}",
          f"- **Robots:** {', '.join(case.robots) or '-'}; **subjects:** {', '.join(case.subjects) or '-'}",
          f"- **Journal:** {case.journal_id or '-'}; window {case.window_from:%H:%M:%S}–{case.window_to:%H:%M:%S} UTC",
          f"- **IssueReport:** {case.issue_report_id or 'not created'}",
          f"- **AI run:** {run.get('status', '-')}, {run.get('cost_usd', 0):.4f} USD, {run.get('seconds', '-')} s", ""]

    L += ["## 1. Detected by rules (no AI)", ""]
    for d in run.get("detectors") or []:
        L.append(f"- **{d.get('code')}**: {d.get('title')}. {d.get('detail', '')}")
    if not run.get("detectors"):
        L.append(f"- {', '.join(case.detector_codes) or 'manual case'}")

    L += ["", "## 2. Evidence the AI received", "",
          f"{len(manifest.items)} items, {len(manifest.series)} series, clock quality {manifest.clock_quality.value}.", ""]
    if manifest.missing:
        L += ["**Missing (the AI was told so):**", *[f"- {m}" for m in manifest.missing], ""]
    cited = _cited(run)
    L += [f"**Evidence the AI cited ({len(cited)}):**", *[f"- {_ev(manifest, e)}" for e in cited], ""]

    inv = run.get("investigation") or {}
    if inv:
        L += ["## 3. What is abnormal, since when (Evidence Investigator)", "", inv.get("anomaly", ""), "",
              f"- Onset: {inv.get('onset_at', '-')}: {inv.get('onset_description', '')}"]
        for f in inv.get("facts") or []:
            L.append(f"- OBSERVED: {f.get('claim')} ({', '.join(f.get('evidence_ids') or [])})")
        if inv.get("missing_evidence"):
            L.append(f"- Missing: {'; '.join(inv['missing_evidence'])}")
        L.append("")

    diag = run.get("diagnosis") or {}
    if diag:
        L += ["## 4. Why (Diagnostician): hypotheses with evidence for and against", "",
              f"Owner: **{diag.get('owner')}**, severity {diag.get('severity')}, needs more evidence: "
              f"{diag.get('needs_more_evidence')}", "", diag.get("reasoning_summary", ""), ""]
        for h in diag.get("hypotheses") or []:
            L += [f"### {h.get('rank')}. {h.get('title')} ({h.get('group')} / {h.get('subsystem')})", "",
                  h.get("mechanism", ""), "",
                  "- Supports: " + ("; ".join(_ev(manifest, e) for e in h.get("supports") or []) or "none"),
                  "- Refutes: " + ("; ".join(_ev(manifest, e) for e in h.get("refutes") or []) or "none found"),
                  f"- Unknowns: {'; '.join(h.get('unknowns') or []) or '-'}",
                  f"- Test to confirm: {h.get('test_to_confirm', '-')}", ""]

    res = run.get("resolution") or {}
    if res:
        L += ["## 5. Ticket (Resolution Planner)", "", f"Owner **{res.get('owner')}**: {res.get('summary', '')}", ""]
        tech = res.get("technician")
        if tech:
            L += [f"**Technician checklist: {tech.get('title')}** (robot {tech.get('robot')})", ""]
            for s in tech.get("checklist") or []:
                L.append(f"{s.get('order')}. {s.get('instruction')}. Safety: {s.get('safety_precondition')}. "
                         f"Expect: {s.get('expected_observation')}")
            L += ["", f"Escalate if: {tech.get('escalate_if')}", ""]
        eng = res.get("engineering")
        if eng:
            L += [f"**Engineering defect: {eng.get('title')}**", "", f"- Module: `{eng.get('suspected_module')}`",
                  f"- Expected: {eng.get('expected_behaviour')}", f"- Observed: {eng.get('observed_behaviour')}",
                  "- Reproduction: " + " / ".join(eng.get("reproduction") or []),
                  f"- Regression test: {eng.get('regression_test')}", ""]
        ver = res.get("verification") or {}
        if ver:
            L += [f"**Verify:** {ver.get('method')}", *[f"- {c}" for c in ver.get("pass_criteria") or []],
                  f"- Monitoring: {ver.get('monitoring_window')}", ""]

    if run.get("issues"):
        L += ["## Validator notes", "", *[f"- {i}" for i in run["issues"]], ""]

    L += ["## 6. Chat with the AI about this case", ""]
    if not chat:
        L.append("(no questions asked)")
    for m in chat:
        if m.get("role") == "user":
            L += [f"**Q ({m.get('actor', '')}, {m.get('at', '')[11:19]}):** {m.get('text')}", ""]
        else:
            L.append("**A:** " + (m.get("answer") or ""))
            for s in m.get("sentences") or []:
                if s.get("evidence_ids"):
                    L.append(f"  - {s.get('text')} ← " + "; ".join(_ev(manifest, e) for e in s["evidence_ids"]))
            extra = []
            if m.get("dropped"):
                extra.append(f"{m['dropped']} uncited sentence(s) removed")
            if m.get("insufficient"):
                extra.append("the evidence does not answer this fully")
            if extra:
                L.append(f"  - _{'; '.join(extra)}_")
            L.append("")

    if ragas:
        L += ["## 7. Scores on this case", "", *[f"- {k}: {v}" for k, v in ragas.items()], ""]

    L += ["## Audit trail", "", *[f"- {a.at:%H:%M:%S} {a.actor}: {a.action} {a.detail}" for a in case.audit], ""]
    return "\n".join(L)
