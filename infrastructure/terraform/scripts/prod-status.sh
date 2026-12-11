#!/usr/bin/env bash
# What production is doing now and what it costs per hour (read-only).
#   scripts/prod-status.sh            infrastructure, services, health, deployment guard, robots
#   scripts/prod-status.sh --cost     also month-to-date cost of tag Project=WaroTrans (Cost Explorer, ~0.01 USD a call)
source "$(dirname "$0")/prod-lib.sh"
tag=Name=tag:Project,Values=WaroTrans
log "mode $OPERATING_MODE, domain $DOMAIN, generation $DEPLOYMENT_GENERATION, map $MAP_CODE ${MAP_FINGERPRINT:0:8}"
for s in "${STACKS[@]}"; do printf '  state %-10s %s resources\n' "$s" "$(state_count "$s")"; done
echo "  NAT gateways (hourly): $(aws ec2 describe-nat-gateways --region "$REGION" --filter "$tag" Name=state,Values=available,pending --query 'length(NatGateways)' --output text)"
echo "  load balancers: $(aws elbv2 describe-load-balancers --region "$REGION" --query "length(LoadBalancers[?starts_with(LoadBalancerName,'$(prod_out persistent name)')])" --output text)"
echo "  EC2 running: $(aws ec2 describe-instances --region "$REGION" --filters "$tag" Name=instance-state-name,Values=running,pending --query 'Reservations[].Instances[].Tags[?Key==`Name`]|[].Value' --output text)"
rds_st="$(aws rds describe-db-instances --region "$REGION" --db-instance-identifier "$(prod_out persistent rds_identifier)" --query 'DBInstances[0].DBInstanceStatus' --output text)"
echo "  RDS: $rds_st"
if [[ "$rds_st" == available ]] && ! runtime_running; then
  echo "  WARN  RDS is running without the runtime (AWS restarts a stopped RDS after 7 days): scripts/prod-stop.sh --yes"
fi
if runtime_running; then
  cluster="$(prod_out runtime cluster_name)"
  mapfile -t svc < <(services)
  aws ecs describe-services --region "$REGION" --cluster "$cluster" --services "${svc[@]}" \
    --query 'services[].[serviceName,status,desiredCount,runningCount,taskDefinition]' --output text | sed 's/^/  /'
  echo "  health: $(edge_curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$DOMAIN/health" || true)"
  if body="$(readiness 2>/dev/null)"; then
    "$PY" -c 'import json,sys
r=json.loads(sys.argv[1])
f=r.get("freeze") or {}
print("  guard: ready=%s frozen=%s blockers=%s" % (r.get("ready"), f.get("frozen"), "; ".join(r.get("blockers") or []) or "-"))
for b in r.get("robots") or []:
    print("  robot %s online=%s enabled=%s" % (b.get("code"), b.get("isOnline"), b.get("isEnabled")))' "$body"
  else
    echo "  guard: not reachable (Host down or no deploy token)"
  fi
  echo "  release: $(aws ssm get-parameter --region "$REGION" --name "$(prod_out persistent release_parameter)" --query Parameter.Value --output text \
    | "$PY" -c 'import json,sys;r=json.load(sys.stdin);print(r.get("git_sha","none"), (r.get("map") or {}).get("fingerprint","")[:8])')"
else
  echo "  runtime: off (the web loads, the API answers 502)"
fi
if [[ "${1:-}" == "--cost" ]]; then
  start="$(date -u +%Y-%m-01)"; end="$(date -u -d tomorrow +%Y-%m-%d 2>/dev/null || date -u +%Y-%m-%d)"
  aws ce get-cost-and-usage --time-period "Start=$start,End=$end" --granularity MONTHLY --metrics UnblendedCost \
    --filter '{"Tags":{"Key":"Project","Values":["WaroTrans"]}}' \
    --query 'ResultsByTime[0].Total.UnblendedCost.[Amount,Unit]' --output text | sed 's/^/  month to date (tag Project): /'
fi
