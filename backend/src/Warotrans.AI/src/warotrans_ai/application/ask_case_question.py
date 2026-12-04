"""Use case: grounded chat about one case. BM25 retrieval over the manifest; every sentence must cite evidence;
uncited sentences are dropped (except an explicit statement that the evidence is insufficient)."""

from __future__ import annotations

from pydantic import BaseModel

from warotrans_ai.agents.context import SYSTEM_RULES, UNTRUSTED_CLOSE, UNTRUSTED_OPEN, render_series
from warotrans_ai.agents.validator.rules import forbidden_hits
from warotrans_ai.application.budget_guard import RunBudget
from warotrans_ai.application.ports import ModelGateway
from warotrans_ai.config.logging import redact
from warotrans_ai.domain.evidence import EvidenceItem, EvidenceManifest
from warotrans_ai.evidence.retrieval import ManifestRetriever

CHAT_PROMPT = """Role: CASE ASSISTANT for a Technician. Answer the question using only the retrieved evidence and the
case diagnosis. Write 1–5 short sentences; each sentence lists the evidence ids it relies on. State only what the
evidence says (times, values, statuses as written); do not add causes, components or numbers that are not in it.
Answer the question directly in the first sentence. If the evidence does not
answer the question, say so in one sentence with evidence_ids empty and set insufficient=true. Never propose changing
statuses, data, traffic or robots; you may suggest what to inspect or which evidence to collect."""


class Sentence(BaseModel):
    text: str
    evidence_ids: list[str]


class ChatOut(BaseModel):
    sentences: list[Sentence]
    insufficient: bool


class ChatAnswer(BaseModel):
    answer: str
    sentences: list[Sentence]
    contexts: list[str]           # retrieved evidence texts (used by RAGAS)
    retrieved_ids: list[str]
    dropped: int
    insufficient: bool
    cost_usd: float


def _context_line(i: EvidenceItem) -> str:
    text = f"{i.id} | {i.at.strftime('%H:%M:%S')} | {i.kind.value} | {i.robot or '-'} | {i.summary}"
    if i.untrusted_text:
        text += f"\n{UNTRUSTED_OPEN} {redact(i.untrusted_text)[:300]} {UNTRUSTED_CLOSE}"
    return text


def ask_case_question(manifest: EvidenceManifest, question: str, gateway: ModelGateway, *,
                      diagnosis_summary: str = "", key_evidence_ids: list[str] | None = None,
                      max_usd: float = 0.03) -> ChatAnswer:
    """`key_evidence_ids`: evidence the case already rests on (detector hits, onset, top hypothesis); always retrieved,
    so the answer can ground itself on the facts that matter, not only on lexical matches of the question."""
    retriever = ManifestRetriever(manifest)
    key = [i for i in (manifest.item(e) for e in key_evidence_ids or []) if i is not None]
    found = retriever.search(question, k=12)
    seen: set[str] = set()
    items = [i for i in [*key[:8], *found] if not (i.id in seen or seen.add(i.id))][:16]
    items.sort(key=lambda i: i.at)
    series = [render_series(s) for s in manifest.series]
    # Everything the model sees is context (RAGAS judges faithfulness against exactly this).
    contexts = [_context_line(i) for i in items] + series
    if diagnosis_summary:
        contexts.append(f"CASE DIAGNOSIS: {diagnosis_summary}")
    user = (f"QUESTION: {question}\n\nCASE DIAGNOSIS: {diagnosis_summary or 'not available'}\n\nRETRIEVED EVIDENCE:\n"
            + "\n".join(_context_line(i) for i in items) + "\n\nSERIES:\n" + "\n".join(series))
    budget = RunBudget(max_usd=max_usd, max_tokens=20_000)
    out = gateway.structured(system=SYSTEM_RULES + "\n" + CHAT_PROMPT, user=user, schema=ChatOut, purpose="chat",
                             budget=budget)
    known = manifest.ids()
    kept: list[Sentence] = []
    dropped = 0
    for s in out.sentences:
        s.evidence_ids = [e for e in s.evidence_ids if e in known]
        if forbidden_hits(s.text):
            dropped += 1
            continue
        if s.evidence_ids or (out.insufficient and not kept):
            kept.append(s)
        else:
            dropped += 1
    return ChatAnswer(answer=" ".join(s.text for s in kept), sentences=kept, contexts=contexts,
                      retrieved_ids=[i.id for i in items], dropped=dropped, insufficient=out.insufficient,
                      cost_usd=round(budget.spent_usd, 6))
