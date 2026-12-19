#!/usr/bin/env bash
# Production releases (deployment plan §11). Every step checks exit codes; Terraform applies only a saved plan that
# plan_guard.py accepted; services move only after the deployment guard reports an idle fleet.
#
#   scripts/prod-deploy.sh plan <stack>|all    saved plans for review (nothing applied)
#   scripts/prod-deploy.sh apply <stack>       plan + guard + confirm (CONFIRM=APPLY) + apply of dns|evidence|persistent|edge
#   scripts/prod-deploy.sh publish             images of HEAD (clean tree, release branch or v* tag) -> ECR; release
#                                              manifest (digests, git sha, schema, map fingerprint, generation) -> SSM
#   scripts/prod-deploy.sh migrate             guard, manual RDS snapshot, migration task (exit code checked)
#   scripts/prod-deploy.sh services            guard, runtime plan/apply of the release, services moved onto it, stable
#   scripts/prod-deploy.sh web                 web build -> bucket (no --delete; index.html last; previous index kept)
#   scripts/prod-deploy.sh unfreeze            dispatch on again (after prod-verify.sh)
#   scripts/prod-deploy.sh all                 publish, migrate, services, web, prod-verify.sh, unfreeze
# Rollback: scripts/prod-rollback.sh (images only; a database rollback is a manual snapshot restore).
source "$(dirname "$0")/prod-lib.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"
STEP="${1:-}"; shift || true

release_param() { prod_out persistent release_parameter; }
release_get() { aws ssm get-parameter --region "$REGION" --name "$(release_param)" --query Parameter.Value --output text; }

plan_stack() { # plan_stack <stack>: saved plan + guard, shows the summary
  local plan; plan="$(tf_plan "$1")"
  terraform -chdir="$PROD_DIR/$1" show -no-color "$(winpath "$plan")" | grep -E '^(Plan:|No changes)' || true
  log "saved plan: $plan"
  printf '%s\n' "$plan" > "$WORK/plans/$1.latest"
}

apply_stack() {
  local stack="$1"
  [[ "$stack" =~ ^(dns|evidence|persistent|edge)$ ]] || die "apply: dns|evidence|persistent|edge (runtime: services / prod-start.sh)"
  plan_stack "$stack"
  confirm "Apply the saved $stack plan above" APPLY
  tf_apply_plan "$stack" "$(cat "$WORK/plans/$stack.latest")"
}

clean_source() {
  local dirty
  dirty="$(git -C "$(winpath "$REPO")" status --porcelain -- backend web || true)"
  [[ -z "$dirty" ]] || die "backend/ or web/ has uncommitted or untracked files: a release names exactly what was built"
  local branch tag
  branch="$(git -C "$(winpath "$REPO")" rev-parse --abbrev-ref HEAD)"
  tag="$(git -C "$(winpath "$REPO")" tag --points-at HEAD | grep '^v' | head -1 || true)"
  [[ "$branch" == release || -n "$tag" ]] || die "production releases come from the release branch or a v* tag (HEAD: $branch)"
}

publish() {
  clean_source
  local out images sha manifest
  out="$(bash "$HERE/publish-images.sh")" || die "publish-images.sh failed"
  printf '%s\n' "$out" | grep -v '^{' >&2
  images="$(printf '%s\n' "$out" | grep '^{' | tail -1)"
  [[ -n "$images" ]] || die "publish-images.sh printed no release JSON"
  sha="$(git -C "$(winpath "$REPO")" rev-parse --short=12 HEAD)"
  manifest="$("$PY" - "$images" "$(winpath "$REPO")" "$MAP_BUNDLE_SLUG" "$MAP_CODE" "$MAP_FINGERPRINT" "$DEPLOYMENT_GENERATION" <<'PY'
import glob, json, os, re, sys, datetime
images, repo, slug, code, fp, gen = sys.argv[1:]
r = json.loads(images)
for k, v in r["images"].items():
    if not re.search(r"@sha256:[0-9a-f]{64}$", v):
        sys.exit(f"image {k} is not pinned by digest: {v}")
schema = {}
for d in sorted(glob.glob(os.path.join(repo, "backend", "src", "**", "Migrations"), recursive=True)):
    ids = [os.path.basename(f)[:-3] for f in glob.glob(os.path.join(d, "*_*.cs"))
           if not f.endswith(".Designer.cs") and re.match(r"\d{14}_", os.path.basename(f))]
    if ids:
        schema[os.path.relpath(d, os.path.join(repo, "backend", "src")).replace("\\", "/")] = max(ids)
r.update({"schema": schema, "map": {"slug": slug, "mapCode": code, "fingerprint": fp}, "generation": gen,
          "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")})
print(json.dumps(r, sort_keys=True))
PY
)" || die "release manifest invalid"
  mkdir -p "$WORK/releases"
  printf '%s\n' "$manifest" > "$WORK/releases/$sha.json"
  aws ssm put-parameter --region "$REGION" --name "$(release_param)" --type String --overwrite --value "$manifest" >/dev/null \
    || die "could not record the release"
  log "release $sha recorded in $(release_param) (history: aws ssm get-parameter-history)"
}

migrate() {
  runtime_running || die "migrate needs the runtime (prod-start.sh): the task runs on the business nodes"
  guard_enter "database migration" "${ALLOW_EVIDENCE_BACKLOG:-}"
  local rds snap cluster family arn code reason
  rds="$(prod_out persistent rds_identifier)"
  snap="warotrans-prod-pre-migrate-$(date -u +%Y%m%d%H%M%S)"
  aws rds create-db-snapshot --region "$REGION" --db-instance-identifier "$rds" --db-snapshot-identifier "$snap" >/dev/null \
    || die "manual snapshot failed: no migration without it"
  log "snapshot $snap: waiting until available"
  aws rds wait db-snapshot-available --region "$REGION" --db-snapshot-identifier "$snap" || die "snapshot $snap not available"
  cluster="$(prod_out runtime cluster_name)"; family="$(prod_out runtime migrate_task_family)"
  arn="$(aws ecs run-task --region "$REGION" --cluster "$cluster" --task-definition "$family" \
    --capacity-provider-strategy "capacityProvider=$(prod_out persistent name)-business,weight=1" \
    --query 'tasks[0].taskArn' --output text)" || die "run-task failed"
  [[ "$arn" == arn:* ]] || die "migration task not started: $arn"
  log "migration task ${arn##*/} started"
  aws ecs wait tasks-stopped --region "$REGION" --cluster "$cluster" --tasks "$arn" || die "migration task did not stop"
  code="$(aws ecs describe-tasks --region "$REGION" --cluster "$cluster" --tasks "$arn" --query 'tasks[0].containers[0].exitCode' --output text)"
  reason="$(aws ecs describe-tasks --region "$REGION" --cluster "$cluster" --tasks "$arn" --query 'tasks[0].stoppedReason' --output text)"
  [[ "$code" == 0 ]] || die "migration exit code $code ($reason); logs in the migrate log group; restore point: $snap"
  log "migration done (exit 0); restore point $snap"
}

deploy_services() {
  runtime_running || die "the runtime is not running: scripts/prod-start.sh starts it with the recorded release"
  guard_enter "release $(release_get | "$PY" -c 'import json,sys;print(json.load(sys.stdin).get("git_sha","?"))')"  "${ALLOW_EVIDENCE_BACKLOG:-}"
  local plan cluster s
  plan="$(tf_plan runtime)"
  terraform -chdir="$PROD_DIR/runtime" show -no-color "$(winpath "$plan")" | grep -E '^(Plan:|No changes)' || true
  confirm "Apply the runtime plan and move the services onto the release" APPLY
  tf_apply_plan runtime "$plan"
  cluster="$(prod_out runtime cluster_name)"
  while read -r s; do
    # Terraform ignores task_definition / desired_count of a service: move it onto the newest revision here.
    aws ecs update-service --region "$REGION" --cluster "$cluster" --service "$s" --task-definition "$s" --desired-count 1 \
      --query 'service.taskDefinition' --output text || die "update-service $s failed"
  done < <(services)
  services_stable
  health
}

health() {
  local code i
  for i in $(seq 1 40); do
    code="$(edge_curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$DOMAIN/health" || true)"
    if [[ "$code" == 200 ]]; then log "https://$DOMAIN/health: 200"; return 0; fi
    sleep 15
  done
  die "https://$DOMAIN/health answered $code (see scripts/prod-status.sh)"
}

web() {
  clean_source
  local bucket dist sha
  bucket="$(json_get "$(prod_out persistent web_bucket)" id)"
  dist="$(prod_out edge distribution_id)"
  sha="$(git -C "$(winpath "$REPO")" rev-parse --short=12 HEAD)"
  (cd "$REPO/web" && { [[ "${NPM_CI:-1}" == 0 ]] || npm ci --no-audit --no-fund; } && VITE_API_URL= VITE_AI_ENABLED="${AI:-true}" VITE_LAB_ENABLED="${LAB:-true}" npm run build) || die "web build failed"
  # Old hashed assets stay (no --delete): a browser holding the previous index still loads its chunks.
  aws s3 sync --only-show-errors --exclude index.html --cache-control "public,max-age=31536000,immutable" \
    "$(winpath "$REPO/web/dist")" "s3://$bucket/" || die "asset upload failed"
  if aws s3api head-object --bucket "$bucket" --key index.html >/dev/null 2>&1; then
    aws s3 cp --only-show-errors "s3://$bucket/index.html" "s3://$bucket/_releases/previous/index.html" || die "could not keep the previous index"
  fi
  aws s3 cp --only-show-errors --cache-control "no-cache" "$(winpath "$REPO/web/dist/index.html")" "s3://$bucket/_releases/$sha/index.html"
  aws s3 cp --only-show-errors --cache-control "no-cache" "$(winpath "$REPO/web/dist/index.html")" "s3://$bucket/index.html" \
    || die "index upload failed"
  MSYS_NO_PATHCONV=1 aws cloudfront create-invalidation --distribution-id "$dist" --paths "/index.html" "/" >/dev/null \
    || die "invalidation failed"
  log "web $sha released (previous index: _releases/previous/index.html)"
}

case "$STEP" in
  plan)
    [[ -n "${1:-}" ]] || die "plan <stack>|all"
    if [[ "$1" == all ]]; then for s in "${STACKS[@]}"; do plan_stack "$s"; done; else plan_stack "$1"; fi ;;
  apply) apply_stack "${1:?stack}" ;;
  publish) publish ;;
  migrate) migrate ;;
  services) deploy_services ;;
  web) web ;;
  unfreeze) freeze false "release verified"; log "dispatch unfrozen" ;;
  all)
    publish; migrate; deploy_services; web
    bash "$HERE/prod-verify.sh" || die "prod-verify.sh failed: dispatch stays frozen (rollback: scripts/prod-rollback.sh)"
    freeze false "release verified"; log "dispatch unfrozen" ;;
  *) die "usage: $0 plan <stack>|all | apply <stack> | publish | migrate | services | web | unfreeze | all" ;;
esac
