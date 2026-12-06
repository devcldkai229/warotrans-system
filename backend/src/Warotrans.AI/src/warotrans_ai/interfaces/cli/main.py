"""warotrans-ai CLI.

    warotrans-ai case list
    warotrans-ai case export <case-id> [--out docs/lab-reports/<date>]
    warotrans-ai case export-all [--since-hours 12] [--out ...]
    warotrans-ai knowledge import [--no-embed]     cards → pgvector (AI_KNOWLEDGE_DB_URL)
    warotrans-ai knowledge search "<question>"     what an investigation would read
"""

from __future__ import annotations

import argparse
from datetime import UTC, datetime, timedelta
from pathlib import Path

from warotrans_ai.application.case_report import render
from warotrans_ai.config.settings import get_settings
from warotrans_ai.infrastructure.db.repository import Repository

ROOT = Path(__file__).resolve().parents[4]


def _export(repo: Repository, case_id: str, out: Path) -> Path:
    case = repo.get_case(case_id)
    body = render(case, repo.latest_manifest(case_id), repo.latest_run(case_id), repo.chat(case_id))
    out.mkdir(parents=True, exist_ok=True)
    path = out / f"{case_id}.md"
    path.write_text(body, encoding="utf-8")
    return path


def _knowledge(args: argparse.Namespace) -> None:
    from warotrans_ai.application.budget_guard import make_ledger  # noqa: PLC0415
    from warotrans_ai.knowledge.cards import knowledge_version, load_cards  # noqa: PLC0415
    from warotrans_ai.knowledge.service import KnowledgeBase, OpenAIEmbedder  # noqa: PLC0415

    s = get_settings()
    engine = None
    if s.spend_store.strip().lower() == "db" and s.db_url:
        from sqlalchemy import create_engine  # noqa: PLC0415

        engine = create_engine(s.db_url)
    ledger = make_ledger(s.spend_store, s.spend_ledger, s.total_usd_budget, engine)
    if args.op == "import":
        from warotrans_ai.knowledge.store import PgKnowledgeStore  # noqa: PLC0415

        if not s.knowledge_db_url:
            raise SystemExit("AI_KNOWLEDGE_DB_URL is not set (see infrastructure/knowledge/docker-compose.yml)")
        embed = None
        if not args.no_embed and s.openai_api_key is not None:
            embed = OpenAIEmbedder(s.openai_api_key.get_secret_value(), s.embedding_model, ledger)
        store = PgKnowledgeStore(s.knowledge_db_url)
        result = store.import_cards(load_cards(), embed, s.embedding_model, knowledge_version())
        print(result, store.stats())
        return
    kb = KnowledgeBase.from_settings(s, ledger)
    print(f"mode: {kb.mode}, {len(kb.cards)} cards")
    for h in kb.search(args.query, args.k):
        print(f"{h.score:.4f} {'+'.join(h.via):22s} {h.card.id:40s} {h.card.title}")


def main() -> None:
    ap = argparse.ArgumentParser(prog="warotrans-ai")
    sub = ap.add_subparsers(dest="cmd", required=True)
    case = sub.add_parser("case").add_subparsers(dest="op", required=True)
    case.add_parser("list")
    ex = case.add_parser("export")
    ex.add_argument("case_id")
    ex.add_argument("--out", type=Path, default=None)
    ea = case.add_parser("export-all")
    ea.add_argument("--since-hours", type=float, default=12)
    ea.add_argument("--out", type=Path, default=None)
    kn = sub.add_parser("knowledge").add_subparsers(dest="op", required=True)
    ki = kn.add_parser("import")
    ki.add_argument("--no-embed", action="store_true", help="full-text and keys only (no OpenAI call)")
    ks = kn.add_parser("search")
    ks.add_argument("query")
    ks.add_argument("-k", type=int, default=5)
    args = ap.parse_args()
    if args.cmd == "knowledge":
        _knowledge(args)
        return
    repo = Repository(get_settings().db_url)
    out = args.out if getattr(args, "out", None) else ROOT / "docs" / "lab-reports" / f"{datetime.now(UTC):%Y-%m-%d}"
    if args.op == "list":
        for c in repo.list_cases():
            print(f"{c.id}  {c.status.value:20s} {c.created_at:%m-%d %H:%M}  {', '.join(c.detector_codes)[:50]:50s}  {c.title}")
    elif args.op == "export":
        print(_export(repo, args.case_id, out))
    else:
        since = datetime.now(UTC) - timedelta(hours=args.since_hours)
        rows = []
        for c in repo.list_cases(limit=500):
            if c.created_at >= since:
                p = _export(repo, c.id, out)
                rows.append(f"| [{c.id}]({p.name}) | {c.status.value} | {', '.join(c.detector_codes)} | {c.title} |")
        index = out / "INDEX.md"
        index.write_text("# AI cases\n\n| Case | Status | Detectors | Title |\n|---|---|---|---|\n" + "\n".join(rows) + "\n",
                         encoding="utf-8")
        print(index, len(rows), "cases")


if __name__ == "__main__":
    main()
