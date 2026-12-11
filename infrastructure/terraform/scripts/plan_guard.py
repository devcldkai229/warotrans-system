#!/usr/bin/env python3
"""Refuses a Terraform plan that would delete or replace production data (deployment plan §4.2).

    terraform show -json <plan> > plan.json
    python scripts/plan_guard.py --stack persistent plan.json [--allow <address>]... [--destroy]

Rules
  - A delete or replace (delete+create, either order) of a PROTECTED resource type fails, in every stack: buckets and
    their bucket-wide controls, the databases and their storage, secrets, IoT identities, ECR repositories, DNS zone,
    certificates, CloudFront distributions and keys, queues, MediaConvert, the VPC, log groups, the release parameter.
  - A destroy plan (--destroy) is accepted only for the runtime stack, and only when it touches no protected type.
  - Changes to S3 public access blocks and bucket notifications are listed as SENSITIVE (allowed, printed for review).
  - --allow <address> permits one exact resource address to be deleted (an approved change, written in the runbook).
  - "forget" (removed { destroy = false }) and moves are not deletions.
Exit 0 = accepted, 1 = rejected, 2 = usage. Prints a summary; never prints attribute values (they may be secret).
"""

from __future__ import annotations

import argparse
import json
import sys

PROTECTED_TYPES = {
    # data and storage
    "aws_s3_bucket", "aws_s3_bucket_policy", "aws_s3_bucket_lifecycle_configuration", "aws_s3_bucket_notification",
    "aws_s3_bucket_public_access_block", "aws_s3_bucket_server_side_encryption_configuration",
    "aws_s3_bucket_ownership_controls", "aws_s3_bucket_versioning",
    "aws_db_instance", "aws_db_subnet_group", "aws_db_parameter_group", "aws_db_snapshot",
    "aws_ebs_volume", "aws_volume_attachment", "aws_instance",
    "aws_cloudwatch_log_group",
    # identity and secrets
    "aws_secretsmanager_secret", "aws_secretsmanager_secret_version", "aws_ssm_parameter",
    "aws_iot_thing", "aws_iot_policy", "aws_iot_certificate",
    "aws_ecr_repository",
    # edge, DNS, certificates
    "aws_route53_zone", "aws_acm_certificate", "aws_acm_certificate_validation",
    "aws_cloudfront_distribution", "aws_cloudfront_public_key", "aws_cloudfront_key_group",
    "aws_cloudfront_origin_access_control",
    # evidence pipeline
    "aws_sqs_queue", "aws_sqs_queue_policy", "aws_media_convert_queue", "aws_cloudwatch_event_rule",
    "aws_cloudtrail",
    # network everything else hangs on
    "aws_vpc", "aws_subnet", "aws_internet_gateway",
}

# Resources that may legitimately be replaced in place of an older object (rotation creates the new one first).
ROTATING_TYPES = {"aws_cloudfront_public_key"}

SENSITIVE_UPDATE_TYPES = {"aws_s3_bucket_public_access_block", "aws_s3_bucket_notification", "aws_s3_bucket_policy"}


def classify(actions: list[str]) -> str:
    if actions == ["no-op"] or actions == ["read"]:
        return "none"
    if actions == ["create"]:
        return "create"
    if actions == ["update"]:
        return "update"
    if actions == ["delete"]:
        return "delete"
    if sorted(actions) == ["create", "delete"]:
        return "replace"
    if actions == ["forget"]:
        return "forget"
    return "+".join(actions)


def check(plan: dict, stack: str, allow: set[str], destroy: bool) -> tuple[list[str], dict[str, int], list[str]]:
    problems: list[str] = []
    sensitive: list[str] = []
    counts: dict[str, int] = {}
    for rc in plan.get("resource_changes", []):
        if rc.get("mode") != "managed":
            continue
        kind = classify(rc["change"]["actions"])
        counts[kind] = counts.get(kind, 0) + 1
        address, rtype = rc["address"], rc["type"]
        if kind in ("delete", "replace"):
            if address in allow:
                continue
            if rtype in PROTECTED_TYPES:
                if kind == "replace" and rtype in ROTATING_TYPES and "create" == rc["change"]["actions"][0]:
                    sensitive.append(f"rotation (create before destroy): {address}")
                    continue
                problems.append(f"{kind} of protected {address}")
            elif destroy and stack != "runtime":
                problems.append(f"destroy outside the runtime stack: {address}")
        elif kind == "update" and rtype in SENSITIVE_UPDATE_TYPES:
            sensitive.append(f"update of {address}")
    if destroy and stack != "runtime":
        problems.append(f"a destroy plan is only allowed for the runtime stack (got {stack})")
    return problems, counts, sensitive


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("plan_json")
    ap.add_argument("--stack", required=True, choices=["dns", "evidence", "persistent", "edge", "runtime"])
    ap.add_argument("--allow", action="append", default=[], help="exact address allowed to be deleted")
    ap.add_argument("--destroy", action="store_true")
    args = ap.parse_args(argv)
    with open(args.plan_json, encoding="utf-8") as f:
        plan = json.load(f)
    allow = {a for item in args.allow for a in item.split(",") if a}
    problems, counts, sensitive = check(plan, args.stack, allow, args.destroy)
    summary = ", ".join(f"{k} {v}" for k, v in sorted(counts.items()) if k != "none") or "no changes"
    print(f"plan_guard[{args.stack}]: {summary}")
    for s in sensitive:
        print(f"  REVIEW  {s}")
    for p in problems:
        print(f"  REJECT  {p}")
    print("plan_guard: " + ("REJECTED" if problems else "accepted"))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
