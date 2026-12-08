# Shared helpers of the scripts/prod-*.sh (sourced). Needs: aws CLI v2 (signed in with the operator profile), terraform
# >= 1.10, python3 (or python), curl, openssl; docker buildx and node/npm for publishing.
# Rules every prod script follows (deployment plan §11):
#   - set -euo pipefail, every AWS/Terraform exit code is checked, nothing is swallowed with `|| true` where it matters;
#   - never prints a secret (tokens go to curl through stdin, values straight into Secrets Manager);
#   - Terraform applies only a SAVED plan that scripts/plan_guard.py accepted (no delete/replace of data resources);
#   - nothing is destroyed outside the runtime stack, and that only by prod-stop.sh after the deployment guard.
set -euo pipefail

TF_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROD_DIR="$TF_ROOT/envs/prod"
export TF_ENV_DIR="$PROD_DIR"
# shellcheck source=demo-lib.sh
source "$TF_ROOT/scripts/demo-lib.sh" # ACCOUNT_ID, STATE_BUCKET, REGION, PY, tf_out, secret_get, secret_merge, rand, remote
# shellcheck source=../envs/prod/prod.env
source "$PROD_DIR/prod.env"            # OPERATING_MODE, DOMAIN, ...
REPO="$(cd "$TF_ROOT/../.." && pwd)"
STACKS=(dns evidence persistent edge runtime) # apply order
WORK="${WARO_PROD_WORK:-$HOME/.warotrans-prod}" # private: saved plans, state backups, reports (never in the repo)
mkdir -p "$WORK/plans" "$WORK/reports" "$WORK/state-backups"
chmod 700 "$WORK" 2>/dev/null || true # Windows: ACLs, not modes

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# The state bucket is named after the account, and must be OWNED by the signed-in account: a wrong profile stops here
# before anything is read or written (no account id in the repository).
aws s3api head-bucket --bucket "$STATE_BUCKET" --expected-bucket-owner "$ACCOUNT_ID" >/dev/null 2>&1 \
  || die "state bucket $STATE_BUCKET not found or not owned by account $ACCOUNT_ID (wrong AWS profile?)"

case "$OPERATING_MODE" in lab-hours|always-on) ;; *) die "prod.env OPERATING_MODE must be lab-hours or always-on" ;; esac

confirm() { # confirm "<what>" <word>: CONFIRM=<word> in the environment, or type it
  local want="$2"
  if [[ "${CONFIRM:-}" == "$want" ]]; then return 0; fi
  [[ -t 0 ]] || die "$1: needs confirmation (CONFIRM=$want)"
  local got; read -r -p "$1 - type '$want' to continue: " got
  [[ "$got" == "$want" ]] || die "not confirmed"
}

declare -A PROD_INIT=()
tf_init() { # tf_init <stack>
  [[ -n "${PROD_INIT[$1]:-}" ]] && return 0
  local plugin=(); [[ -n "${TF_PLUGIN_DIR:-}" ]] && plugin=(-plugin-dir="$TF_PLUGIN_DIR") # offline provider mirror
  terraform -chdir="$PROD_DIR/$1" init -input=false -reconfigure -backend-config="bucket=$STATE_BUCKET" "${plugin[@]}" \
    >/dev/null || die "terraform init $1 failed"
  PROD_INIT[$1]=1
}

tf_vars() { # stacks that read others need the state bucket
  case "$1" in dns|persistent) ;; *) printf '%s\n' "-var=state_bucket=$STATE_BUCKET" ;; esac
}

# tf_plan <stack> [--destroy] [extra terraform args...] -> path of the saved plan (also checked by plan_guard.py)
tf_plan() {
  local stack="$1"; shift
  local destroy=() guard_args=(--stack "$stack")
  if [[ "${1:-}" == "--destroy" ]]; then destroy=(-destroy); guard_args+=(--destroy); shift; fi
  tf_init "$stack"
  local plan; plan="$WORK/plans/$stack-$(date -u +%Y%m%dT%H%M%SZ).tfplan"
  local vars; mapfile -t vars < <(tf_vars "$stack")
  local code=0
  terraform -chdir="$PROD_DIR/$stack" plan -input=false -lock-timeout=120s -detailed-exitcode "${destroy[@]}" \
    "${vars[@]}" "$@" -out="$(winpath "$plan")" >&2 || code=$?
  [[ "$code" == 0 || "$code" == 2 ]] || die "terraform plan $stack failed (exit $code)"
  terraform -chdir="$PROD_DIR/$stack" show -json "$(winpath "$plan")" > "$plan.json" || die "terraform show $stack failed"
  "$PY" "$(winpath "$TF_ROOT/scripts/plan_guard.py")" "${guard_args[@]}" ${PLAN_GUARD_ALLOW:+--allow $PLAN_GUARD_ALLOW} \
    "$(winpath "$plan.json")" >&2 || die "plan_guard rejected the $stack plan ($plan.json)"
  rm -f "$plan.json" # may hold sensitive values; the binary plan stays in the private work dir
  printf '%s\n' "$plan"
}

tf_apply_plan() { # tf_apply_plan <stack> <saved plan>
  terraform -chdir="$PROD_DIR/$1" apply -input=false -lock-timeout=120s "$(winpath "$2")" || die "terraform apply $1 failed"
}

prod_out() { tf_init "$1"; TF_INITIALISED[$1]=1; tf_out "$1" "$2"; }

# Number of resource instances a stack's state holds (0 = never applied / destroyed). Read-only.
state_count() {
  tf_init "$1"
  local n; n="$(terraform -chdir="$PROD_DIR/$1" state list 2>/dev/null | grep -vc '^data\.' || true)"
  printf '%s
' "${n:-0}"
}

# Requests to https://$DOMAIN before the public records exist (publish_dns=false): curl connects to the CloudFront
# domain but keeps the name synctis.in for TLS (SNI) and Host, which the distribution and its certificate serve.
declare -a EDGE_CURL=()
edge_curl_init() {
  [[ -n "${EDGE_CURL_DONE:-}" ]] && return 0
  EDGE_CURL_DONE=1
  [[ "$(state_count edge)" != 0 ]] || return 0
  if [[ "$(prod_out edge dns_published)" != "true" ]]; then
    EDGE_CURL=(--connect-to "$DOMAIN:443:$(prod_out edge cloudfront_domain_name):443")
  fi
}
edge_curl() { edge_curl_init; curl "${EDGE_CURL[@]}" "$@"; }

cluster() { prod_out persistent name; } # the ECS cluster carries the adopted physical name

services() {
  local s=(warotrans-system warotrans-evidence-recorder warotrans-evidence-worker)
  [[ "${AI:-true}" == "true" ]] && s+=(warotrans-ai-api warotrans-ai-worker)
  printf '%s\n' "${s[@]}"
}

# Calls of the Host's deployment guard (/api/system/deployment). The operator token is read from Secrets Manager and
# handed to curl on stdin (never on a command line or in a log).
deploy_token() { json_get "$(secret_get warotrans-demo/app)" deploy_operator_token 2>/dev/null || true; }

deploy_api() { # deploy_api GET|POST <path> [json body]
  local token; token="$(deploy_token)"
  [[ -n "$token" ]] || die "no deploy_operator_token in warotrans-demo/app (scripts/prod-bootstrap.sh secrets)"
  local args=(-sS --max-time 30 -X "$1" -H "Content-Type: application/json" "https://$DOMAIN/api/system/deployment$2")
  [[ -n "${3:-}" ]] && args+=(--data "$3")
  # edge_curl: before publish_dns the name synctis.in does not resolve yet; reach the distribution with SNI synctis.in.
  edge_curl_init
  printf 'header = "X-Deploy-Token: %s"\n' "$token" | edge_curl -K - -f "${args[@]}"
}

readiness() { deploy_api GET "/readiness${1:+?allowEvidenceBacklog=$1}"; }

freeze() { # freeze true|false "<reason>"
  deploy_api POST /freeze "$("$PY" -c 'import json,sys;print(json.dumps({"frozen":sys.argv[1]=="true","reason":sys.argv[2]}))' "$1" "$2")" >/dev/null
}

# Waits until the guard reports Ready (frozen, no active job, no cargo, no open recovery, idle robots, footage uploaded).
wait_ready() { # wait_ready <timeout seconds> [allowEvidenceBacklog]
  local deadline=$(( $(date +%s) + $1 )) body ready
  while :; do
    body="$(readiness "${2:-}")" || die "readiness call failed"
    ready="$("$PY" -c 'import json,sys;print(json.loads(sys.argv[1])["ready"])' "$body")"
    if [[ "$ready" == "True" ]]; then log "deployment guard: ready"; return 0; fi
    log "waiting: $("$PY" -c 'import json,sys;print(", ".join(json.loads(sys.argv[1])["blockers"]))' "$body")"
    (( $(date +%s) < deadline )) || die "deployment guard not ready after $1 s (nothing was stopped)"
    sleep 20
  done
}

# The deployment guard runs on the Host: with no runtime stack there is nothing running to drain.
runtime_running() { [[ "$(state_count runtime)" != 0 ]]; }

guard_enter() { # guard_enter "<reason>" [allowEvidenceBacklog]: freeze dispatch and wait until the fleet is idle
  if ! runtime_running; then log "runtime stack not running: no guard needed"; return 0; fi
  if [[ "${FIRST_START:-}" == 1 ]]; then # prod-up.sh only: no robot is connected to production yet, nothing to drain
    freeze true "$1" && log "dispatch frozen: $1" || log "freeze not reachable yet (old schema before the first migration)"
    log "FIRST_START: guard wait skipped"; return 0
  fi
  freeze true "$1" || die "could not freeze dispatch (Host down? see scripts/prod-status.sh)"
  log "dispatch frozen: $1"
  wait_ready "$GUARD_TIMEOUT_SECONDS" "${2:-}"
}

services_stable() { # fails (no `|| true`) when the services do not settle
  local c; c="$(prod_out persistent name)"
  local s; mapfile -t s < <(services)
  aws ecs wait services-stable --region "$REGION" --cluster "$c" --services "${s[@]}" \
    || die "ECS services did not become stable (see: scripts/prod-status.sh)"
}
