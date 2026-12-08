#!/usr/bin/env bash
# Starts production for the day (lab-hours) or after maintenance (deployment plan §14): RDS + MongoDB on, the runtime
# stack applied from a saved plan that plan_guard.py accepted (NAT, ECR endpoints, ALB, origin.synctis.in, ECS with the
# release recorded in SSM), services stable, /health through CloudFront, dispatch unfrozen.
#   scripts/prod-start.sh [--yes]          --yes / CONFIRM=START: no prompt before the apply
#   KEEP_FROZEN=1 scripts/prod-start.sh    leave dispatch frozen (e.g. a release follows)
source "$(dirname "$0")/prod-lib.sh"
[[ "${1:-}" == "--yes" ]] && export CONFIRM=START

rds="$(prod_out persistent rds_identifier)"; mongo="$(prod_out persistent mongo_instance_id)"

log "databases on"
st="$(aws rds describe-db-instances --region "$REGION" --db-instance-identifier "$rds" --query 'DBInstances[0].DBInstanceStatus' --output text)"
case "$st" in
  stopped) aws rds start-db-instance --region "$REGION" --db-instance-identifier "$rds" >/dev/null || die "RDS start failed" ;;
  available|starting) ;;
  *) die "RDS $rds is '$st': wait or investigate before starting" ;;
esac
aws ec2 start-instances --region "$REGION" --instance-ids "$mongo" >/dev/null || die "MongoDB host start failed"
aws ec2 wait instance-running --region "$REGION" --instance-ids "$mongo" || die "MongoDB host not running"
aws rds wait db-instance-available --region "$REGION" --db-instance-identifier "$rds" || die "RDS not available"
log "RDS available, MongoDB host running"

log "runtime stack"
plan="$(tf_plan runtime)"
terraform -chdir="$PROD_DIR/runtime" show -no-color "$(winpath "$plan")" | grep -E '^(Plan:|No changes)' || true
confirm "Apply the runtime plan (hourly cost starts)" START
tf_apply_plan runtime "$plan"

log "services"
cluster="$(prod_out runtime cluster_name)"
while read -r s; do
  aws ecs update-service --region "$REGION" --cluster "$cluster" --service "$s" --task-definition "$s" --desired-count 1 \
    --query 'service.taskDefinition' --output text || die "update-service $s failed"
done < <(services)
services_stable

code=""
for _ in $(seq 1 40); do
  code="$(edge_curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$DOMAIN/health" || true)"
  [[ "$code" == 200 ]] && break
  sleep 15
done
[[ "$code" == 200 ]] || die "https://$DOMAIN/health answered '$code' (CloudFront/ALB/Host: scripts/prod-status.sh)"
log "https://$DOMAIN/health: 200"

if [[ -z "${KEEP_FROZEN:-}" ]]; then freeze false "production started" && log "dispatch unfrozen"; else log "dispatch stays frozen (KEEP_FROZEN)"; fi
log "started. Robots: power on, check scripts/prod-status.sh (robots online, map fingerprint)"
