# Claude Code contract — WaroTrans.AI

Read `SYSTEM_DESIGN.md` (v2) in full before any change. It is the authority. If code and design disagree, report the conflict; never change a WaroTrans business rule silently.

## Where this code lives

- The folder is `warotrans-system/backend/src/Warotrans.AI/`. It is in the monorepo `.gitignore` and is **never committed or pushed** with WaroTrans.
- Version this folder with its own nested Git (`git init` inside it). Never `git add -f` it to the parent repository.
- WaroTrans must build and run without this folder. No .NET project may reference it.
- Changes WaroTrans itself needs (`SYSTEM_DESIGN.md` §15 phase A+) are made in the WaroTrans repositories, with tests, on a branch, like any other feature.

## Work in phases and stop after each one

Phases are 0, A, A+, B, C, D (`SYSTEM_DESIGN.md` §15).
- Do only the phase the user asked for.
- At its end, run its acceptance tests, report the results (passed, failed, not run, with output), and **stop for the user's review**.
- Never start the next phase on your own.

## Phase 0: audit before code

1. Print the branches and full SHAs of `warotrans-system`, `warotrans`, `warotrans-rbt2`.
2. Re-check every row of `SYSTEM_DESIGN.md` §2 against the current code, citing file:line. Write `docs/source-inventory/CODE_AUDIT.md` with statuses `EXISTS`, `PARTIAL`, `MISSING`, `UNKNOWN`.
3. Write ADR-01..08 (§16) in `docs/adr/`. List the exact WaroTrans files each later phase will change, with their tests.

## Rules for every phase

- **AI is read-only toward WaroTrans.** Typed read clients only. The single write path is an approved action executed through the Host API (§12.3). Never write the WaroTrans databases. Never publish MQTT. Never send robot commands.
- **Detectors** are pure Python with fixtures; no LLM.
- **Findings** must carry a certainty level and valid evidence ids. Missing data gives `NEEDS_MORE_EVIDENCE`.
- **Secrets:** the OpenAI key and the service-account password come from `.env` (git-ignored) or Secrets Manager. Never ask for them, print them or commit them.
- **Persistence:** PostgreSQL schema `ai` only, user `warotrans_ai`, Alembic migrations. Back up the database before running migrations against the shared dev database.
- **Tests:** `pytest tests/unit tests/contract tests/evals/offline` must pass without network, model or AWS. Model-in-the-loop evals are run only when the user asks, because they cost credits.
- **AWS:** Terraform only. Never run `agentcore deploy`. Ask before any `terraform apply`.
- **Robots:** never touch the Pis or robot stacks from this project.

## Completion report for each phase

Include:
- what was built, with file paths;
- the tests run and their results;
- what remains unverified;
- cost implications;
- risks;
- the next phase's prerequisites.

Use the statuses `implemented`, `integrated`, `simulated`, `physical PASS`, `not verified`. Never claim something works unless it was run.
