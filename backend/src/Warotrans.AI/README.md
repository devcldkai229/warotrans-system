# WaroTrans.AI

Technical Intelligence and incident investigation for WaroTrans. It finds faults with deterministic rules, builds evidence-backed hypotheses, and drafts actions for a human to approve. It never moves robots or changes business state.

- **Design:** [SYSTEM_DESIGN.md](SYSTEM_DESIGN.md) (v2, 2026-11-23). Read it first.
- **Contract for coding agents:** [CLAUDE.md](CLAUDE.md).
- **Status:** design only. Nothing is implemented yet. The delivery plan is in §15: phase 0 audit, A detection without LLM, A+ WaroTrans event and auth changes, B one investigator, C specialists and work orders, D AWS.
- **Source control:** this folder is in the `warotrans-system` `.gitignore` and is never pushed with the monorepo. Keep its history with a nested `git init` inside this folder.

**Stack:**
- Python with FastAPI (`ai-api`), and a detector loop plus the truth agent (`ai-worker`). The agent's tool loop is our own code on the OpenAI API (`src/warotrans_ai/agents/truth/`); no agent framework.
- PostgreSQL schema `ai`.
- OpenAI API for local and lab use.
- Optional AWS ECS deployment on the existing cluster, through Terraform.
