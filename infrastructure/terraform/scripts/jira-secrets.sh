#!/usr/bin/env bash
# The Jira Cloud credential of the Host on AWS, in Secrets Manager warotrans-demo/app: jira_base_url, jira_email,
# jira_api_token, jira_project_key. Read from the Host's .NET user secrets on this machine (Jira:*); the values are
# never printed and never pass through Terraform. Run it before the runtime plan that names these keys (a task whose
# secret key is missing does not start), and again with scripts/prod-deploy.sh services after rotating the token
# (ECS reads a secret only when a task starts).
#   scripts/jira-secrets.sh
source "$(dirname "$0")/demo-lib.sh"
VALUES="$("$PY" - "$(winpath "$TF_ROOT/../../backend/src/WaroTrans.Host/WaroTrans.Host.csproj")" <<'PY'
import json, os, re, sys
project = open(sys.argv[1], encoding="utf-8-sig").read()
secrets_id = re.search(r"<UserSecretsId>([^<]+)", project).group(1)
base = os.path.join(os.environ["APPDATA"], "Microsoft", "UserSecrets") if os.name == "nt" \
    else os.path.expanduser("~/.microsoft/usersecrets")
secrets = json.load(open(os.path.join(base, secrets_id, "secrets.json"), encoding="utf-8-sig"))
out = {"jira_base_url": secrets.get("Jira:BaseUrl", ""), "jira_email": secrets.get("Jira:Email", ""),
       "jira_api_token": secrets.get("Jira:ApiToken", ""), "jira_project_key": secrets.get("Jira:ProjectKey", "")}
missing = [k for k, v in out.items() if not v]
if missing:
    sys.exit("missing in the user secrets: " + ", ".join(missing))
print(json.dumps(out))
PY
)" || exit 2
secret_merge warotrans-demo/app "$VALUES"
echo "warotrans-demo/app: jira_base_url, jira_email, jira_api_token and jira_project_key set (values not shown)"
