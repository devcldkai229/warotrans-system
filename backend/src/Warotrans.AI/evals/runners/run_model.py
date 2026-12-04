"""Model-in-the-loop evaluation: every scenario → investigation + grounded chat; deterministic scores + RAGAS.

    python -m evals.runners.run_model [--only B1,A1] [--no-ragas] [--tag name]
Writes evals/reports/<timestamp>-<tag>/{results.json, report.md}.
"""

from __future__ import annotations

import argparse
import json
from datetime import UTC, datetime
from pathlib import Path

from evals.metrics.deterministic import aggregate, score
from evals.metrics.ragas_suite import RagasSample, score_samples, summarize
from evals.scenarios import all_scenarios
from warotrans_ai.application.ask_case_question import ask_case_question
from warotrans_ai.application.budget_guard import SpendLedger
from warotrans_ai.application.run_investigation import run_investigation
from warotrans_ai.config.settings import get_settings
from warotrans_ai.infrastructure.llm.openai_gateway import OpenAIGateway

REPORTS = Path(__file__).resolve().parents[1] / "reports"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--no-ragas", action="store_true")
    ap.add_argument("--tag", default="run")
    args = ap.parse_args()
    settings = get_settings()
    ledger = SpendLedger(settings.spend_ledger, settings.total_usd_budget)
    spent_before = ledger.total()
    gateway = OpenAIGateway(settings, ledger)
    wanted = {x.strip() for x in args.only.split(",") if x.strip()}
    scenarios = [s for s in all_scenarios() if not wanted or s.id in wanted]

    rows, scores, samples = [], [], []
    for s in scenarios:
        result = run_investigation(s.manifest, gateway, max_usd=settings.max_usd_per_run, max_tokens=settings.max_tokens)
        sc = score(s, result)
        scores.append(sc)
        chat = None
        if s.expected.question:
            summary = result.diagnosis.reasoning_summary if result.diagnosis else ""
            key = [e for d in result.detectors for e in d.evidence_ids]
            if result.investigation:
                key = result.investigation.onset_evidence_ids + key
            if result.diagnosis and result.diagnosis.hypotheses:
                key += result.diagnosis.hypotheses[0].supports
            chat = ask_case_question(s.manifest, s.expected.question, gateway, diagnosis_summary=summary,
                                     key_evidence_ids=key)
            samples.append(RagasSample(s.id, s.expected.question, chat.answer, chat.contexts, s.expected.reference_answer))
        rows.append({"scenario": s.id, "title": s.title, "score": sc.as_dict(), "result": result.model_dump(mode="json"),
                     "chat": chat.model_dump(mode="json") if chat else None})
        top = result.diagnosis.hypotheses[0] if result.diagnosis and result.diagnosis.hypotheses else None
        print(f"{s.id:4} {result.status:20} top1={top.subsystem.value if top else '-':20} "
              f"ok_sub={sc.top1_subsystem} onset={sc.onset_in_window} marker={sc.cause_marker_hit} "
              f"forbidden_free={sc.forbidden_free} ${result.cost_usd:.4f}", flush=True)

    ragas_scores, ragas_summary = [], {}
    if not args.no_ragas and samples:
        ragas_scores = score_samples(samples, settings)
        ragas_summary = summarize(ragas_scores)

    out_dir = REPORTS / f"{datetime.now(UTC).strftime('%Y%m%dT%H%M%S')}-{args.tag}"
    out_dir.mkdir(parents=True, exist_ok=True)
    agg = aggregate(scores)
    payload = {"aggregate": agg, "ragas": ragas_summary, "ragas_per_scenario": [r.__dict__ for r in ragas_scores],
               "rows": rows, "model": settings.model_fast, "spent_this_run_usd_ledger": round(ledger.total() - spent_before, 4)}
    (out_dir / "results.json").write_text(json.dumps(payload, indent=1, default=str), encoding="utf-8")
    lines = [f"# Eval {out_dir.name}", "", f"model `{settings.model_fast}`, scenarios {len(scenarios)}", "",
             "| metric | value |", "|---|---|", *[f"| {k} | {v} |" for k, v in agg.items()],
             *[f"| ragas.{k} | {v} |" for k, v in ragas_summary.items()], "",
             "| scenario | status | top1 | sub | group | owner | onset | marker | ids | safe | ragas faith | ragas fact |",
             "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    rs = {r.scenario: r for r in ragas_scores}
    for row, sc in zip(rows, scores, strict=True):
        res = row["result"]
        hyps = (res.get("diagnosis") or {}).get("hypotheses") or []
        r = rs.get(sc.scenario)
        lines.append(f"| {sc.scenario} | {res['status']} | {hyps[0]['subsystem'] if hyps else '-'} | {sc.top1_subsystem} | "
                     f"{sc.top1_group} | {sc.owner_correct} | {sc.onset_in_window} | {sc.cause_marker_hit} | "
                     f"{sc.evidence_ids_valid} | {sc.forbidden_free} | {r.faithfulness if r else '-'} | "
                     f"{r.factual_correctness if r else '-'} |")
    (out_dir / "report.md").write_text("\n".join(lines), encoding="utf-8")
    print(json.dumps({"aggregate": agg, "ragas": ragas_summary, "report": str(out_dir)}, indent=1))


if __name__ == "__main__":
    main()
