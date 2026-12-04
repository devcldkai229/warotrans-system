PY=.venv/Scripts/python
lint:
	$(PY) -m ruff check src tests evals
types:
	$(PY) -m mypy src
test:
	$(PY) -m pytest -q -m "not model and not e2e"
eval-offline:
	$(PY) -m evals.runners.run_offline
eval-model:
	$(PY) -m evals.runners.run_model
run-api:
	$(PY) -m uvicorn warotrans_ai.interfaces.api.app:create_app --factory --port 8090
run-worker:
	$(PY) -m warotrans_ai.interfaces.worker.main
