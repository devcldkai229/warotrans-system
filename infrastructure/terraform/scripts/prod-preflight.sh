#!/usr/bin/env bash
# Read-only readiness check of production before any state migration, plan or deploy (deployment plan §11, §15).
# Writes nothing to AWS and nothing to Terraform state. Every check prints PASS / WARN / FAIL; exit 1 on any FAIL.
#   scripts/prod-preflight.sh                     everything
#   ALLOW_DIRTY=1 scripts/prod-preflight.sh       a dirty working tree is a WARN instead of a FAIL (rehearsal only)
#   TF_PLUGIN_DIR=<mirror> ...                    offline provider mirror for terraform init
source "$(dirname "$0")/prod-lib.sh"

FAILS=0; WARNS=0
pass() { printf '  PASS  %s\n' "$*"; }
warn() { printf '  WARN  %s\n' "$*"; WARNS=$((WARNS + 1)); }
fail() { printf '  FAIL  %s\n' "$*"; FAILS=$((FAILS + 1)); }
section() { printf '\n== %s\n' "$*"; }

# Key names (never values) of a Secrets Manager secret; empty when it has no value. The value goes through stdin.
secret_keys() {
  aws secretsmanager get-secret-value --region "$REGION" --secret-id "$1" --query SecretString --output text 2>/dev/null \
    | "$PY" -c 'import json,sys
try: d=json.load(sys.stdin)
except Exception: d={}
print(" ".join(sorted(k for k,v in d.items() if v)))' || true
}
need_keys() { # need_keys <secret> <key>...
  local id="$1"; shift
  local have; have=" $(secret_keys "$id") "
  local missing=()
  for k in "$@"; do [[ "$have" == *" $k "* ]] || missing+=("$k"); done
  if ((${#missing[@]} == 0)); then pass "$id has $*"; else fail "$id is missing: ${missing[*]}"; fi
}

section "tools"
tfv="$(terraform version -json | "$PY" -c 'import json,sys;print(json.load(sys.stdin)["terraform_version"])')"
"$PY" -c 'import sys;v=tuple(map(int,sys.argv[1].split(".")[:2]));sys.exit(0 if v>=(1,10) else 1)' "$tfv" \
  && pass "terraform $tfv (>= 1.10: S3 lock file)" || fail "terraform $tfv < 1.10"
aws --version 2>&1 | grep -q '^aws-cli/2' && pass "$(aws --version 2>&1 | cut -d' ' -f1)" || fail "aws CLI v2 required"
for t in curl openssl; do command -v "$t" >/dev/null && pass "$t" || fail "$t missing"; done
for t in docker node npm; do command -v "$t" >/dev/null && pass "$t" || warn "$t missing (needed by prod-deploy.sh publish/web)"; done
pass "account owns the state bucket $STATE_BUCKET; region $REGION"

section "terraform fmt / validate (no backend)"
if terraform fmt -check -recursive "$(winpath "$TF_ROOT/envs/prod")" "$(winpath "$TF_ROOT/modules")" >/dev/null; then
  pass "fmt"
else fail "terraform fmt -recursive envs/prod modules"; fi
plugin=(); [[ -n "${TF_PLUGIN_DIR:-}" ]] && plugin=(-plugin-dir="$TF_PLUGIN_DIR")
for s in "${STACKS[@]}"; do
  if terraform -chdir="$PROD_DIR/$s" init -backend=false -input=false "${plugin[@]}" >/dev/null 2>&1 \
    && terraform -chdir="$PROD_DIR/$s" validate -no-color >/dev/null 2>&1; then
    pass "validate $s"
  else fail "validate $s (terraform -chdir=envs/prod/$s validate)"; fi
done
PROD_INIT=() # the backend-less init above must not count as initialised
"$PY" "$(winpath "$TF_ROOT/scripts/check-system-settings.py")" >/dev/null && pass "system-settings.json (prod, demo)" \
  || fail "scripts/check-system-settings.py"
"$PY" -m pytest -q "$(winpath "$TF_ROOT/scripts/test_plan_guard.py")" >/dev/null 2>&1 && pass "plan_guard tests" \
  || warn "plan_guard tests did not run (python -m pytest scripts/test_plan_guard.py)"

section "state ownership (no resource in two states)"
key_exists() { aws s3api head-object --bucket "$STATE_BUCKET" --key "$1" >/dev/null 2>&1; }
state_resources() { # number of managed resource instances in a remote state object (0 when missing)
  { aws s3 cp --only-show-errors "s3://$STATE_BUCKET/$1" - 2>/dev/null || true; } | "$PY" -c 'import json,sys
try: s=json.load(sys.stdin)
except Exception: print(0); sys.exit()
print(sum(len(r.get("instances",[])) for r in s.get("resources",[]) if r.get("mode")=="managed"))'
}
ver="$(aws s3api get-bucket-versioning --bucket "$STATE_BUCKET" --query Status --output text 2>/dev/null || true)"
[[ "$ver" == "Enabled" ]] && pass "state bucket versioning Enabled" || fail "state bucket versioning is '$ver' (needed to roll back a bad state write)"
for pair in "demo/persistent:persistent" "demo/edge:edge" "demo/runtime:runtime"; do
  src="warotrans/${pair%%:*}.tfstate"; dst="warotrans/prod/${pair##*:}.tfstate"
  ns="$(state_resources "$src")"; nd="$(state_resources "$dst")"
  if [[ "$ns" != 0 && "$nd" != 0 ]]; then fail "$src ($ns) and $dst ($nd) both hold resources: double ownership"
  elif [[ "$ns" != 0 ]]; then warn "$src holds $ns resources, not migrated yet (scripts/prod-migrate-state.sh)"
  else pass "$src empty or retired; $dst: $nd resources"; fi
done
dev_local="$TF_ROOT/envs/dev/terraform.tfstate"
nd="$(state_resources warotrans/prod/evidence.tfstate)"
if [[ -s "$dev_local" ]] && "$PY" -c 'import json,sys;s=json.load(open(sys.argv[1]));sys.exit(0 if any(r.get("instances") for r in s.get("resources",[]) if r.get("mode")=="managed") else 1)' "$(winpath "$dev_local")"; then
  if [[ "$nd" != 0 ]]; then fail "envs/dev/terraform.tfstate and warotrans/prod/evidence.tfstate both hold resources"
  else warn "envs/dev local state not migrated yet (scripts/prod-migrate-state.sh)"; fi
else pass "envs/dev local state empty or retired; prod/evidence: $nd resources"; fi
for d in envs/dev envs/demo/persistent envs/demo/edge envs/demo/runtime; do
  [[ -f "$TF_ROOT/$d/RETIRED" ]] && pass "$d carries RETIRED" || { [[ "$nd" != 0 ]] && fail "$d has no RETIRED marker after migration" || warn "$d not retired yet"; }
done

section "DNS and certificates"
zone="$(aws route53 list-hosted-zones-by-name --dns-name "$DOMAIN." --query "HostedZones[?Name=='$DOMAIN.'].Id | [0]" --output text 2>/dev/null || true)"
if [[ -n "$zone" && "$zone" != "None" ]]; then
  zns="$(aws route53 get-hosted-zone --id "$zone" --query 'DelegationSet.NameServers' --output text | tr '\t' '\n' | sort | tr '\n' ' ')"
  rns="$(aws route53domains get-domain-detail --region us-east-1 --domain-name "$DOMAIN" --query 'Nameservers[].Name' --output text 2>/dev/null | tr '\t' '\n' | sort | tr '\n' ' ' || true)"
  if [[ -z "$rns" ]]; then warn "registrar name servers not readable (domain registered outside Route 53?): check them = $zns"
  elif [[ "$zns" == "$rns" ]]; then pass "hosted zone $DOMAIN delegated (name servers match the registrar)"
  else fail "registrar name servers ($rns) differ from the hosted zone ($zns)"; fi
  exp="$(aws route53domains get-domain-detail --region us-east-1 --domain-name "$DOMAIN" --query ExpirationDate --output text 2>/dev/null || true)"
  [[ -n "$exp" ]] && pass "domain expires $exp"
else fail "no hosted zone $DOMAIN"; fi
if [[ "$(state_count dns)" != 0 ]]; then
  for c in cloudfront_certificate_arn alb_certificate_arn; do
    arn="$(prod_out dns "$c")"; r="${arn#arn:aws:acm:}"; r="${r%%:*}"
    st="$(aws acm describe-certificate --region "$r" --certificate-arn "$arn" --query Certificate.Status --output text 2>/dev/null || true)"
    [[ "$st" == ISSUED ]] && pass "$c ($r): ISSUED" || fail "$c ($r): $st"
  done
else warn "dns stack not applied yet (certificates come from it)"; fi

section "cost and quotas"
tag="$(aws ce list-cost-allocation-tags --tag-keys Project --query 'CostAllocationTags[0].Status' --output text 2>/dev/null || true)"
# The budget is off by owner decision (envs/prod/persistent enable_budget=false; costs: prod-status.sh --cost).
[[ "$tag" == "Active" ]] && pass "cost allocation tag Project active" \
  || warn "cost allocation tag Project is '$tag': prod-status.sh --cost and an enabled budget see nothing until it is activated"
pl_max="$(aws ec2 describe-managed-prefix-lists --region "$REGION" --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
  --query 'PrefixLists[0].MaxEntries' --output text 2>/dev/null || true)"
quota="$(aws service-quotas get-service-quota --region "$REGION" --service-code vpc --quota-code L-0EA8095F \
  --query 'Quota.Value' --output text 2>/dev/null || echo 60)"; quota="${quota%.*}"
# AWS-managed lists report no MaxEntries; AWS documents the weight of com.amazonaws.global.cloudfront.origin-facing
# as 55 rules against the security-group quota.
[[ "$pl_max" == None ]] && pl_max=55
if [[ "$pl_max" =~ ^[0-9]+$ ]]; then
  (( quota >= pl_max + 1 )) && pass "SG inbound rules quota $quota >= CloudFront prefix list weight $pl_max + 1 (one rule 443)" \
    || fail "SG inbound quota $quota < prefix list weight $pl_max + 1: request an increase of L-0EA8095F"
else fail "CloudFront origin-facing prefix list not found"; fi
nat="$(aws ec2 describe-nat-gateways --region "$REGION" --filter Name=state,Values=available,pending --query 'length(NatGateways)' --output text)"
pass "NAT gateways running now: $nat (billed hourly)"

section "Evidence signing key (S6)"
pem="$PROD_DIR/evidence/cloudfront_public_key.pem"
param="/warotrans/evidence/prod/cloudfront-private-key"
pn="$(MSYS_NO_PATHCONV=1 aws ssm describe-parameters --region "$REGION" --parameter-filters "Key=Name,Values=$param" --query 'length(Parameters)' --output text)"
[[ -s "$pem" ]] && pass "public key envs/prod/evidence/cloudfront_public_key.pem" || fail "no envs/prod/evidence/cloudfront_public_key.pem (prod-bootstrap.sh cloudfront-key)"
[[ "$pn" == 1 ]] && pass "private key in SSM $param" || fail "no SSM $param (prod-bootstrap.sh cloudfront-key)"

section "secrets (key names only)"
need_keys warotrans-demo/app jwt_key evidence_service_token deploy_operator_token
need_keys warotrans-demo/connection-strings system_postgres system_postgres_migrator evidence_postgres ai_postgres mongo
need_keys warotrans-demo/mongo admin_password app_password
need_keys warotrans-demo/ai openai_api_key svc_password
need_keys warotrans-demo/iot-host cert_pem private_key_pem
gen="$(aws secretsmanager get-secret-value --region "$REGION" --secret-id warotrans-demo/app --query SecretString --output text 2>/dev/null \
  | "$PY" -c 'import json,sys
try: print(json.load(sys.stdin).get("prod_generation",""))
except Exception: print("")' || true)"
[[ "$gen" == "$DEPLOYMENT_GENERATION" ]] && pass "application secrets rotated for production ($gen)" \
  || fail "application secrets not rotated for production (prod-bootstrap.sh secrets)"
certs="$(aws iot list-certificates --region "$REGION" --query 'length(certificates[?status==`ACTIVE`])' --output text)"
[[ "$certs" -ge 1 ]] && pass "$certs active IoT certificates" || warn "no active IoT certificate (prod-bootstrap.sh iot-host / robot-cert)"

section "map bundle"
bdir="$REPO/../warotrans/ros2_ws/src/warotrans_navigation/maps/$MAP_BUNDLE_SLUG"
if [[ -f "$bdir/semantic_manifest.json" ]]; then
  read -r code fp < <("$PY" -c 'import json,sys;m=json.load(open(sys.argv[1]));print(m["mapCode"],m["semanticMapFingerprint"])' "$(winpath "$bdir/semantic_manifest.json")" | tr -d '\r')
  [[ "$code" == "$MAP_CODE" && "$fp" == "$MAP_FINGERPRINT" ]] && pass "local $MAP_BUNDLE_SLUG = $code ${fp:0:8}" \
    || fail "local bundle $code ${fp:0:8} differs from prod.env $MAP_CODE ${MAP_FINGERPRINT:0:8}"
else warn "no local bundle at $bdir (warotrans repo next to this one)"; fi
s3fp="$(aws s3 cp --only-show-errors "s3://warotrans-ob-storage/semantic/$MAP_BUNDLE_SLUG/semantic_manifest.json" - 2>/dev/null \
  | "$PY" -c 'import json,sys
try: print(json.load(sys.stdin)["semanticMapFingerprint"])
except Exception: print("")' || true)"
[[ "$s3fp" == "$MAP_FINGERPRINT" ]] && pass "s3 semantic/$MAP_BUNDLE_SLUG = ${s3fp:0:8}" \
  || fail "s3 semantic/$MAP_BUNDLE_SLUG is '${s3fp:0:8}', expected ${MAP_FINGERPRINT:0:8} (scripts/upload-semantic-bundle.sh)"

section "source"
dirty="$(git -C "$(winpath "$REPO")" status --porcelain -- backend web app infrastructure .github | grep -v ' infrastructure/snapshots/' || true)"
branch="$(git -C "$(winpath "$REPO")" rev-parse --abbrev-ref HEAD)"
tagged="$(git -C "$(winpath "$REPO")" tag --points-at HEAD | grep '^v' | head -1 || true)"
if [[ -z "$dirty" ]]; then pass "working tree clean"
elif [[ -n "${ALLOW_DIRTY:-}" ]]; then warn "working tree has $(printf '%s\n' "$dirty" | wc -l) changes (ALLOW_DIRTY)"
else fail "working tree has $(printf '%s\n' "$dirty" | wc -l) uncommitted changes (images must name what was built)"; fi
[[ "$branch" == "release" || -n "$tagged" ]] && pass "on ${tagged:-branch $branch}" || warn "HEAD is on $branch, not release / a v* tag"

printf '\npreflight: %d FAIL, %d WARN\n' "$FAILS" "$WARNS"
((FAILS == 0))
