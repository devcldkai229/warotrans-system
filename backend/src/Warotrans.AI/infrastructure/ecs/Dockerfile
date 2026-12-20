# WaroTrans.AI on ECS (warotrans-system envs/demo/runtime): ONE image, two tasks.
#   API:    the default command (uvicorn on :8090, behind the ALB rule /api/ai/*, with AI_PATH_PREFIX=/api/ai)
#   worker: command ["python", "-m", "warotrans_ai.interfaces.worker.main"]
# linux/arm64 like the other images (the cluster runs t4g nodes). Build from this folder:
#   docker buildx build --platform linux/arm64 -f infrastructure/ecs/Dockerfile .
# No secret goes into the image: OPENAI_API_KEY, AI_SVC_PASSWORD and AI_DB_URL come from Secrets Manager at run time.
FROM python:3.11-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONPATH=/app \
    AI_SPEND_STORE=db
COPY pyproject.toml ./
COPY src ./src
RUN pip install --no-cache-dir . && useradd -u 10001 app
# The synthetic scenarios the API serves (GET /v1/scenarios, cases from a scenario); not the reports.
COPY evals/__init__.py ./evals/__init__.py
COPY evals/scenarios ./evals/scenarios
# How WaroTrans works (the cards lookup_knowledge answers from). The build fails when they cannot be read.
COPY knowledge ./knowledge
ENV AI_KNOWLEDGE_DIR=/app/knowledge
RUN python -c "from warotrans_ai.knowledge.cards import load_cards; n = len(load_cards()); print(n, 'knowledge cards'); assert n > 50"
USER app
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c "import urllib.request,os;urllib.request.urlopen('http://127.0.0.1:8090'+os.environ.get('AI_PATH_PREFIX','')+'/v1/health',timeout=4)" || exit 1
# The prefix (AI_PATH_PREFIX) is the app's own root_path; never uvicorn --root-path (it prepends it to every path).
CMD ["uvicorn", "warotrans_ai.interfaces.api.app:create_app", "--factory", "--host", "0.0.0.0", "--port", "8090"]
