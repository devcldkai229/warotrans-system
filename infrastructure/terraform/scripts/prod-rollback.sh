#!/usr/bin/env bash
# Puts the previous release (images) back: the version before the current one in the SSM parameter history, then the
# normal guarded service deploy (freeze, idle fleet, saved runtime plan, services moved, stable). Database migrations
# are NOT undone: if the newer release migrated the schema, restore the pre-migrate snapshot by hand (runbook) - this
# script refuses a release whose schema differs unless ALLOW_SCHEMA_DIFF=1.
#   scripts/prod-rollback.sh               to the previous version
#   scripts/prod-rollback.sh <git sha>     to the newest recorded release of that sha
source "$(dirname "$0")/prod-lib.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"
param="$(prod_out persistent release_parameter)"
hist="$(aws ssm get-parameter-history --region "$REGION" --name "$param" --query 'Parameters[].Value' --output json)" \
  || die "no release history"
target="$("$PY" - "$hist" "${1:-}" <<'PY'
import json, sys
values = [json.loads(v) for v in json.loads(sys.argv[1]) if v.strip().startswith("{")]
values = [v for v in values if v.get("images")]
want = sys.argv[2]
if len(values) < 2 and not want:
    sys.exit("no previous release in the history")
current = values[-1]
if want:
    pick = [v for v in values[:-1] if v.get("git_sha") == want]
    if not pick: sys.exit(f"release {want} not in the history")
    t = pick[-1]
else:
    t = next((v for v in reversed(values[:-1]) if v.get("git_sha") != current.get("git_sha")), None)
    if t is None: sys.exit("no earlier release with another sha")
print(json.dumps({"target": t, "current": current}))
PY
)" || die "cannot choose a release"
read -r cur_sha tgt_sha same_schema < <("$PY" -c 'import json,sys
d=json.loads(sys.argv[1]);c,t=d["current"],d["target"]
print(c.get("git_sha"),t.get("git_sha"),"yes" if c.get("schema")==t.get("schema") else "no")' "$target" | tr -d '\r')
log "rollback $cur_sha -> $tgt_sha (schema identical: $same_schema)"
[[ "$same_schema" == yes || -n "${ALLOW_SCHEMA_DIFF:-}" ]] \
  || die "the schema differs: old images against a newer schema may fail; restore the pre-migrate snapshot first (runbook), then ALLOW_SCHEMA_DIFF=1"
confirm "Roll production back to $tgt_sha" ROLLBACK
aws ssm put-parameter --region "$REGION" --name "$param" --type String --overwrite \
  --value "$("$PY" -c 'import json,sys;print(json.dumps(json.loads(sys.argv[1])["target"],sort_keys=True))' "$target")" >/dev/null \
  || die "could not record the rollback release"
CONFIRM=APPLY bash "$HERE/prod-deploy.sh" services
log "rolled back to $tgt_sha; dispatch stays frozen until: scripts/prod-verify.sh && scripts/prod-deploy.sh unfreeze"
