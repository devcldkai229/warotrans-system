#!/usr/bin/env bash
# Whole first production start in ONE command (after dns/persistent/evidence are applied and the bootstrap is done):
#   docker -> edge (publish_dns=false) -> publish images -> prod-start (frozen) -> migrate -> services -> web
#   -> edge (publish_dns=true) -> wait for DNS -> prod-verify -> dispatch unfrozen.
# Database / Mongo passwords are NOT rotated (owner decision 2026-12-09): the existing connection strings are kept.
# FIRST_START=1 for migrate/services: robots are not on production yet, so the guard does not wait for an idle fleet.
# Every step uses the guarded scripts (saved plan + plan_guard; no `|| true` where it matters). Resumable:
#   FROM=<step> scripts/prod-up.sh      steps: docker edge publish start restore migrate services web dns verify unfreeze
# restore (owner decision 2026-12-09): the laptop data (Postgres warotrans + warotrans_evidence, Mongo operations, map
# files incl. the published MAP_CODE of prod.env) REPLACES the old demo data on RDS/MongoDB; an RDS snapshot is taken first. SKIP_RESTORE=1 skips it.
# Hourly cost starts at the "start" step (~0.25 USD/h). Stop after the lab: scripts/prod-stop.sh
#
#   cd infrastructure/terraform && bash scripts/prod-up.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
export TF_PLUGIN_DIR="${TF_PLUGIN_DIR:-$(cygpath -m "$TEMP" 2>/dev/null || echo /tmp)/tfmirror}"
[[ -d "$TF_PLUGIN_DIR" ]] || unset TF_PLUGIN_DIR # no offline mirror: terraform downloads the provider
# demo-lib tf_out (used by restore-dev-data.sh / db-grant-app.sh) runs its own init: give it the mirror too
[[ -n "${TF_PLUGIN_DIR:-}" ]] && export TF_CLI_ARGS_init="-plugin-dir=$TF_PLUGIN_DIR"
source "$HERE/prod-lib.sh"

STEPS=(docker edge publish start restore migrate services web dns verify unfreeze)
FROM="${FROM:-docker}"
started=false
run() { [[ "$started" == true || "$1" == "$FROM" ]] && started=true; [[ "$started" == true ]]; }
step() { printf '\n========== %s ==========\n' "$*"; }
[[ " ${STEPS[*]} " == *" $FROM "* ]] || die "FROM must be one of: ${STEPS[*]}"

# --- checks before anything is changed -----------------------------------------------------------------------------
[[ "$(git -C "$(winpath "$REPO")" rev-parse --abbrev-ref HEAD)" == release ]] || die "checkout the release branch first"
[[ -z "$(git -C "$(winpath "$REPO")" status --porcelain -- backend web)" ]] || die "backend/ or web/ has uncommitted files"
[[ -z "$(git -C "$(winpath "$REPO/backend/src/Warotrans.AI")" status --porcelain)" ]] || die "Warotrans.AI has uncommitted files"
for s in dns persistent evidence; do [[ "$(state_count "$s")" != 0 ]] || die "stack $s is not applied"; done
log "release $(git -C "$(winpath "$REPO")" rev-parse --short=12 HEAD), account $ACCOUNT_ID, mode $OPERATING_MODE"

if run docker; then
  step "1/11 Docker"
  if ! docker info >/dev/null 2>&1; then
    DD="/c/Program Files/Docker/Docker/Docker Desktop.exe"
    [[ -f "$DD" ]] || die "Docker is not running and Docker Desktop was not found: start Docker yourself"
    log "starting Docker Desktop"; "$DD" >/dev/null 2>&1 &
    for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 5; done
  fi
  docker info >/dev/null 2>&1 || die "Docker did not start within 5 minutes"
  docker buildx inspect >/dev/null 2>&1 || die "docker buildx is not available"
  # The AI image RUNs pip inside linux/arm64: needs QEMU binfmt (lost on every Docker Desktop restart; "exec format error").
  if [[ "$(docker run --rm --platform linux/arm64 python:3.11-slim uname -m 2>/dev/null | tr -d '\r')" != aarch64 ]]; then
    log "registering arm64 emulation (binfmt)"
    docker run --privileged --rm tonistiigi/binfmt --install arm64 >/dev/null || die "could not register arm64 emulation"
  fi
  log "docker ready"
fi

if run edge; then
  step "2/11 edge (CloudFront synctis.in, no public DNS yet)"
  TF_VAR_publish_dns=false CONFIRM=APPLY bash "$HERE/prod-deploy.sh" apply edge
fi

if run publish; then
  step "3/11 publish (arm64 images -> ECR, release manifest -> SSM)"
  bash "$HERE/prod-deploy.sh" publish
fi

if run start; then
  step "4/11 start (RDS, MongoDB, NAT, ALB, ECS) - hourly cost starts"
  # Dispatch stays frozen until verify. A failed /health here can be the old schema: go on to migrate if the runtime is up.
  if ! KEEP_FROZEN=1 CONFIRM=START bash "$HERE/prod-start.sh"; then
    runtime_running || die "prod-start.sh failed before the runtime was applied"
    log "prod-start.sh stopped after the runtime was applied (health): continuing with the migration"
  fi
fi

if run restore && [[ -z "${SKIP_RESTORE:-}" ]]; then
  step "5/11 restore the laptop data (current DB + map $MAP_CODE) onto RDS / MongoDB"
  for c in warotrans-postgres warotrans-mongodb; do docker start "$c" >/dev/null || die "laptop container $c not found"; done
  for _ in $(seq 1 30); do docker exec warotrans-postgres pg_isready -U warotrans -d warotrans >/dev/null 2>&1 && break; sleep 2; done
  v032="$(docker exec warotrans-postgres psql -U warotrans -d warotrans -Atc "select status from navigation.map_versions where code = '$MAP_CODE'" | tr -d '\r')"
  [[ "$v032" == *PUBLISHED* ]] || die "the laptop database has no PUBLISHED $MAP_CODE (got '$v032'): nothing restored"
  log "laptop: $MAP_CODE is PUBLISHED"
  cluster_name="$(prod_out runtime cluster_name)"
  while read -r s; do # nothing writes to the databases while they are replaced; the services step starts them again
    aws ecs update-service --region "$REGION" --cluster "$cluster_name" --service "$s" --desired-count 0 --query 'service.serviceName' --output text >/dev/null || die "could not scale $s to 0"
  done < <(services)
  mapfile -t svc < <(services)
  aws ecs wait services-stable --region "$REGION" --cluster "$cluster_name" --services "${svc[@]}" || die "services did not stop"
  log "services stopped"
  rds="$(prod_out persistent rds_identifier)"; snap="warotrans-prod-pre-restore-$(date -u +%Y%m%d%H%M%S)"
  aws rds create-db-snapshot --region "$REGION" --db-instance-identifier "$rds" --db-snapshot-identifier "$snap" >/dev/null || die "RDS snapshot failed: nothing restored"
  log "snapshot $snap of the old demo data: waiting"
  aws rds wait db-snapshot-available --region "$REGION" --db-snapshot-identifier "$snap" || die "snapshot $snap not available"
  bash "$HERE/restore-dev-data.sh" --force || die "restore failed (old data: snapshot $snap); fix, then FROM=restore"
  log "laptop data restored (old demo data kept in snapshot $snap)"
fi

if run migrate; then
  step "6/11 migrate (RDS snapshot first, then the migration task)"
  FIRST_START=1 bash "$HERE/prod-deploy.sh" migrate
fi

if run services; then
  step "7/11 services (runtime plan of the release, services moved onto it, /health)"
  FIRST_START=1 CONFIRM=APPLY bash "$HERE/prod-deploy.sh" services
fi

if run web; then
  step "8/11 web (build -> S3, CloudFront invalidation)"
  bash "$HERE/prod-deploy.sh" web
fi

if run dns; then
  step "9/11 public DNS: synctis.in + media.synctis.in -> CloudFront"
  TF_VAR_publish_dns=true CONFIRM=APPLY bash "$HERE/prod-deploy.sh" apply edge
  for name in "$DOMAIN" "$MEDIA_DOMAIN"; do
    for i in $(seq 1 40); do
      "$PY" -c 'import socket,sys;socket.gethostbyname(sys.argv[1])' "$name" 2>/dev/null && break
      [[ $i == 40 ]] && die "$name does not resolve after 10 minutes (local DNS cache: ipconfig /flushdns, then FROM=verify)"
      sleep 15
    done
    log "$name resolves"
  done
fi

if run verify; then
  step "10/11 prod-verify (automated acceptance checks)"
  bash "$HERE/prod-verify.sh" || die "prod-verify.sh has FAIL lines (report in $WORK/reports): dispatch stays frozen; fix, then FROM=verify"
fi

if run unfreeze; then
  step "11/11 dispatch unfrozen"
  bash "$HERE/prod-deploy.sh" unfreeze
  log "DONE: https://$DOMAIN is live. Robots: cert + cloud.env + harden_pi (envs/prod/README.md). Stop after the lab: scripts/prod-stop.sh"
fi
