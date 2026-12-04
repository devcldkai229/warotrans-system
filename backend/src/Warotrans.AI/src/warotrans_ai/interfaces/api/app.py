"""FastAPI application factory (control plane). Long model work runs in background threads; the API answers fast."""

from __future__ import annotations

import os
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from warotrans_ai.config.logging import configure_logging
from warotrans_ai.detection.registry import detector_catalog
from warotrans_ai.domain.errors import ApprovalInvalid, BudgetExceeded, DomainError, InvalidTransition, NotFound, StaleVersion
from warotrans_ai.interfaces.api.routers import cases, interaction

_STATUS = {NotFound: 404, InvalidTransition: 409, StaleVersion: 409, ApprovalInvalid: 409, BudgetExceeded: 402}


def create_app() -> FastAPI:
    configure_logging()
    # Behind a proxy that does NOT strip the prefix (the AWS ALB forwards /api/ai/v1/... as is): AI_PATH_PREFIX=/api/ai.
    # The app's own root_path makes routing drop that prefix, and paths without it still work (the web's dev proxy
    # strips it). Not uvicorn's --root-path: that one PREPENDS the prefix to every path (uvicorn >= 0.30), so /api/ai/v1/health
    # gave 404 (container test 2026-12-04).
    prefix = os.environ.get("AI_PATH_PREFIX", "").rstrip("/")
    app = FastAPI(title="WaroTrans.AI", version="0.1.0", docs_url="/v1/docs", openapi_url="/v1/openapi.json",
                  root_path=prefix)
    app.include_router(cases.router)
    app.include_router(interaction.router)

    @app.exception_handler(DomainError)
    async def domain_error(_: Request, exc: DomainError) -> JSONResponse:
        status = next((code for cls, code in _STATUS.items() if isinstance(exc, cls)), 400)
        return JSONResponse(status_code=status, media_type="application/problem+json",
                            content={"type": f"https://warotrans.ai/problems/{exc.code}", "title": exc.code,
                                     "status": status, "detail": str(exc), "code": exc.code})

    @app.get("/v1/health")
    def health() -> dict[str, Any]:
        return {"status": "ok"}

    @app.get("/v1/detectors")
    def detectors() -> dict[str, Any]:
        return {"items": detector_catalog()}

    @app.get("/v1/scenarios")
    def scenarios() -> dict[str, Any]:
        from evals.scenarios import all_scenarios

        return {"items": [{"id": s.id, "title": s.title, "category": s.category} for s in all_scenarios()]}

    return app
