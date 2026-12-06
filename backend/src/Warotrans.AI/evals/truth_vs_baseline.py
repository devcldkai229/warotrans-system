"""Re-analyse the Fault Injection Lab journals with the current engine and grade old vs new against the lab truth.

    python evals/truth_vs_baseline.py --gt <lab_ground_truth.psv> --baseline <baseline_cases.json> [--only IOT-01,NAV-01]
           [--journals id,id] [--limit N] [--save] [--out report.json] [--resume] [--dry]

Ground truth = the fault the lab injected (lab.fault-injected / lab.fault-cleared events, which the AI never sees),
read from the Recorder with the read-only service account. The evidence of each journal is fetched fresh from the
Recorder (the same manifest the product builds), so every journal is graded on its own evidence even when the product
folded it into an older case.

Grading (deterministic, on the top hypothesis H1 = title + mechanism):
- OBSERVABLE: the Truth Map (code, no model) has an abnormal node inside the fault window [injected - 2 s,
  cleared + 30 s]. A fault that left no trace cannot be diagnosed from the evidence; such journals are reported
  apart, not scored.
- lenient (the 2026-12-05 rubric): H1 names the fault's mechanism → 1; only H2/H3 → 0.5; else 0.
- strict: H1 names the mechanism (MUST), names none of the wrong mechanisms for that fault (MUST_NOT) and cites at
  least one evidence item inside the fault window → 1; the mechanism only in H2/H3 → 0.5; else 0.
--dry grades nothing and calls no model: it only prints the fault windows and observability (free).
Each row is written to --out as soon as it is graded (a crash keeps what was paid for); the full reports go to
<out>.bodies.jsonl. --resume skips journals already graded in --out.
--save stores the new run on the journal's case (the UI shows the latest run). Costs model credits: run only when asked.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

MUST = {
    "IOT-01": r"mqtt|offline|disconnect|connection|link|network|broker|mất kết nối|ngoại tuyến|mạng|kết nối",
    "IOT-02": r"lidar|/scan|scan topic|laser|sensor|cảm biến",
    "IOT-03": r"clock|time jump|timestamp|đồng hồ|thời gian hệ thống|nhảy thời gian|lệch thời gian",
    "NAV-01": r"abort|nav2|goal|điều hướng|đích",
    "NAV-02": r"never (start|move|drove|ran|execut)|not (start|mov|execut)|did not (move|drive|start)|frozen|stuck|stall|"
              r"không (được )?(di chuyển|chạy|khởi hành|bắt đầu|thực thi|thực hiện)|chưa (bắt đầu|thực thi|thực hiện)|"
              r"không (tạo|gửi)[^,.;]{0,25}(goal|mục tiêu)|no nav2 goal|never sen[dt][^,.;]{0,20}goal|"
              r"đứng yên|đóng băng|treo",
    "MAP-01": r"map|fingerprint|bundle|bản đồ",
    "TRA-01": r"phantom|ghost|reservation|reserved|occupied|occupan|held cells|giữ chỗ|đặt chỗ|chiếm (giữ|dụng)|bị chiếm|"
              r"ô (bị )?giữ|ảo",
    "OPS-01": r"host|backend|restart|khởi động lại|máy chủ",
    "OPS-02": r"scan|container|label|barcode|quét|thùng|nhãn",
    "OPS-03": r"confirm|staff|handover|operator|xác nhận|nhân viên|bàn giao|vận hành",
    "OPS-04": r"stale|late result|after (it was )?cancel|duplicate result|second result|contradict|kết quả (muộn|cũ|thứ hai|trễ)|"
              r"mâu thuẫn|trùng lặp|sau khi (bị )?(hủy|huỷ)|STALE_RESULT",
    "PR-01": r"hardware|motor|drive|breakdown|broke|phần cứng|động cơ|hỏng|bánh",
}
# Wrong mechanisms for the fault (on H1's title): blaming them is a wrong diagnosis even if a MUST word appears.
MUST_NOT = {
    "IOT-01": r"lidar|obstacle|vật cản",
    "IOT-02": r"\bmqtt\b|network|mạng|wi-?fi",
    "NAV-01": r"revoke|thu hồi|obstacle|vật cản",
    "NAV-02": r"obstacle|vật cản|traffic|giao thông|\bgrant|cấp quyền|quyền di chuyển|coordinator|điều phối",
    "MAP-01": r"obstacle|vật cản",
    "PR-01": r"network|mạng|mqtt|wi-?fi",
    "OPS-04": r"network|mạng|mqtt",
}
LENIENT = MUST
# What the lab injected (LabCatalog.cs), for the independent judge. The AI never sees these.
FAULTS = {
    "IOT-01": "The robot's gateway drops its MQTT connection and stays off the broker (robot offline).",
    "IOT-02": "The robot's lidar stops: /scan goes silent (sensor stale).",
    "IOT-03": "The robot's clock jumps forward by ~45 s.",
    "NAV-01": "The robot's gateway/Nav2 reports the next NAVIGATE goals as ABORTED (robot-side navigation aborts; "
              "not traffic).",
    "NAV-02": "The robot's gateway accepts the next MOVE but never starts driving (no Nav2 goal) until a timeout.",
    "MAP-01": "The robot proposes its plans with another map bundle fingerprint than the Host's (map mismatch).",
    "TRA-01": "A phantom reservation holds traffic cells on the robot's way, so it waits for cells nobody uses.",
    "OPS-01": "The backend (Host) is stopped and restarted while the trip runs.",
    "OPS-02": "Staff scans another container's label at a handover; the confirmation is refused.",
    "OPS-03": "Staff does not confirm a handover for several minutes.",
    "OPS-04": "The robot's gateway reports a result for a command after it was cancelled / already finished (a stale, "
              "contradicting second result).",
    "PR-01": "The robot's drive breaks down: it stops dead and reports ROBOT_DRIVE_FAULT (hardware breakdown).",
}
JUDGE_SYSTEM = """You grade an incident diagnosis made by an AI that could NOT see which fault a test bench injected.
You get the injected fault and the AI's ranked hypotheses. A simulated fault looks exactly like the real one, so a
diagnosis that names the same mechanism and layer as the injected fault is CORRECT even if it calls it a real defect
(e.g. "the gateway/Nav2 aborted the goals" for injected aborts). Verdict:
- CORRECT: H1 names the injected mechanism (same layer, same failing behaviour); hedging between two causes in the same
  layer is still CORRECT.
- PARTIAL: H1 is in the right layer but blames a different mechanism or stays vague, or the injected mechanism appears
  only in H2/H3.
- WRONG: H1 blames another layer (e.g. traffic for a robot-side fault, the network for a sensor fault) or a mechanism
  the injected fault does not produce.
Answer with the verdict and one short reason."""


def judge(gateway: Any, budget: Any, fault: str, hypotheses: list[dict[str, Any]], model: str | None) -> tuple[float, str]:
    from pydantic import BaseModel  # noqa: PLC0415

    class Verdict(BaseModel):
        reason: str
        verdict: str          # CORRECT | PARTIAL | WRONG

    hyps = "\n".join(f"H{k + 1}: {h.get('title', '')} — {h.get('mechanism', '')[:400]}"
                     for k, h in enumerate(hypotheses[:3])) or "(no hypothesis)"
    v = gateway.structured(system=JUDGE_SYSTEM, user=f"INJECTED FAULT ({fault}): {FAULTS.get(fault, fault)}\n\n"
                           f"AI HYPOTHESES:\n{hyps}", schema=Verdict, purpose="eval-judge", budget=budget, model=model)
    return {"CORRECT": 1.0, "PARTIAL": 0.5}.get(v.verdict.strip().upper(), 0.0), v.reason[:200]
WINDOW_BEFORE = timedelta(seconds=2)
WINDOW_AFTER = timedelta(seconds=30)


def _texts(hypotheses: list[dict[str, Any]]) -> list[str]:
    return [f"{h.get('title', '')} {h.get('mechanism', '')}" for h in hypotheses]


def grade_lenient(fault: str, hypotheses: list[dict[str, Any]]) -> float:
    pattern = re.compile(LENIENT.get(fault, r"$^"), re.I)
    texts = _texts(hypotheses)
    if texts and pattern.search(texts[0]):
        return 1.0
    return 0.5 if any(pattern.search(t) for t in texts[1:3]) else 0.0


# "…không do backend thu hồi grant" / "not due to traffic" rules a mechanism OUT; it must not count as blaming it.
# The cause word is required: "robot không gửi goal … do traffic" still blames traffic.
NEGATED = re.compile(r"(?:\b(?:không|not)\s+(?:phải\s+)?(?:do|vì|bởi|due to|caused by)|\brather than|\binstead of)"
                     r"[^,.;()]*", re.I)


def _affirmed(title: str) -> str:
    return NEGATED.sub(" ", title)


def grade_strict(fault: str, hypotheses: list[dict[str, Any]], in_window: set[str]) -> tuple[float, str]:
    must = re.compile(MUST.get(fault, r"$^"), re.I)
    must_not = re.compile(MUST_NOT[fault], re.I) if fault in MUST_NOT else None
    texts = _texts(hypotheses)
    if not texts:
        return 0.0, "no hypothesis"
    h1 = hypotheses[0]
    if must.search(texts[0]):
        if must_not is not None and must_not.search(_affirmed(str(h1.get("title", "")))):
            return 0.0, "H1 also blames a wrong mechanism"
        if in_window and not (set(h1.get("supports") or []) & in_window):
            return 0.0, "H1 cites no evidence from the fault window"
        return 1.0, "ok"
    if any(must.search(t) for t in texts[1:3]):
        return 0.5, "mechanism only in H2/H3"
    return 0.0, "mechanism not named"


def _parse(t: str) -> datetime:
    return datetime.fromisoformat(t.replace("Z", "+00:00"))


def fault_window(events: list[dict[str, Any]]) -> tuple[datetime | None, datetime | None, str]:
    start = end = None
    outcome = ""
    for e in events:
        et = str(e.get("eventType") or "")
        at = e.get("occurredAtUtc")
        if not at:
            continue
        if et == "lab.fault-injected" and start is None:
            start = _parse(at)
            ttl = ((e.get("payload") or {}).get("payload") or {}).get("ttlSeconds")
            end = start + timedelta(seconds=float(ttl or 120))
        elif et == "lab.fault-cleared" and start is not None:
            end = _parse(at)
            outcome = str(((e.get("payload") or {}).get("payload") or {}).get("outcome") or "")
    return start, end, outcome


def observable(tm: Any, start: datetime | None, end: datetime | None) -> tuple[bool, set[str], list[str]]:
    """(observable, evidence ids of abnormal nodes inside the window, their labels)."""
    if start is None or end is None:
        return True, set(), []
    a, b = start - WINDOW_BEFORE, end + WINDOW_AFTER
    nodes = [n for n in tm.nodes if n.first <= b and n.last >= a]
    return bool(nodes), {e for n in nodes for e in n.evidence_ids}, [f"{n.id} {n.label[:70]}" for n in nodes[:4]]


def _baseline_runs(path: Path) -> dict[str, list[dict[str, Any]]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    out: dict[str, list[dict[str, Any]]] = {}
    for c in data:
        jid = (c["case"].get("body") or {}).get("journal_id")
        runs = [(r.get("body") or r) for r in (c.get("runs") or [])]
        out.setdefault(jid, []).extend(r for r in runs if isinstance(r, dict) and r.get("diagnosis"))
    return out


def main() -> None:  # noqa: PLR0915 - a linear report script
    sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    ap = argparse.ArgumentParser()
    ap.add_argument("--gt", type=Path, required=True)
    ap.add_argument("--baseline", type=Path, required=True)
    ap.add_argument("--only", default="")
    ap.add_argument("--journals", default="")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--save", action="store_true")
    ap.add_argument("--dry", action="store_true")
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--skip-unobservable", action="store_true", help="no model run where the fault left no trace")
    ap.add_argument("--judge", action="store_true", help="also grade with an independent model (~0.0005 USD/case)")
    ap.add_argument("--out", type=Path, default=None)
    args = ap.parse_args()

    from warotrans_ai.agents.truth.truth_map import build_truth_map  # noqa: PLC0415
    from warotrans_ai.application.fleet_context import ServiceToken  # noqa: PLC0415
    from warotrans_ai.application.open_from_journal import fetch_manifest  # noqa: PLC0415
    from warotrans_ai.config.settings import get_settings  # noqa: PLC0415
    from warotrans_ai.detection.registry import run_detectors  # noqa: PLC0415
    from warotrans_ai.infrastructure.clients.host_client import HostClient  # noqa: PLC0415
    from warotrans_ai.infrastructure.clients.recorder_client import RecorderClient  # noqa: PLC0415
    from warotrans_ai.interfaces.api.deps import case_service  # noqa: PLC0415

    s = get_settings()
    recorder, host = RecorderClient(s.recorder_url), HostClient(s.host_url)
    token = ServiceToken(lambda: host.login(s.svc_user, s.svc_password.get_secret_value()))  # renewed every 10 min
    svc = case_service()
    baseline = _baseline_runs(args.baseline)
    cases_by_journal: dict[str, list[Any]] = {}
    for c in svc.repo.list_cases(limit=1000):
        cases_by_journal.setdefault(c.journal_id, []).append(c)
    only = {x.strip() for x in args.only.split(",") if x.strip()}
    journals = {x.strip() for x in args.journals.split(",") if x.strip()}
    rows: list[dict[str, Any]] = []
    if args.resume and args.out and args.out.exists():
        rows = [r for r in json.loads(args.out.read_text(encoding="utf-8")) if "new_strict" in r]
    graded_before = {r["journal"] for r in rows}
    bodies = args.out.with_suffix(".bodies.jsonl") if args.out else None

    def flush() -> None:
        if args.out:
            args.out.write_text(json.dumps(rows, ensure_ascii=False, indent=1, default=str), encoding="utf-8")

    done = 0
    for line in args.gt.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        jid, fault, title, robot, request, at = line.split("|")[:6]
        if (only and fault not in only) or (journals and not any(jid.startswith(j) for j in journals)):
            continue
        if jid in graded_before:
            continue
        start, end, outcome = fault_window(recorder.events(token(), jid))
        _replay, manifest = fetch_manifest(recorder, token(), jid)
        tm = build_truth_map(manifest, run_detectors(manifest))
        seen, window_ids, window_nodes = observable(tm, start, end)
        base = {"journal": jid, "fault": fault, "fault_title": title, "request": request,
                "injected": start.isoformat() if start else None, "cleared": end.isoformat() if end else None,
                "outcome": outcome, "observable": seen, "window_nodes": window_nodes,
                "cases": [c.id for c in cases_by_journal.get(jid, [])]}
        old = baseline.get(jid, [])
        old_h = ((old[-1] if old else {}).get("diagnosis") or {}).get("hypotheses") or []
        base["old_lenient"] = grade_lenient(fault, old_h) if old_h else None
        base["old_strict"] = grade_strict(fault, old_h, window_ids)[0] if old_h else None
        base["old_h1"] = old_h[0].get("title") if old_h else "-"
        if args.dry:
            print(f"{fault:7s} {jid[:8]} {start:%H:%M:%S}..{end:%H:%M:%S} {outcome:8s} observable={seen} "
                  f"cases={len(base['cases'])} | {'; '.join(window_nodes)[:150]}" if start and end else
                  f"{fault:7s} {jid[:8]} no lab window")
            rows.append(base)
            continue
        if args.skip_unobservable and not seen:
            rows.append({**base, "skipped": "unobservable"})
            continue
        if args.limit and done >= args.limit:
            break
        done += 1
        t = time.monotonic()
        try:
            result = svc.investigate_manifest(manifest, jid)
        except Exception as exc:  # a provider timeout on one journal must not end the whole run
            print(f"{fault:7s} {jid[:8]} ERROR {type(exc).__name__}: {str(exc)[:160]}", flush=True)
            continue
        body = result.model_dump(mode="json")
        case_ids = base["cases"]
        if args.save:                     # every case of the journal shows the new analysis
            for cid in case_ids:
                svc.repo.save_run(cid, result.run_id, result.status, result.cost_usd, body)
        new_h = (body.get("diagnosis") or {}).get("hypotheses") or []
        strict, why = grade_strict(fault, new_h, window_ids)
        crit = body.get("critique") or {}
        judged: dict[str, Any] = {}
        if args.judge:
            from warotrans_ai.application.budget_guard import RunBudget  # noqa: PLC0415

            jb = RunBudget(max_usd=0.02, max_tokens=20_000)
            judged["new_judge"], judged["new_judge_reason"] = judge(svc.gateway, jb, fault, new_h, s.model_judge)
            if old_h:
                judged["old_judge"], judged["old_judge_reason"] = judge(svc.gateway, jb, fault, old_h, s.model_judge)
        row = {**base, "new_lenient": grade_lenient(fault, new_h), "new_strict": strict, "strict_reason": why,
               "new_h1": (new_h[0].get("title") if new_h else "-"), "new_status": result.status,
               "new_cost": result.cost_usd, "seconds": round(time.monotonic() - t, 1),
               "rounds": (body.get("exploration") or {}).get("rounds"),
               "stop": (body.get("exploration") or {}).get("stop_reason"), "tools": len(body.get("tool_trace") or []),
               "coverage": (body.get("truth_map") or {}).get("coverage"), "critic": crit.get("verdict"),
               "code_checks": [o.get("problem", "")[:160] for o in crit.get("objections") or []
                               if str(o.get("problem", "")).startswith("(code check)")],
               "alternative": crit.get("strongest_alternative"), "issues": body.get("issues", [])[:6],
               "knowledge": body.get("knowledge_refs", [])[:6], **judged}
        rows.append(row)
        flush()
        if bodies is not None:
            with bodies.open("a", encoding="utf-8") as f:
                f.write(json.dumps({"journal": jid, "fault": fault, "body": body}, ensure_ascii=False,
                                   default=str) + "\n")
        print(f"{fault:7s} {jid[:8]} obs={seen} old {base['old_strict']} new {strict} ({why}) "
              f"judge old {judged.get('old_judge')} new {judged.get('new_judge')} "
              f"{result.cost_usd:.4f} USD {row['seconds']} s critic {row['critic']} checks {len(row['code_checks'])}\n"
              f"   old: {base['old_h1']}\n   new: {row['new_h1']}", flush=True)
    graded = [r for r in rows if "new_strict" in r]
    if graded:
        obs = [r for r in graded if r["observable"]]
        both = [r for r in obs if r["old_strict"] is not None]
        summary = {"cases": len(graded), "observable": len(obs), "unobservable": len(graded) - len(obs),
                   "new_strict_observable": sum(r["new_strict"] for r in obs),
                   "new_lenient_observable": sum(r["new_lenient"] for r in obs),
                   "with_baseline": len(both), "old_strict_on_those": sum(r["old_strict"] for r in both),
                   "new_strict_on_those": sum(r["new_strict"] for r in both),
                   "critic_revise": sum(1 for r in graded if r["critic"] == "REVISE"),
                   "new_judge_observable": sum(r.get("new_judge") or 0 for r in obs),
                   "old_judge_on_those": sum(r.get("old_judge") or 0 for r in both),
                   "new_judge_on_those": sum(r.get("new_judge") or 0 for r in both),
                   "seconds_avg": round(sum(r["seconds"] for r in graded) / len(graded), 1),
                   "new_cost": round(sum(r["new_cost"] for r in graded), 4)}
        print(json.dumps(summary))
        rows.append({"summary": summary})
    flush()


if __name__ == "__main__":
    main()
