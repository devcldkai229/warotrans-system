"""warotrans-ai CLI.

    warotrans-ai case list
    warotrans-ai case export <case-id> [--out docs/lab-reports/<date>]
    warotrans-ai case export-all [--since-hours 12] [--out ...]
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
    args = ap.parse_args()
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
