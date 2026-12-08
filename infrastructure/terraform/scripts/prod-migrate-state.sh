#!/usr/bin/env bash
# Moves the Terraform ownership of the existing AWS resources from the demo/dev stacks to production, with no resource
# ever owned by two states (deployment plan §4.1). Nothing in AWS changes: only state objects move.
#
#   warotrans/demo/persistent.tfstate (S3)  ->  warotrans/prod/persistent.tfstate   (same module addresses)
#   envs/dev/terraform.tfstate (laptop)     ->  warotrans/prod/evidence.tfstate     (same module addresses)
#   warotrans/demo/edge, demo/runtime        must be empty (lab off); they are retired as they are
#
#   scripts/prod-migrate-state.sh                 dry run: what would move, counts, checks (default)
#   CONFIRM=MIGRATE scripts/prod-migrate-state.sh --apply
#
# --apply, in order, stopping at the first error:
#   1. backups of every source state (and its S3 version id) to $WORK/state-backups/<time>/ (outside the repository);
#   2. each target key must be absent, or already hold exactly the same lineage and serial (re-run = no-op);
#   3. `terraform state push` (never -force) into the prod key, then `state pull` and compare resources one by one;
#   4. RETIRED markers in envs/dev and envs/demo/*: their retired_guard refuses any plan from then on (commit them);
#   5. the source is retired: the S3 object is copied to warotrans/retired/<time>/ and deleted (versioned bucket: the
#      old version stays recoverable); the laptop state and saved plan are moved into the backup folder.
# After it: plan every prod stack (prod-deploy.sh plan) and review; the expected changes are listed in envs/prod/README.md.
source "$(dirname "$0")/prod-lib.sh"

APPLY=false
[[ "${1:-}" == "--apply" ]] && APPLY=true
[[ $# -le 1 && ( -z "${1:-}" || "$APPLY" == true ) ]] || die "usage: $0 [--apply]"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP="$WORK/state-backups/$TS"
DEV_STATE="$TF_ROOT/envs/dev/terraform.tfstate"
RETIRE_DIRS=(envs/dev envs/demo/persistent envs/demo/edge envs/demo/runtime)

# summary <state file> -> "lineage serial managed_count"
summary() {
  "$PY" -c 'import json,sys
s=json.load(open(sys.argv[1]))
n=sum(len(r.get("instances",[])) for r in s.get("resources",[]) if r.get("mode")=="managed")
print(s.get("lineage",""), s.get("serial",0), n)' "$(winpath "$1")" | tr -d '\r' # Windows python writes CRLF
}
# addresses <state file> -> sorted resource instance addresses (managed), one per line
addresses() {
  "$PY" -c 'import json,sys
s=json.load(open(sys.argv[1]))
out=[]
for r in s.get("resources",[]):
    if r.get("mode")!="managed": continue
    base=(r["module"]+"." if r.get("module") else "")+r["type"]+"."+r["name"]
    for i in r.get("instances",[]):
        k=i.get("index_key")
        out.append(base if k is None else base+("[%d]"%k if isinstance(k,int) else "[\"%s\"]"%k))
print("\n".join(sorted(out)))' "$(winpath "$1")" | tr -d '\r'
}
s3_get() { aws s3 cp --only-show-errors "s3://$STATE_BUCKET/$1" "$(winpath "$2")"; }
s3_has() { aws s3api head-object --bucket "$STATE_BUCKET" --key "$1" >/dev/null 2>&1; }

ver="$(aws s3api get-bucket-versioning --bucket "$STATE_BUCKET" --query Status --output text)"
[[ "$ver" == "Enabled" ]] || die "state bucket versioning is '$ver': refusing to move state without object versions"

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT # state copies may hold secrets: removed on exit

# --- sources ------------------------------------------------------------------------------------------------------
declare -A SRC_FILE=() SRC_DESC=()
plan_move() { # plan_move <target stack> <file> <description>
  SRC_FILE[$1]="$2"; SRC_DESC[$1]="$3"
}
log "sources"
for stack in edge runtime; do
  key="warotrans/demo/$stack.tfstate"
  if s3_has "$key"; then
    s3_get "$key" "$TMP/demo-$stack.tfstate"
    read -r _ _ n < <(summary "$TMP/demo-$stack.tfstate")
    [[ "$n" == 0 ]] || die "$key holds $n resources: the demo lab is on (scripts/lab.sh stop --yes first)"
    log "  $key: empty (retired as it is)"
  fi
done
if s3_has warotrans/demo/persistent.tfstate; then
  s3_get warotrans/demo/persistent.tfstate "$TMP/demo-persistent.tfstate"
  plan_move persistent "$TMP/demo-persistent.tfstate" "s3://$STATE_BUCKET/warotrans/demo/persistent.tfstate"
else
  log "  warotrans/demo/persistent.tfstate: absent (already retired?)"
fi
if [[ -s "$DEV_STATE" ]]; then
  cp "$DEV_STATE" "$TMP/dev.tfstate"
  plan_move evidence "$TMP/dev.tfstate" "envs/dev/terraform.tfstate (local)"
else
  log "  envs/dev/terraform.tfstate: absent (already retired?)"
fi
[[ ${#SRC_FILE[@]} -gt 0 ]] || { log "nothing to migrate"; exit 0; }

# --- checks of every move before anything is written --------------------------------------------------------------
declare -A ACTION=()
for stack in "${!SRC_FILE[@]}"; do
  read -r lineage serial n < <(summary "${SRC_FILE[$stack]}")
  [[ "$n" -gt 0 ]] || die "${SRC_DESC[$stack]} holds no resources"
  key="warotrans/prod/$stack.tfstate"
  if s3_has "$key"; then
    s3_get "$key" "$TMP/prod-$stack.tfstate"
    read -r tl ts tn < <(summary "$TMP/prod-$stack.tfstate")
    if [[ "$tl" == "$lineage" && "$ts" == "$serial" && "$tn" == "$n" ]]; then
      ACTION[$stack]=done
    elif [[ "$tn" == 0 ]]; then
      die "$key exists but is empty (lineage $tl): remove it by hand only after checking why (no -force push here)"
    else
      die "$key already holds $tn resources of another lineage ($tl): refusing"
    fi
  else
    ACTION[$stack]=push
  fi
  log "  ${SRC_DESC[$stack]} -> $key: $n resources, lineage ${lineage:0:8}, serial $serial: ${ACTION[$stack]}"
done
# The evidence stack expects envs/dev's CDN at module.cdn[0] (moved block) and the bucket of var.bucket_name.
if [[ -n "${SRC_FILE[evidence]:-}" ]]; then
  addresses "${SRC_FILE[evidence]}" | grep -q '^module\.storage\.aws_s3_bucket_policy\.' \
    || die "envs/dev state has no module.storage bucket policy: not the evidence stack expected"
fi
if [[ -n "${SRC_FILE[persistent]:-}" ]]; then
  addresses "${SRC_FILE[persistent]}" | grep -q '^module\.rds\.' || die "demo/persistent state has no module.rds: not the stack expected"
fi

if [[ "$APPLY" != true ]]; then
  log "dry run: nothing written. Re-run with: CONFIRM=MIGRATE $0 --apply"
  exit 0
fi
confirm "Move Terraform ownership of ${!SRC_FILE[*]} to production (state only, no AWS change)" MIGRATE

# --- 1. backups -----------------------------------------------------------------------------------------------------
mkdir -p "$BACKUP"
for stack in persistent edge runtime; do
  key="warotrans/demo/$stack.tfstate"
  if s3_has "$key"; then
    s3_get "$key" "$BACKUP/demo-$stack.tfstate"
    aws s3api head-object --bucket "$STATE_BUCKET" --key "$key" --query VersionId --output text > "$BACKUP/demo-$stack.version-id"
  fi
done
for f in terraform.tfstate terraform.tfstate.backup dev.tfplan; do
  if [[ -f "$TF_ROOT/envs/dev/$f" ]]; then cp -p "$TF_ROOT/envs/dev/$f" "$BACKUP/dev-$f"; fi
done
log "1. backups in $BACKUP"

# --- 2./3. push and verify ------------------------------------------------------------------------------------------
for stack in "${!SRC_FILE[@]}"; do
  if [[ "${ACTION[$stack]}" == push ]]; then
    tf_init "$stack"
    terraform -chdir="$PROD_DIR/$stack" state push -lock-timeout=120s "$(winpath "${SRC_FILE[$stack]}")" \
      || die "state push $stack failed (nothing retired; backups in $BACKUP)"
  fi
  tf_init "$stack"
  terraform -chdir="$PROD_DIR/$stack" state pull > "$TMP/pulled-$stack.tfstate" || die "state pull $stack failed"
  diff <(addresses "${SRC_FILE[$stack]}") <(addresses "$TMP/pulled-$stack.tfstate") >/dev/null \
    || die "warotrans/prod/$stack.tfstate differs from its source after the push (backups in $BACKUP)"
  log "3. warotrans/prod/$stack.tfstate verified ($(addresses "$TMP/pulled-$stack.tfstate" | wc -l) resources)"
done

# --- 4. markers -----------------------------------------------------------------------------------------------------
for d in "${RETIRE_DIRS[@]}"; do
  printf 'Retired %s: Terraform ownership moved to envs/prod by scripts/prod-migrate-state.sh (backup %s).\nAny plan here fails (retired.tf). Do not delete this file.\n' \
    "$TS" "$TS" > "$TF_ROOT/$d/RETIRED"
done
log "4. RETIRED markers written in ${RETIRE_DIRS[*]} (commit them)"

# --- 5. retire the sources ------------------------------------------------------------------------------------------
for stack in persistent edge runtime; do
  key="warotrans/demo/$stack.tfstate"
  if s3_has "$key"; then
    aws s3 cp --only-show-errors "s3://$STATE_BUCKET/$key" "s3://$STATE_BUCKET/warotrans/retired/$TS/demo-$stack.tfstate"
    aws s3 rm --only-show-errors "s3://$STATE_BUCKET/$key"
    log "5. $key -> warotrans/retired/$TS/ (old version kept by bucket versioning)"
  fi
done
for f in terraform.tfstate terraform.tfstate.backup dev.tfplan; do
  if [[ -f "$TF_ROOT/envs/dev/$f" ]]; then mv "$TF_ROOT/envs/dev/$f" "$BACKUP/retired-dev-$f"; fi
done
log "5. envs/dev local state and saved plan moved to $BACKUP"
log "done. Next: scripts/prod-preflight.sh, then scripts/prod-deploy.sh plan (review every stack)"
