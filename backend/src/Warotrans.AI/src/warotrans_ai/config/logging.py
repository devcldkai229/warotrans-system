"""Structured JSON logging with a redaction filter for secrets."""

from __future__ import annotations

import logging
import re
from typing import Any

import structlog

_SECRET = re.compile(r"(sk-[A-Za-z0-9_\-]{12,}|Bearer\s+[A-Za-z0-9._\-]+|password=[^\s&]+)", re.IGNORECASE)


def redact(text: str) -> str:
    return _SECRET.sub("[REDACTED]", text)


def _redact_processor(_: Any, __: str, event: dict[str, Any]) -> dict[str, Any]:
    return {k: redact(v) if isinstance(v, str) else v for k, v in event.items()}


def configure_logging(level: int = logging.INFO) -> None:
    logging.basicConfig(level=level, format="%(message)s")
    structlog.configure(
        processors=[structlog.processors.TimeStamper(fmt="iso"), _redact_processor, structlog.processors.JSONRenderer()],
        wrapper_class=structlog.make_filtering_bound_logger(level),
    )
