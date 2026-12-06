#!/usr/bin/env bash
# The secrets of WaroTrans.AI on AWS, in Secrets Manager warotrans-demo/ai: openai_api_key and svc_password (the
# read-only Host account svc-ai). Read from the service's own .env (backend/src/Warotrans.AI/.env, git-ignored) or
# another env file; the values are never printed and never pass through Terraform.
#   scripts/ai-secrets.sh [env file]
# Rotate the OpenAI key before a public demo: put the new one in the .env and run this again.
# The svc-ai account must exist on the cloud Host with the same password (a restore of the laptop data brings it;
# otherwise an Administrator creates it (read-only, Warotrans.AI docs/runbooks/IMPLEMENTATION_PLAN.md step 5) and puts
# its password in the .env first).
source "$(dirname "$0")/demo-lib.sh"
ENV_FILE="${1:-$TF_ROOT/../../backend/src/Warotrans.AI/.env}"
[[ -f "$ENV_FILE" ]] || { echo "no $ENV_FILE"; exit 2; }
VALUES="$("$PY" - "$(winpath "$ENV_FILE")" <<'PY'
import json, sys
env = {}
for line in open(sys.argv[1], encoding="utf-8"):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        k, v = line.split("=", 1)
        env[k.strip()] = v.strip().strip('"').strip("'")
out = {"openai_api_key": env.get("OPENAI_API_KEY", ""), "svc_password": env.get("AI_SVC_PASSWORD", "")}
missing = [k for k, v in out.items() if not v]
if missing:
    sys.exit("missing in the env file: " + ", ".join(missing))
print(json.dumps(out))
PY
)" || exit 2
secret_merge warotrans-demo/ai "$VALUES"
echo "warotrans-demo/ai: openai_api_key and svc_password set (values not shown)"
