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
    # Text people read (diagnosis, hypotheses, steps, tickets): "vi" or "en". Chat answers in the question's language.
    output_language: str = Field(default="vi", alias="AI_OUTPUT_LANGUAGE")
    # Hours from UTC of the people's clock (Vietnam +7). Evidence stays UTC; text quotes the local time. 0 = UTC only.
    display_utc_offset_hours: float = Field(default=7.0, alias="AI_DISPLAY_UTC_OFFSET_HOURS")
    max_run_seconds: float = Field(default=900, alias="AI_MAX_RUN_SECONDS")
    max_tool_calls: int = Field(default=200, alias="AI_MAX_TOOL_CALLS")
    # 0 = no cap per run (tokens, USD). The total spend cap below stays.
    max_tokens: int = Field(default=0, alias="AI_MAX_TOKENS")
    max_usd_per_run: float = Field(default=0.0, alias="AI_MAX_USD_PER_RUN")
    total_usd_budget: float = Field(default=1000.0, alias="AI_TOTAL_USD_BUDGET")
    allow_source_read: bool = Field(default=False, alias="AI_ALLOW_SOURCE_READ")
    spend_ledger: Path = Field(default=_ROOT / "evals" / "reports" / "spend.jsonl", alias="AI_SPEND_LEDGER")
    # "file" (the JSONL above, laptop) or "db" (table ai.model_spend): a container loses its files on every restart,
    # and the total budget with them (AWS, 2026-12-04).
    spend_store: str = Field(default="file", alias="AI_SPEND_STORE")
    # Knowledge base (pgvector, its own container: infrastructure/knowledge). Empty = in-memory search over the cards.
    knowledge_db_url: str = Field(default="", alias="AI_KNOWLEDGE_DB_URL")
    embedding_model: str = Field(default="text-embedding-3-small", alias="AI_EMBEDDING_MODEL")
    # "truth" = the agent that explores the evidence with tools, builds a Truth Map and is checked by a critic;
    # "pipeline" = the four fixed model calls of 2026-11 (kept to compare).
    investigator: str = Field(default="truth", alias="AI_INVESTIGATOR")
    # Hard limits of the truth agent's tool loop (beside the USD/token budget and AI_MAX_RUN_SECONDS).
    max_agent_turns: int = Field(default=12, alias="AI_MAX_AGENT_TURNS")
    # Patrol: the worker also opens a case when no detector fires but the Truth Map holds serious abnormal events.
    patrol: bool = Field(default=True, alias="AI_PATROL")


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
