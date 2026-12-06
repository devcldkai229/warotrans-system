# AgentCore Runtime requires linux/arm64 and an HTTP server on 0.0.0.0:8080.
FROM --platform=linux/arm64 python:3.11-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY pyproject.toml ./
COPY src ./src
RUN pip install --no-cache-dir . boto3 && useradd -u 10001 app
USER app
EXPOSE 8080
CMD ["uvicorn", "warotrans_ai.interfaces.agentcore.app:app", "--host", "0.0.0.0", "--port", "8080"]
