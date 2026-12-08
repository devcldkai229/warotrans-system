#!/usr/bin/env bash
# Automated acceptance checks of a running production: the parts of the A-items (deployment plan §12, A01-A36) a
# script can prove; ids follow that table (A33a = first check of A33). The rest stays manual (envs/prod/README.md). Read-only
# except: 11 login attempts with a random, non-existent username (proves the per-viewer rate limit; this machine's
# address is limited for about a minute afterwards). Report: $WORK/reports/verify-<time>.txt. Exit 1 on any FAIL.
#   scripts/prod-verify.sh
source "$(dirname "$0")/prod-lib.sh"
runtime_running || die "the runtime is not running (scripts/prod-start.sh)"
REPORT="$WORK/reports/verify-$(date -u +%Y%m%dT%H%M%SZ).txt"
FAILS=0
result() { printf '%-5s %-5s %s\n' "$1" "$2" "$3" | tee -a "$REPORT"; [[ "$1" == FAIL ]] && FAILS=$((FAILS + 1)); return 0; }
check() { # check <A-id> <description> <condition command...>
  local id="$1" what="$2"; shift 2
  if "$@"; then result PASS "$id" "$what"; else result FAIL "$id" "$what"; fi
}
code_of() { edge_curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@" || true; }
eq() { [[ "$1" == "$2" ]]; }

: > "$REPORT"
H="$(edge_curl -s -D - -o /dev/null --max-time 15 "https://$DOMAIN/" | tr -d '\r' | tr 'A-Z' 'a-z')"
check A01 "web https://$DOMAIN/ answers 200" grep -q '^http/[0-9.]* 200' <<<"$H"
check A33a "HSTS one year with subdomains" grep -q '^strict-transport-security: max-age=31536000; includesubdomains' <<<"$H"
check A33b "X-Content-Type-Options nosniff, X-Frame-Options DENY, Referrer-Policy" \
  bash -c 'grep -q "^x-content-type-options: nosniff" <<<"$1" && grep -q "^x-frame-options: deny" <<<"$1" && grep -q "^referrer-policy:" <<<"$1"' _ "$H"
check A33c "CSP present (report-only first)" grep -qE '^content-security-policy(-report-only)?:' <<<"$H"
check A04a "/health through CloudFront 200" eq "$(code_of "https://$DOMAIN/health")" 200
# The ALB accepts only CloudFront's address ranges (security group): from here the origin times out (000); if it is
# reached at all, the listener refuses a request without X-Origin-Verify (403). 200 is a FAIL.
origin_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$ORIGIN_DOMAIN/health" || true)"
check A31a "origin not reachable without CloudFront (got $origin_code: 000 or 403)" grep -qE '^(000|403)$' <<<"$origin_code"
check A33d "plain http of the origin closed (no listener 80 reachable)" \
  bash -c '! curl -s -o /dev/null --max-time 8 "http://$1/health"' _ "$ORIGIN_DOMAIN"
# The Host's fallback policy (authenticated user) answers an UNMAPPED /api route with 401 before routing could say 404,
# and Production refuses Lab:Enabled at start (ProductionConfiguration): the Lab route must look exactly like a route
# that does not exist.
lab_code="$(code_of "https://$DOMAIN/api/lab/scenarios")"; none_code="$(code_of "https://$DOMAIN/api/no-such-route-verify")"
check A31b "Fault Injection Lab not mapped in Production (lab $lab_code = unmapped $none_code, 401/404)" bash -c '[[ "$1" == "$2" && "$1" =~ ^(401|404)$ ]]' _ "$lab_code" "$none_code"
# Only /api/* reaches the Host; /openapi/* goes to the private web bucket (403/404), and the Host maps it in Development only.
oa_code="$(code_of "https://$DOMAIN/openapi/v1.json")"
check A31d "OpenAPI document not served in Production (got $oa_code: 403/404)" grep -qE '^(403|404)$' <<<"$oa_code"
check A31e "an /api route without a token is refused (401)" eq "$(code_of "https://$DOMAIN/api/evidence/journals")" 401
check A31c "deployment guard refuses without token (401)" eq "$(code_of "https://$DOMAIN/api/system/deployment/readiness")" 401
guard_ok() { readiness >/dev/null 2>&1; }
check GUARD "deployment guard answers with the operator token" guard_ok
user="verify-$("$PY" -c 'import secrets;print(secrets.token_hex(6))')"
codes=""
for _ in $(seq 1 11); do
  codes+="$(code_of -X POST -H 'Content-Type: application/json' --data "{\"username\":\"$user\",\"password\":\"wrong-password\"}" \
    "https://$DOMAIN/api/identity/login") "
done
check A32 "login rate limit per viewer (429 within 11 attempts: $codes)" grep -q 429 <<<"$codes"
check A19 "media without signature refused (403)" eq "$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$MEDIA_DOMAIN/playback/verify-probe.m3u8" || true)" 403
cluster="$(prod_out runtime cluster_name)"; mapfile -t svc < <(services)
counts="$(aws ecs describe-services --region "$REGION" --cluster "$cluster" --services "${svc[@]}" --query 'services[].[desiredCount,runningCount]' --output text)"
check A29 "every ECS service running = desired >= 1" "$PY" -c 'import sys
rows=[l.split() for l in sys.argv[1].splitlines() if l.strip()]
sys.exit(0 if rows and all(r[0]==r[1] and int(r[0])>=1 for r in rows) else 1)' "$counts"
rel="$(aws ssm get-parameter --region "$REGION" --name "$(prod_out persistent release_parameter)" --query Parameter.Value --output text)"
check A08 "release pinned by digest, map fingerprint = prod.env" "$PY" -c 'import json,re,sys
r=json.loads(sys.argv[1])
ok=r.get("images") and all(re.search(r"@sha256:[0-9a-f]{64}$",v) for v in r["images"].values())
sys.exit(0 if ok and (r.get("map") or {}).get("fingerprint")==sys.argv[2] else 1)' "$rel" "$MAP_FINGERPRINT"
check A35 "CloudTrail warotrans-prod-management logging" eq "$(aws cloudtrail get-trail-status --region "$REGION" --name warotrans-prod-management --query IsLogging --output text 2>/dev/null)" True
echo "verify: $FAILS FAIL; manual items (Trip Replay, Live Camera, AI, robots) in envs/prod/README.md; report $REPORT"
((FAILS == 0))
