"""python -m pytest infrastructure/terraform/scripts/test_plan_guard.py"""

import json

import plan_guard


def change(address, rtype, *actions):
    return {"address": address, "type": rtype, "mode": "managed", "change": {"actions": list(actions)}}


def plan(*changes):
    return {"resource_changes": list(changes)}


def test_creates_and_updates_pass():
    p = plan(change("module.alb.aws_lb.this", "aws_lb", "create"),
             change("module.storage.aws_s3_bucket_policy.this", "aws_s3_bucket_policy", "update"))
    problems, counts, sensitive = plan_guard.check(p, "evidence", set(), False)
    assert problems == []
    assert counts == {"create": 1, "update": 1}
    assert sensitive == ["update of module.storage.aws_s3_bucket_policy.this"]


def test_replacing_the_database_is_rejected_in_either_order():
    for actions in (("delete", "create"), ("create", "delete")):
        p = plan(change("module.rds.aws_db_instance.this", "aws_db_instance", *actions))
        problems, _, _ = plan_guard.check(p, "persistent", set(), False)
        assert problems == ["replace of protected module.rds.aws_db_instance.this"]


def test_deleting_a_bucket_or_secret_is_rejected():
    p = plan(change("aws_s3_bucket.web", "aws_s3_bucket", "delete"),
             change('aws_secretsmanager_secret.this["app"]', "aws_secretsmanager_secret", "delete"))
    problems, _, _ = plan_guard.check(p, "persistent", set(), False)
    assert len(problems) == 2


def test_an_allowed_address_may_be_deleted():
    p = plan(change('module.github.aws_iam_role.this["lab"]', "aws_iam_role", "delete"),
             change("aws_ssm_parameter.old", "aws_ssm_parameter", "delete"))
    problems, _, _ = plan_guard.check(p, "persistent", {"aws_ssm_parameter.old"}, False)
    assert problems == []  # the IAM role is not a data resource; the parameter was allowed explicitly


def test_destroy_only_in_runtime_and_never_of_protected_types():
    runtime = plan(change("module.alb.aws_lb.this", "aws_lb", "delete"),
                   change("module.nat.aws_nat_gateway.this", "aws_nat_gateway", "delete"))
    assert plan_guard.check(runtime, "runtime", set(), True)[0] == []
    edge = plan(change("module.cdn.aws_cloudfront_function.spa", "aws_cloudfront_function", "delete"))
    problems, _, _ = plan_guard.check(edge, "edge", set(), True)
    assert any("only allowed for the runtime stack" in p for p in problems)
    bad = plan(change("aws_cloudwatch_log_group.x", "aws_cloudwatch_log_group", "delete"))
    assert plan_guard.check(bad, "runtime", set(), True)[0] == ["delete of protected aws_cloudwatch_log_group.x"]


def test_forget_and_key_rotation_are_not_deletions():
    p = plan(change('aws_ssm_parameter.runtime["release"]', "aws_ssm_parameter", "forget"),
             change("module.cdn.aws_cloudfront_public_key.this", "aws_cloudfront_public_key", "create", "delete"))
    problems, counts, sensitive = plan_guard.check(p, "evidence", set(), False)
    assert problems == []
    assert counts["forget"] == 1
    assert any("rotation" in s for s in sensitive)


def test_cli_exit_codes(tmp_path):
    ok = tmp_path / "ok.json"
    ok.write_text(json.dumps(plan(change("a.b", "aws_lb", "create"))))
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps(plan(change("module.mongo.aws_ebs_volume.data", "aws_ebs_volume", "delete"))))
    assert plan_guard.main(["--stack", "persistent", str(ok)]) == 0
    assert plan_guard.main(["--stack", "persistent", str(bad)]) == 1
