# envs/prod/persistent: everything that keeps data or identity in production (deployment plan §6): VPC, S3 gateway
# endpoint, security groups, ECR, RDS, MongoDB EC2 + EBS, IoT things and policies, secret containers (values written by
# scripts/prod-bootstrap.sh, never by Terraform), IAM, logs, the web bucket, GitHub OIDC roles, the budget, IAM Access
# Analyzer. NEVER `terraform destroy` this stack.
#
# Adopted from envs/demo/persistent (scripts/prod-migrate-state.sh moves its state here unchanged): the module
# addresses and the physical names ("warotrans-demo", the web bucket warotrans-demo-web-<account>) stay, so nothing is
# recreated. "demo" in a physical name is history, not the environment (§3).

terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
  backend "s3" {
    key          = "warotrans/prod/persistent.tfstate"
    region       = "ap-southeast-1"
    encrypt      = true
    use_lockfile = true
    # bucket: -backend-config="bucket=warotrans-tfstate-<account id>" (scripts/prod-lib.sh)
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = "WaroTrans", Environment = "prod", Stack = "persistent", ManagedBy = "Terraform" }
  }
}

variable "region" {
  type    = string
  default = "ap-southeast-1"
}

variable "name" {
  description = "Physical name prefix of the adopted resources (RDS identifier, secrets, roles, log groups, cluster). Changing it recreates them."
  type        = string
  default     = "warotrans-demo"
}

variable "web_bucket_name" {
  description = "The existing web bucket (default: <name>-web-<account>, i.e. warotrans-demo-web-<account>)."
  type        = string
  default     = null
}

variable "release_parameter_name" {
  description = "Release manifest of prod: image digests, git SHA, schema version, map fingerprint, deployment generation."
  type        = string
  default     = "/warotrans-prod/release"
}

variable "github_repository" {
  type    = string
  default = "devcldkai229/warotrans-system"
}

variable "evidence_bucket" {
  description = "The existing bucket (owned by envs/prod/evidence): maps/, semantic/, raw/, playback/, backups/."
  type        = string
  default     = "warotrans-ob-storage"
}

variable "evidence_resource_suffix" {
  description = "Suffix of the adopted Evidence queues / MediaConvert role (envs/prod/evidence resource_suffix)."
  type        = string
  default     = "dev"
}

variable "signing_key_parameter_name" {
  description = "SSM SecureString with the PROD CloudFront signing key (envs/prod/evidence)."
  type        = string
  default     = "/warotrans/evidence/prod/cloudfront-private-key"
}

variable "robot_things" {
  type    = list(string)
  default = ["RBT-001", "RBT-002", "SIM-001"]
}

variable "budget_monthly_usd" {
  description = "Temporary ceiling agreed 2026-12-08 (an alert, not a hard cap: AWS budgets never stop spending)."
  type        = number
  default     = 100
}

variable "enable_budget" {
  description = "AWS Budget on tag Project=WaroTrans. Off (owner decision 2026-12-08: costs monitored by hand with scripts/prod-status.sh --cost); turning it on needs the cost allocation tag Project activated."
  type        = bool
  default     = false
}

variable "alert_email" {
  description = "Budget alerts (terraform.tfvars, git-ignored); null = the budget exists without notification."
  type        = string
  default     = null
}

data "aws_caller_identity" "current" {}

locals {
  account_id        = data.aws_caller_identity.current.account_id
  evidence_bucket   = "arn:aws:s3:::${var.evidence_bucket}"
  state_bucket_name = "warotrans-tfstate-${local.account_id}"
  web_bucket_name   = coalesce(var.web_bucket_name, "${var.name}-web-${local.account_id}")
  # origin-verify: the CloudFront -> ALB secret header; its value is generated and written by envs/prod/edge (it has to
  # be in that state anyway for the distribution), the container is here so the ECS execution role may read it.
  secret_names = ["connection-strings", "app", "iot-host", "mongo", "ai", "origin-verify"]
}

module "network" {
  source = "../../../modules/network"
  name   = var.name
  region = var.region
}

module "sg" {
  source = "../../../modules/security-groups"
  name   = var.name
  vpc_id = module.network.vpc_id
  # CloudFront -> ALB over HTTPS only (§5.2): the one prefix-list rule moves from 80 to 443 in place.
  alb_ingress_port = 443
}

module "ecr" {
  source       = "../../../modules/ecr"
  repositories = ["warotrans-system", "warotrans-evidence-recorder", "warotrans-evidence-worker", "warotrans-ai"]
}

# Containers for the secret values; scripts/demo-secrets.sh, db-bootstrap.sh, mongo-bootstrap.sh and
# iot-issue-cert.sh put the values (JSON) so they never pass through the Terraform state.
#   connection-strings: system_postgres, system_postgres_migrator, evidence_postgres, mongo, ai_postgres (SQLAlchemy URL)
#   app:                jwt_key, evidence_service_token
#   iot-host:           cert_pem, private_key_pem
#   mongo:              admin_password, app_password
#   ai:                 openai_api_key, svc_password (scripts/ai-secrets.sh)
#   app (prod adds):    deploy_operator_token (X-Deploy-Token of /api/system/deployment, scripts/prod-bootstrap.sh)
#   app (prod adds):    jira_base_url, jira_email, jira_api_token, jira_project_key (scripts/jira-secrets.sh)
#   origin-verify:      value (envs/prod/edge)
resource "aws_secretsmanager_secret" "this" {
  for_each                = toset(local.secret_names)
  name                    = "${var.name}/${each.value}"
  recovery_window_in_days = 7
}

module "rds" {
  source            = "../../../modules/rds-postgres"
  name              = var.name
  subnet_ids        = module.network.data_subnet_ids
  security_group_id = module.sg.rds_sg_id
}

module "mongo" {
  source            = "../../../modules/mongodb-ec2"
  name              = "${var.name}-mongo"
  subnet_id         = module.network.data_subnet_ids[0]
  availability_zone = "${var.region}a"
  security_group_id = module.sg.mongo_sg_id
  backup_bucket     = var.evidence_bucket
  secret_arn        = aws_secretsmanager_secret.this["mongo"].arn
  admin_secret_arns = [module.rds.master_secret_arn, aws_secretsmanager_secret.this["connection-strings"].arn]
}

module "iot" {
  source       = "../../../modules/aws-iot"
  name         = var.name
  robot_things = var.robot_things
}

# The Evidence tasks get the same least-privilege policies as the laptop's IAM users of envs/dev.
module "evidence_policies" {
  source                    = "../../../modules/evidence-policies"
  region                    = var.region
  bucket_arn                = local.evidence_bucket
  raw_prefix                = "raw/"
  playback_prefix           = "playback/"
  queue_arns                = [for q in ["segment-ingest", "media-process", "media-result"] : "arn:aws:sqs:${var.region}:${local.account_id}:warotrans-evidence-${q}-${var.evidence_resource_suffix}"]
  mediaconvert_role_arn     = "arn:aws:iam::${local.account_id}:role/warotrans-evidence-mediaconvert-${var.evidence_resource_suffix}"
  signing_key_parameter_arn = "arn:aws:ssm:${var.region}:${local.account_id}:parameter${var.signing_key_parameter_name}"
}

module "iam" {
  source               = "../../../modules/app-iam"
  name                 = var.name
  secret_arns          = [for s in aws_secretsmanager_secret.this : s.arn]
  map_bucket_arn       = local.evidence_bucket
  recorder_policy_json = module.evidence_policies.recorder_policy_json
  worker_policy_json   = module.evidence_policies.worker_policy_json
}

resource "aws_s3_bucket" "web" {
  bucket = local.web_bucket_name
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "web" {
  bucket                  = aws_s3_bucket.web.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "web" {
  bucket = aws_s3_bucket.web.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "web" {
  bucket = aws_s3_bucket.web.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

module "github" {
  source              = "../../../modules/github-oidc"
  name                = var.name
  repository          = var.github_repository
  create_provider     = false # the account already has token.actions.githubusercontent.com
  ecr_repository_arns = module.ecr.repository_arns
  pass_role_arns      = concat([module.iam.execution_role_arn], values(module.iam.task_role_arns))
  web_bucket_arn      = aws_s3_bucket.web.arn
  state_bucket_arn    = "arn:aws:s3:::${local.state_bucket_name}"
  # S8: deploy only from the GitHub environment "prod" (required reviewers), images only from release / v* tags, no
  # PowerUser role: the persistent, dns, evidence and edge stacks are applied by the operator, not by CI.
  deploy_environment     = "prod"
  publish_subjects       = ["ref:refs/heads/release", "ref:refs/tags/v*"]
  enable_lab_role        = false
  release_parameter_name = var.release_parameter_name
  state_object_prefixes  = ["warotrans/prod/"]
}

# The release manifest the runtime stack and scripts/prod-deploy.sh start from:
#   {"git_sha": ..., "images": {"system": "<repo>@sha256:..", "evidence-recorder": .., "evidence-worker": .., "ai": ..},
#    "schema": "<last System migration>", "map_fingerprint": "<semanticMapFingerprint>", "generation": "g1"}
# Terraform only creates it; its value belongs to the release process (prod-deploy.sh / deploy-prod.yml).
resource "aws_ssm_parameter" "release" {
  name  = var.release_parameter_name
  type  = "String"
  value = jsonencode({ images = {} })
  lifecycle {
    ignore_changes = [value]
  }
}

# The demo's /warotrans-demo/{release,evidence-settings} are left in AWS, no longer managed (prod reads the Evidence
# settings from envs/prod/evidence outputs directly, never the demo parameter, §6.1).
removed {
  from = aws_ssm_parameter.runtime
  lifecycle {
    destroy = false
  }
}

# Logs outlive the runtime stack (investigate a lab session after it was switched off).
resource "aws_cloudwatch_log_group" "this" {
  for_each          = toset(["system", "evidence-recorder", "evidence-worker", "migrate", "ai-api", "ai-worker"])
  name              = "/${var.name}/${each.value}"
  retention_in_days = 14
}

resource "aws_budgets_budget" "monthly" {
  count        = var.enable_budget ? 1 : 0
  name         = "warotrans-prod-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.budget_monthly_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"
  # Needs the cost allocation tag "Project" activated (Billing console); scripts/prod-preflight.sh checks it.
  cost_filter {
    name   = "TagKeyValue"
    values = ["user:Project$WaroTrans"]
  }
  dynamic "notification" {
    for_each = var.alert_email == null ? [] : [["FORECASTED", 80], ["ACTUAL", 80], ["ACTUAL", 100]]
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value[1]
      threshold_type             = "PERCENTAGE"
      notification_type          = notification.value[0]
      subscriber_email_addresses = [var.alert_email]
    }
  }
}

# Free: reports resources shared outside the account (S9).
resource "aws_accessanalyzer_analyzer" "account" {
  analyzer_name = "warotrans-prod-account"
  type          = "ACCOUNT"
}
