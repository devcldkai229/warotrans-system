"""Validated settings from the environment / .env. Secrets are SecretStr: they never appear in repr or logs."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

_ROOT = Path(__file__).resolve().parents[3]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=_ROOT / ".env", env_file_encoding="utf-8", extra="ignore")

    openai_api_key: SecretStr | None = Field(default=None, alias="OPENAI_API_KEY")
    db_url: str = Field(default="", alias="AI_DB_URL")
    host_url: str = Field(default="http://127.0.0.1:5090", alias="AI_HOST_URL")
    recorder_url: str = Field(default="http://127.0.0.1:5095", alias="AI_RECORDER_URL")
    web_base_url: str = Field(default="http://localhost:5173", alias="AI_WEB_BASE_URL")   # links in Jira tickets
    svc_user: str = Field(default="svc-ai", alias="AI_SVC_USER")
    svc_password: SecretStr | None = Field(default=None, alias="AI_SVC_PASSWORD")
    model_fast: str = Field(default="gpt-4.1-mini", alias="AI_MODEL_FAST")
    model_judge: str = Field(default="gpt-4.1-mini", alias="AI_MODEL_JUDGE")
    model_reasoning: str = Field(default="", alias="AI_MODEL_REASONING")
    max_run_seconds: float = Field(default=120, alias="AI_MAX_RUN_SECONDS")
    max_tool_calls: int = Field(default=25, alias="AI_MAX_TOOL_CALLS")
    max_tokens: int = Field(default=60_000, alias="AI_MAX_TOKENS")
    max_usd_per_run: float = Field(default=0.10, alias="AI_MAX_USD_PER_RUN")
    total_usd_budget: float = Field(default=5.0, alias="AI_TOTAL_USD_BUDGET")
    allow_source_read: bool = Field(default=False, alias="AI_ALLOW_SOURCE_READ")
    spend_ledger: Path = Field(default=_ROOT / "evals" / "reports" / "spend.jsonl", alias="AI_SPEND_LEDGER")
    # "file" (the JSONL above, laptop) or "db" (table ai.model_spend): a container loses its files on every restart,
    # and the total budget with them (AWS, 2026-12-04).
    spend_store: str = Field(default="file", alias="AI_SPEND_STORE")


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
