"""AWS: the ALB forwards /api/ai/v1/... unchanged, so the API must answer under AI_PATH_PREFIX and still without it.
Tested through a real uvicorn server: uvicorn's own --root-path prepends the prefix and broke this (2026-12-04)."""

import socket
import threading
import time

import httpx
import pytest
import uvicorn


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture()
def server(monkeypatch):
    monkeypatch.setenv("AI_PATH_PREFIX", "/api/ai")
    from warotrans_ai.interfaces.api.app import create_app

    port = _free_port()
    srv = uvicorn.Server(uvicorn.Config(create_app(), host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=srv.run, daemon=True)
    thread.start()
    for _ in range(100):
        if srv.started:
            break
        time.sleep(0.05)
    yield f"http://127.0.0.1:{port}"
    srv.should_exit = True
    thread.join(timeout=5)


def test_the_api_answers_under_the_prefix_and_without_it(server):
    assert httpx.get(f"{server}/api/ai/v1/health").status_code == 200
    assert httpx.get(f"{server}/api/ai/v1/detectors").status_code == 200
    assert httpx.get(f"{server}/v1/health").status_code == 200
