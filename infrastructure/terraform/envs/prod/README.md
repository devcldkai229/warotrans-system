# WaroTrans production on AWS (`envs/prod`)

This folder runs production at https://synctis.in. Playback is served from media.synctis.in, and CloudFront reaches the ALB through origin.synctis.in. It replaces two older setups: `envs/demo/*` (the AWS demo) and `envs/dev` (the laptop Evidence stack). Production took over their resources **without recreating them**. Their Terraform state moved to the prod keys, and those old folders now carry a `RETIRED` marker. Every plan run in a retired folder fails.

All commands below use the scripts in `infrastructure/terraform/scripts/prod-*.sh`. The scripts:

- need aws CLI v2 signed in with the operator profile, terraform >= 1.10, python3, curl and openssl (docker and node only for publishing);
- check every exit code;
- never print a secret;
- apply only saved plans that `plan_guard.py` accepted.

## Stacks and ownership

| Stack | State key | Owns | Never |
|---|---|---|---|
| `dns` | `warotrans/prod/dns.tfstate` | ACM certificates (us-east-1 for CloudFront: synctis.in + media; ap-southeast-1 for the ALB: origin + synctis.in) and their validation records. It only **reads** the hosted zone. | owning or deleting the hosted zone |
| `evidence` | `warotrans/prod/evidence.tfstate` (from `envs/dev`) | bucket-wide settings of `warotrans-ob-storage` (policy, lifecycle, notification), SQS + DLQs, MediaConvert queue + role, EventBridge rule, the playback CloudFront on media.synctis.in, the signing public key `prod-v1`, alarms, CloudTrail `warotrans-prod-management` (`audit/cloudtrail/`), the laptop IAM users | `terraform destroy` |
| `persistent` | `warotrans/prod/persistent.tfstate` (from `demo/persistent`) | VPC, subnets, security groups (ALB: one 443 rule from the CloudFront prefix list), RDS `warotrans-demo`, MongoDB EC2 + EBS, ECR, Secrets Manager `warotrans-demo/*`, IoT things/policies, IAM, GitHub OIDC roles, log groups, web bucket `warotrans-demo-web-<account>`, SSM `/warotrans-prod/release`, IAM Access Analyzer (the budget exists only with `enable_budget=true`: off by owner decision, costs watched with `prod-status.sh --cost`) | `terraform destroy` |
| `edge` | `warotrans/prod/edge.tfstate` | the web CloudFront (alias synctis.in, TLS 1.2+, security headers, CSP report-only), the origin-verify secret value, and the public A/AAAA records for synctis.in and media when `publish_dns=true` | |
| `runtime` | `warotrans/prod/runtime.tfstate` | the parts billed by the hour: NAT, ECR endpoints, ALB (HTTPS, the dns certificate), the `origin.synctis.in` alias, the ECS cluster + nodes, the 5 services, the migrate task definition | holding data (it is destroyed every evening in lab-hours mode) |

The physical names are the demo's: cluster `warotrans-demo`, secrets `warotrans-demo/*`, RDS `warotrans-demo`. Renaming them would mean recreating data resources, so they stay. These buckets are reused unchanged and never replaced:

- `warotrans-ob-storage`
- `warotrans-demo-web-<account>`
- `warotrans-tfstate-<account>`

## Operating mode (`prod.env`)

- `OPERATING_MODE=lab-hours`:
  - `prod-start.sh` builds the runtime every morning;
  - `prod-stop.sh --yes` removes it every evening, but only after the deployment guard reports an idle fleet with all footage uploaded;
  - RDS and MongoDB are stopped together with the runtime.
- `OPERATING_MODE=always-on`:
  - the runtime stays up and `prod-stop.sh` refuses to run;
  - estimated cost ≈ 85–95 USD/month, against ≈ 35–45 USD in lab-hours mode at about 8 h/day on weekdays.
- **AWS starts a stopped RDS by itself after 7 days.** `prod-status.sh` warns about this. Run `prod-stop.sh --yes` again within a week. No scheduled job does it yet.

## First production start (order matters)

```bash
cd infrastructure/terraform
scripts/prod-preflight.sh                      # read-only; fix every FAIL (cost tag, SG quota, NS, ...)
scripts/prod-migrate-state.sh                  # dry run: what moves
CONFIRM=MIGRATE scripts/prod-migrate-state.sh --apply   # state only; commit the RETIRED markers afterwards
scripts/prod-bootstrap.sh cloudfront-key       # prod-v1 signing key (private -> SSM, public -> envs/prod/evidence)
scripts/prod-bootstrap.sh secrets              # fresh jwt_key, evidence_service_token, deploy_operator_token
scripts/prod-bootstrap.sh ai                   # OpenAI key + svc-ai password from backend/src/Warotrans.AI/.env
scripts/prod-bootstrap.sh iot-host             # new Host certificate
scripts/prod-deploy.sh plan all                # REVIEW each saved plan (expected changes below)
scripts/prod-deploy.sh apply dns               # certificates; wait for ISSUED
scripts/prod-deploy.sh apply evidence
scripts/prod-deploy.sh apply persistent
scripts/prod-deploy.sh apply edge              # publish_dns=false first; set true when verified
scripts/upload-semantic-bundle.sh              # map_one_v032 (fingerprint = prod.env MAP_FINGERPRINT)
scripts/prod-deploy.sh publish                 # images + release manifest (release branch / v* tag, clean tree)
scripts/prod-start.sh                          # databases on, runtime, services, /health
scripts/prod-bootstrap.sh db --rotate          # new RDS passwords (runs inside the VPC)
scripts/prod-bootstrap.sh mongo --rotate
CONFIRM=APPLY scripts/prod-deploy.sh services  # tasks start with the new values
scripts/prod-deploy.sh web
scripts/prod-verify.sh                         # automated A-items; then the manual list below
```

Robots need these steps, run per robot:

1. `scripts/prod-bootstrap.sh robot-cert RBT-00x` issues the certificate. Copy it to the robot with scp into `~/.config/warotrans/iot/` (chmod 600), then deactivate the robot's old certificate.
2. Set up `~/.config/warotrans/cloud.env` from `tools/cloud.env.example` (MODE=cloud, `WARO_DEPLOYMENT_GENERATION=g1`, `WARO_MAP_CODE=MAP-ONE-V032`).
3. Run `tools/harden_pi.sh --apply --lab-subnet <cidr>`.

## Day to day

```bash
scripts/prod-start.sh            # morning (lab-hours)
scripts/prod-status.sh [--cost]  # anytime
scripts/prod-stop.sh --yes       # evening: waits for the guard, then removes the runtime, stops the databases
```

## Release

- **From the operator machine:** run `scripts/prod-deploy.sh all`. It runs publish → migrate → services → web → `prod-verify.sh` → unfreeze. The migrate step freezes dispatch, waits for an idle fleet, and takes a manual RDS snapshot before migrating.
- **From GitHub:**
  1. Run `publish-images.yml`, then `deploy-prod.yml`. Both work only from the release branch or a v* tag.
  2. `deploy-prod.yml` runs in the `prod` environment, which needs required reviewers and the secret `PROD_DEPLOY_TOKEN`.
  3. CI never migrates: it refuses a release whose schema differs from the running one.
  4. Dispatch stays frozen until `prod-verify.sh` passes and someone runs `prod-deploy.sh unfreeze`.
- **Rollback:**
  - `scripts/prod-rollback.sh [sha]` puts back the images of the previous release, read from the SSM history.
  - The database is never rolled back automatically. To undo a migration, restore the `warotrans-prod-pre-migrate-*` snapshot to a new instance, check it, and switch over by hand.

## Expected changes of the first plans (after the state migration)

These changes are **intended**. Anything else is a reason to stop and investigate.

- **persistent:**
  - The GitHub `lab` role, its PowerUser attachment and its IAM inline policy are **destroyed** (S8: no broad CI role).
  - The deploy/publish trust policies narrow to environment `prod` and to the release branch and v* tags.
  - The PassRole condition is added.
  - `/warotrans-prod/release` and the `origin-verify` secret are created. The demo SSM parameters are **forgotten**, not deleted.
  - The ALB security group switches from 80 to 443.
  - Access Analyzer and the evidence-storage Mongo backup lifecycle are created (no budget: `enable_budget=false`).
- **evidence:**
  - `module.cdn[0]` moves to `module.cdn`.
  - The new public key `prod-v1` is created before the old `v1` is deleted (shown as a REVIEW rotation, not a REJECT).
  - The playback alias media.synctis.in and its certificate are added.
  - The bucket policy gains the CloudTrail statements.
  - The CloudTrail trail and the Mongo backup lifecycle rule are created.
- **edge:** everything is created (the demo edge state was empty).
- **runtime:** everything is created by `prod-start.sh`.

`plan_guard.py` rejects any delete or replace of: buckets and their controls, RDS, EBS/EC2, log groups, secrets, SSM, IoT, ECR, DNS zone, certificates, CloudFront, SQS, MediaConvert, EventBridge, CloudTrail, VPC and subnets. A deliberate exception must be named with `PLAN_GUARD_ALLOW=<address>` and written in the change note.

## Manual acceptance (not scripted)

- Trip Replay of a finished run plays from media.synctis.in, with a signed grant of 10 minutes.
- Live Camera from a robot works remotely through the CloudRelay; it does not reach the robot's LAN port.
- An AI investigation runs, using the svc-ai account (read-only).
- Both robots come online and carry the same map fingerprint as `prod.env`. A traffic grant succeeds.
- Mobile app sign-in against https://synctis.in works.
- After 10 failed sign-ins in 15 minutes, the account locks.

## Known limits (open)

- Database connections use `SSL Mode=Require`, not `verify-full` (S13): the RDS CA bundle is not yet in the images.
- The laptop Evidence IAM users from `envs/dev` still exist (evidence-iam). Remove them once no laptop records to AWS.
- `scripts/restore-dev-data.sh` and `scripts/lab.sh` are demo-only.
