"""Run the same scenarios locally and on the AgentCore Runtime; compare the decisions, latency and cost.

    python -m evals.runners.compare_agentcore --arn <runtime arn> [--only B1,C1,N2,X1,X2]
The runtime is invoked through the AWS CLI (no boto3 needed locally). Fixture mode: the manifest is in the payload.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import tempfile
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path

from evals.metrics.deterministic import aggregate, score
from evals.scenarios import by_id
from warotrans_ai.application.budget_guard import SpendLedger
from warotrans_ai.application.run_investigation import InvestigationResult, run_investigation
from warotrans_ai.config.settings import get_settings
from warotrans_ai.infrastructure.llm.openai_gateway import OpenAIGateway

REPORTS = Path(__file__).resolve().parents[1] / "reports"


def invoke_remote(arn: str, region: str, manifest: dict[str, object]) -> tuple[InvestigationResult, float]:
    with tempfile.TemporaryDirectory() as tmp:
        body, out = Path(tmp) / "payload.json", Path(tmp) / "out.json"
        body.write_text(json.dumps({"manifest": manifest}), encoding="utf-8")
        started = time.monotonic()
        subprocess.run(
            ["aws", "bedrock-agentcore", "invoke-agent-runtime", "--agent-runtime-arn", arn, "--region", region,
             "--runtime-session-id", f"cmp-{uuid.uuid4().hex}", "--content-type", "application/json",
             "--accept", "application/json", "--payload", f"fileb://{body}", "--cli-read-timeout", "300", str(out)],
            check=True, capture_output=True, text=True)
        seconds = time.monotonic() - started
        return InvestigationResult.model_validate_json(out.read_text(encoding="utf-8")), seconds


def decision(r: InvestigationResult) -> dict[str, object]:
    top = r.diagnosis.hypotheses[0] if r.diagnosis and r.diagnosis.hypotheses else None
    return {"status": r.status, "detectors": sorted(d.code for d in r.detectors),
            "group": top.group.value if top else None, "subsystem": top.subsystem.value if top else None,
            "owner": r.diagnosis.owner.value if r.diagnosis and r.diagnosis.owner else None}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--arn", required=True)
    ap.add_argument("--region", default="ap-southeast-1")
    ap.add_argument("--only", default="B1,C1,N2,X1,X2")
    args = ap.parse_args()
    settings = get_settings()
    gateway = OpenAIGateway(settings, SpendLedger(settings.spend_ledger, settings.total_usd_budget))
    rows, local_scores, remote_scores = [], [], []
    for sid in [x.strip() for x in args.only.split(",") if x.strip()]:
        s = by_id(sid)
        local = run_investigation(s.manifest, gateway, max_usd=settings.max_usd_per_run)
        remote, wall = invoke_remote(args.arn, args.region, s.manifest.model_dump(mode="json"))
        ls, rs = score(s, local), score(s, remote)
        local_scores.append(ls)
        remote_scores.append(rs)
        dl, dr = decision(local), decision(remote)
        rows.append({"scenario": sid, "local": dl, "agentcore": dr, "same_decision": dl == dr,
                     "local_seconds": local.seconds, "agentcore_seconds": round(wall, 2),
                     "local_usd": local.cost_usd, "agentcore_usd": remote.cost_usd,
                     "agentcore_validator_issues": remote.issues})
        print(json.dumps(rows[-1], ensure_ascii=False))
    out = REPORTS / f"{datetime.now(UTC):%Y%m%dT%H%M%S}-agentcore"
    out.mkdir(parents=True, exist_ok=True)
    summary = {"rows": rows, "same_decision": f"{sum(r['same_decision'] for r in rows)}/{len(rows)}",
               "local": aggregate(local_scores), "agentcore": aggregate(remote_scores)}
    (out / "results.json").write_text(json.dumps(summary, indent=1, default=str), encoding="utf-8")
    print(json.dumps({k: summary[k] for k in ("same_decision",)}, indent=1), out)


if __name__ == "__main__":
    main()
