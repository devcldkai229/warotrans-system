"""AgentCore HTTP contract: /ping healthy, /invocations validates its payload before touching AWS or a model."""

from fastapi.testclient import TestClient

from warotrans_ai.interfaces.agentcore.app import app


def test_ping_and_payload_validation() -> None:
    c = TestClient(app)
    assert c.get("/ping").json() == {"status": "Healthy"}
    assert c.post("/invocations", json={"scenario": "B1"}).status_code == 400
