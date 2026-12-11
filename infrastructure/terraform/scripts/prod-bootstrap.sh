#!/usr/bin/env bash
# One-time (and rotation) bootstrap of the production secrets and keys (deployment plan §5, S6, S10-S12). Writes only
# secret VALUES (Secrets Manager / SSM SecureString) and local git-ignored files; never prints a value; changes no
# Terraform state. Each step is idempotent: a value already made for this DEPLOYMENT_GENERATION is kept unless --rotate.
#
#   scripts/prod-bootstrap.sh secrets [--rotate]   jwt_key, evidence_service_token, deploy_operator_token (fresh for
#                                                  production: the demo/laptop values are replaced once per generation)
#   scripts/prod-bootstrap.sh cloudfront-key       Evidence signing key prod-v1: private -> SSM, public -> envs/prod/evidence
#   scripts/prod-bootstrap.sh db [--rotate]        RDS roles + connection strings (needs the runtime running: SSM via NAT)
#   scripts/prod-bootstrap.sh mongo [--rotate]     MongoDB users + connection string (same)
#   scripts/prod-bootstrap.sh ai [env file]        openai_api_key + svc_password of the minimal read-only svc-ai account
#   scripts/prod-bootstrap.sh iot-host             new IoT certificate of the Host -> Secrets Manager
#   scripts/prod-bootstrap.sh robot-cert RBT-001   new IoT certificate of a robot -> ~/.warotrans-iot/<thing> (copy to the
#                                                  robot by scp, chmod 600; then deactivate the robot's old certificate)
#   scripts/prod-bootstrap.sh status               which steps are done (names only)
# Order of a first production start: cloudfront-key, secrets, ai, iot-host (before the evidence/runtime applies), then
# with the runtime up: db --rotate, mongo --rotate, scripts/prod-deploy.sh services (tasks pick up the new values).
source "$(dirname "$0")/prod-lib.sh"
HERE="$(cd "$(dirname "$0")" && pwd)"
STEP="${1:-status}"; shift || true

app_get() { # app_get <key> -> value or "" (stdin pipeline, the value stays in this process)
  secret_get warotrans-demo/app | "$PY" -c 'import json,sys;print(json.load(sys.stdin).get(sys.argv[1],""))' "$1"
}

secrets() {
  local rotate=false; [[ "${1:-}" == "--rotate" ]] && rotate=true
  if [[ "$rotate" != true && "$(app_get prod_generation)" == "$DEPLOYMENT_GENERATION" ]] \
    && [[ -n "$(app_get deploy_operator_token)" ]]; then
    log "warotrans-demo/app: already rotated for production $DEPLOYMENT_GENERATION (use --rotate to replace)"
    return 0
  fi
  if runtime_running; then
    log "runtime is running: the new jwt_key signs out every session and the Host/Recorder need a redeploy"
    confirm "Rotate the application secrets of a running production" ROTATE
  fi
  secret_merge warotrans-demo/app "$("$PY" -c 'import json,secrets,sys
print(json.dumps({"jwt_key":secrets.token_urlsafe(64),"evidence_service_token":secrets.token_urlsafe(48),
 "deploy_operator_token":secrets.token_urlsafe(48),"prod_generation":sys.argv[1]}))' "$DEPLOYMENT_GENERATION")"
  log "warotrans-demo/app: jwt_key, evidence_service_token, deploy_operator_token replaced (generation $DEPLOYMENT_GENERATION)"
  runtime_running && log "now: scripts/prod-deploy.sh services (tasks read secrets only at start)"
  return 0
}

cloudfront_key() {
  local pem="$PROD_DIR/evidence/cloudfront_public_key.pem" param="/warotrans/evidence/prod/cloudfront-private-key" n
  n="$(MSYS_NO_PATHCONV=1 aws ssm describe-parameters --region "$REGION" --parameter-filters "Key=Name,Values=$param" \
    --query 'length(Parameters)' --output text)"
  if [[ "$n" == 1 && -s "$pem" ]]; then log "signing key present (SSM $param + envs/prod/evidence PEM)"; return 0; fi
  if [[ "$n" == 1 ]]; then
    die "SSM $param exists but the public PEM is missing here: rotate instead (new cloudfront_key_version, see envs/prod/README.md)"
  fi
  PEM_OUT="$pem" bash "$HERE/gen-cloudfront-key.sh" prod prod-v1
}

status() {
  local n
  [[ "$(app_get prod_generation)" == "$DEPLOYMENT_GENERATION" ]] && log "secrets: rotated for $DEPLOYMENT_GENERATION" \
    || log "secrets: NOT rotated for production"
  n="$(MSYS_NO_PATHCONV=1 aws ssm describe-parameters --region "$REGION" --parameter-filters \
    "Key=Name,Values=/warotrans/evidence/prod/cloudfront-private-key" --query 'length(Parameters)' --output text)"
  [[ "$n" == 1 && -s "$PROD_DIR/evidence/cloudfront_public_key.pem" ]] && log "cloudfront-key: present" || log "cloudfront-key: missing"
  log "IoT certificates ACTIVE: $(aws iot list-certificates --region "$REGION" --query 'length(certificates[?status==`ACTIVE`])' --output text)"
  log "runtime running: $(runtime_running && echo yes || echo no) (db/mongo steps need it)"
}

case "$STEP" in
  secrets) secrets "${1:-}" ;;
  cloudfront-key) cloudfront_key ;;
  db)
    runtime_running || die "db needs the runtime (the SQL runs on the MongoDB host through SSM via the NAT): prod-start.sh"
    bash "$HERE/db-bootstrap.sh" "$@" && bash "$HERE/db-grant-app.sh" ;;
  mongo)
    runtime_running || die "mongo needs the runtime (prod-start.sh)"
    bash "$HERE/mongo-bootstrap.sh" "$@" ;;
  ai) bash "$HERE/ai-secrets.sh" "$@" ;;
  iot-host) bash "$HERE/iot-issue-cert.sh" warotrans-host ;;
  robot-cert)
    [[ "${1:-}" =~ ^(RBT-00[0-9]|SIM-00[0-9])$ ]] || die "robot-cert RBT-001|RBT-002"
    bash "$HERE/iot-issue-cert.sh" "$1" ;;
  status) status ;;
  *) die "usage: $0 secrets [--rotate] | cloudfront-key | db [--rotate] | mongo [--rotate] | ai [env] | iot-host | robot-cert <thing> | status" ;;
esac
