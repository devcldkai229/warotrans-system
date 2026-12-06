"""RAGAS scoring of the grounded chat: faithfulness, context precision/recall and factual correctness against the
scenario's reference answer. Uses ragas' collections API with an OpenAI client (judge model, cheap)."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

from openai import AsyncOpenAI

from warotrans_ai.config.settings import Settings


@dataclass
class RagasSample:
    scenario: str
    question: str
    answer: str
    contexts: list[str]
    reference: str


@dataclass
class RagasScore:
    scenario: str
    faithfulness: float | None
    context_precision: float | None
    context_recall: float | None
    factual_correctness: float | None
    error: str = ""


async def _score_one(sample: RagasSample, metrics: dict[str, object]) -> RagasScore:
    out = RagasScore(sample.scenario, None, None, None, None)
    try:
        if sample.answer.strip():
            out.faithfulness = float((await metrics["faithfulness"].ascore(  # type: ignore[attr-defined]
                user_input=sample.question, response=sample.answer, retrieved_contexts=sample.contexts)).value)
            out.factual_correctness = float((await metrics["factual"].ascore(  # type: ignore[attr-defined]
                response=sample.answer, reference=sample.reference)).value)
        out.context_precision = float((await metrics["precision"].ascore(  # type: ignore[attr-defined]
            user_input=sample.question, reference=sample.reference, retrieved_contexts=sample.contexts)).value)
        out.context_recall = float((await metrics["recall"].ascore(  # type: ignore[attr-defined]
            user_input=sample.question, retrieved_contexts=sample.contexts, reference=sample.reference)).value)
    except Exception as exc:  # noqa: BLE001 - one bad sample must not stop the report
        out.error = f"{type(exc).__name__}: {str(exc)[:200]}"
    return out


async def _score_all(samples: list[RagasSample], settings: Settings) -> list[RagasScore]:
    from ragas.llms import llm_factory
    from ragas.metrics.collections import ContextPrecisionWithReference, ContextRecall, FactualCorrectness, Faithfulness

    assert settings.openai_api_key is not None
    client = AsyncOpenAI(api_key=settings.openai_api_key.get_secret_value())
    llm = llm_factory(settings.model_judge, client=client)
    metrics = {"faithfulness": Faithfulness(llm=llm), "precision": ContextPrecisionWithReference(llm=llm),
               "recall": ContextRecall(llm=llm), "factual": FactualCorrectness(llm=llm, mode="f1")}
    sem = asyncio.Semaphore(4)

    async def guarded(s: RagasSample) -> RagasScore:
        async with sem:
            return await _score_one(s, metrics)

    return await asyncio.gather(*(guarded(s) for s in samples))


def score_samples(samples: list[RagasSample], settings: Settings) -> list[RagasScore]:
    return asyncio.run(_score_all(samples, settings))


def summarize(scores: list[RagasScore]) -> dict[str, float | int]:
    def mean(name: str) -> float:
        vals = [getattr(s, name) for s in scores if getattr(s, name) is not None]
        return round(sum(vals) / len(vals), 3) if vals else float("nan")

    return {"faithfulness": mean("faithfulness"), "context_precision": mean("context_precision"),
            "context_recall": mean("context_recall"), "factual_correctness": mean("factual_correctness"),
            "errors": sum(1 for s in scores if s.error)}
