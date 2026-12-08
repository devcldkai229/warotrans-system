#!/usr/bin/env bash
# Stops production at the end of the lab day (OPERATING_MODE=lab-hours only, deployment plan §14). In order, each step
# must succeed before the next:
#   1. dispatch frozen, then the deployment guard must report ready: no active job, no cargo on a robot, no open
#      recovery, every robot idle, all footage uploaded (otherwise NOTHING is stopped; waits GUARD_TIMEOUT_SECONDS);
#   2. ECS services to 0 and stable;
#   3. the runtime stack destroyed through a saved destroy plan that plan_guard.py accepted (runtime holds no data);
#   4. MongoDB host and RDS stopped (the data stays; RDS starts by itself after 7 days: prod-status.sh warns).
# DNS, certificates, CloudFront (the web keeps loading; the API answers 502), buckets, secrets, IoT stay.
#   scripts/prod-stop.sh --yes
#   ALLOW_EVIDENCE_BACKLOG=true scripts/prod-stop.sh --yes   stop although footage is still uploading (it resumes from the
#                                                            robots' spool at the next start)
source "$(dirname "$0")/prod-lib.sh"
[[ "$OPERATING_MODE" == lab-hours ]] || die "OPERATING_MODE=$OPERATING_MODE: production is always on (maintenance: prod-deploy.sh)"
[[ "${1:-}" == "--yes" ]] || die "stops production for the day: re-run with --yes"

if runtime_running; then
  guard_enter "lab-hours stop" "${ALLOW_EVIDENCE_BACKLOG:-}"
  cluster="$(prod_out runtime cluster_name)"
  log "services to 0"
  while read -r s; do
    aws ecs update-service --region "$REGION" --cluster "$cluster" --service "$s" --desired-count 0 >/dev/null \
      || die "update-service $s failed"
  done < <(services)
  services_stable
  log "runtime stack: destroy plan"
  plan="$(tf_plan runtime --destroy)"
  terraform -chdir="$PROD_DIR/runtime" show -no-color "$(winpath "$plan")" | grep -E '^(Plan:|No changes)' || true
  tf_apply_plan runtime "$plan"
  [[ "$(state_count runtime)" == 0 ]] || die "runtime state still holds resources after the destroy"
else
  log "runtime stack not running"
fi

rds="$(prod_out persistent rds_identifier)"; mongo="$(prod_out persistent mongo_instance_id)"
log "databases off"
aws ec2 stop-instances --region "$REGION" --instance-ids "$mongo" >/dev/null || die "MongoDB host stop failed"
st="$(aws rds describe-db-instances --region "$REGION" --db-instance-identifier "$rds" --query 'DBInstances[0].DBInstanceStatus' --output text)"
case "$st" in
  available) aws rds stop-db-instance --region "$REGION" --db-instance-identifier "$rds" >/dev/null || die "RDS stop failed" ;;
  stopped|stopping) ;;
  *) die "RDS $rds is '$st': not stopped (check scripts/prod-status.sh)" ;;
esac
log "stopped. RDS restarts by itself after 7 days stopped: run prod-status.sh / prod-stop.sh again before then"
