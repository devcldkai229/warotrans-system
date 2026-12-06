"""API dependencies: settings, services and the caller (validated by the WaroTrans Host, which owns the key)."""

from __future__ import annotations

import time
from dataclasses import dataclass
from functools import lru_cache

from fastapi import Depends, Header, HTTPException

from warotrans_ai.application.budget_guard import make_ledger
from warotrans_ai.application.case_service import CaseService
from warotrans_ai.config.settings import Settings, get_settings
from warotrans_ai.infrastructure.clients.host_client import HostClient, HostError
from warotrans_ai.infrastructure.clients.recorder_client import RecorderClient
from warotrans_ai.infrastructure.db.repository import Repository
from warotrans_ai.infrastructure.llm.openai_gateway import OpenAIGateway

# Incident cases are the robot side's work: an Administrator or a Technician (WaroTrans roles, no permission list).
INCIDENT_ROLES: tuple[str, ...] = ("ADMIN", "TECHNICIAN")


@dataclass(frozen=True)
class Caller:
    user_id: str
    username: str
    role: str
    token: str


@lru_cache(maxsize=1)
def repository() -> Repository:
    repo = Repository(get_settings().db_url)
    repo.migrate()
    return repo


@lru_cache(maxsize=1)
def host_client() -> HostClient:
    return HostClient(get_settings().host_url)


@lru_cache(maxsize=1)
def recorder_client() -> RecorderClient:
    return RecorderClient(get_settings().recorder_url)


@lru_cache(maxsize=1)
def case_service() -> CaseService:
    s = get_settings()
    repo = repository()
    ledger = make_ledger(s.spend_store, s.spend_ledger, s.total_usd_budget, repo.engine)
    from warotrans_ai.application.fleet_context import fleet_factory  # noqa: PLC0415
    from warotrans_ai.knowledge.service import KnowledgeBase  # noqa: PLC0415

    return CaseService(repo, OpenAIGateway(s, ledger), s, host_client(), KnowledgeBase.from_settings(s, ledger),
                       fleet_factory(s, recorder_client(), host_client()))


_CACHE: dict[str, tuple[float, Caller]] = {}


def current_caller(authorization: str = Header(default=""), settings: Settings = Depends(get_settings)) -> Caller:
    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        raise HTTPException(401, "missing bearer token")
    hit = _CACHE.get(token)
    if hit and hit[0] > time.monotonic():
        return hit[1]
    try:
        info = host_client().introspect(token)
        if info is not None:       # the Host says who this token belongs to and which role it has
            caller = Caller(user_id=str(info.get("subject")), username=str(info.get("username")),
                            role=str(info.get("role", "")).upper(), token=token)
        else:
            me = host_client().current_account(token)
            caller = Caller(user_id=str(me.get("id")), username=str(me.get("username")),
                            role=str(me.get("role", "")).upper(), token=token)
    except HostError as exc:
        raise HTTPException(401, str(exc)) from exc
    _CACHE[token] = (time.monotonic() + 60, caller)
    return caller


def require_roles(*roles: str):  # type: ignore[no-untyped-def]
    def check(caller: Caller = Depends(current_caller)) -> Caller:
        if caller.role not in roles:
            raise HTTPException(403, f"role {caller.role or '?'} may not do this")
        return caller

    return check
