"""Bedrock AgentCore Runtime entrypoint (HTTP contract: GET /ping, POST /invocations on port 8080).

Fixture mode: the caller sends the evidence manifest in the payload, so the runtime needs no network path to
WaroTrans (no VPC, no NAT). The OpenAI key is read once from Secrets Manager; it is never logged or returned.
"""

from __future__ import annotations

import os
from typing import Any

from fastapi import FastAPI, HTTPException
from pydantic import SecretStr

from warotrans_ai.application.run_investigation import run_investigation
from warotrans_ai.config.settings import Settings
from warotrans_ai.domain.evidence import EvidenceManifest
from warotrans_ai.infrastructure.llm.openai_gateway import OpenAIGateway

app = FastAPI(title="warotrans-ai-agentcore")
_gateway: OpenAIGateway | None = None


def _load_key() -> SecretStr:
    arn = os.environ.get("OPENAI_SECRET_ARN")
    if not arn:
        raise RuntimeError("OPENAI_SECRET_ARN is not set")
    import boto3  # imported lazily: local tests never need AWS

    value = boto3.client("secretsmanager").get_secret_value(SecretId=arn)["SecretString"]
    return SecretStr(value.strip())


def gateway() -> OpenAIGateway:
    global _gateway
    if _gateway is None:
        settings = Settings(OPENAI_API_KEY=_load_key(), AI_SPEND_LEDGER="/tmp/spend.jsonl")  # type: ignore[call-arg]
        _gateway = OpenAIGateway(settings)
    return _gateway


@app.get("/ping")
def ping() -> dict[str, str]:
    return {"status": "Healthy"}


@app.post("/invocations")
def invocations(payload: dict[str, Any]) -> dict[str, Any]:
    if "manifest" not in payload:
        raise HTTPException(status_code=400, detail="payload must contain 'manifest'")
    manifest = EvidenceManifest.model_validate(payload["manifest"])
    max_usd = min(float(payload.get("max_usd", 0.10)), 0.10)
    result = run_investigation(manifest, gateway(), max_usd=max_usd)
    return result.model_dump(mode="json")
