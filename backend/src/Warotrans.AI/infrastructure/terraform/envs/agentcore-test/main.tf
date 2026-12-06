# Ephemeral AgentCore Runtime test for WaroTrans.AI. Local state; destroy after the smoke test.
# No OpenSearch, no Bedrock models, no VPC/NAT: the runtime is PUBLIC and calls OpenAI over the internet.
terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.20" }
  }
}

provider "aws" {
  region = var.region
  default_tags { tags = local.tags }
}

variable "region" {
  type    = string
  default = "ap-southeast-1"
}

variable "image_tag" {
  type    = string
  default = "v1"
}

variable "budget_email" {
  type        = string
  default     = ""
  description = "Optional; empty = budget without e-mail notification."
}

locals {
  name = "warotrans-ai-test"
  tags = { Project = "warotrans-ai-test", Ephemeral = "true", ManagedBy = "terraform" }
}

data "aws_caller_identity" "me" {}

resource "aws_ecr_repository" "agent" {
  name                 = local.name
  force_delete         = true
  image_tag_mutability = "MUTABLE"
}

resource "aws_secretsmanager_secret" "openai" {
  name                    = "${local.name}/openai-api-key"
  recovery_window_in_days = 0 # value is loaded out of band; deleted immediately on destroy
}

resource "aws_cloudwatch_log_group" "runtime" {
  name              = "/aws/bedrock-agentcore/runtimes/${local.name}"
  retention_in_days = 1
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock-agentcore.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.me.account_id]
    }
  }
}

resource "aws_iam_role" "runtime" {
  name               = "${local.name}-runtime"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

data "aws_iam_policy_document" "runtime" {
  statement {
    sid       = "PullImage"
    actions   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = [aws_ecr_repository.agent.arn]
  }
  statement {
    sid       = "EcrToken"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams", "logs:DescribeLogGroups"]
    resources = ["arn:aws:logs:${var.region}:${data.aws_caller_identity.me.account_id}:log-group:/aws/bedrock-agentcore/runtimes/*"]
  }
  statement {
    sid       = "ReadOpenAIKey"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.openai.arn]
  }
  statement {
    sid       = "Telemetry"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords", "cloudwatch:PutMetricData"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "runtime" {
  role   = aws_iam_role.runtime.id
  policy = data.aws_iam_policy_document.runtime.json
}

resource "aws_bedrockagentcore_agent_runtime" "agent" {
  count              = var.deploy_runtime ? 1 : 0
  agent_runtime_name = replace(local.name, "-", "_")
  role_arn           = aws_iam_role.runtime.arn

  agent_runtime_artifact {
    container_configuration {
      container_uri = "${aws_ecr_repository.agent.repository_url}:${var.image_tag}"
    }
  }
  network_configuration {
    network_mode = "PUBLIC"
  }
  environment_variables = {
    OPENAI_SECRET_ARN  = aws_secretsmanager_secret.openai.arn
    AI_MODEL_FAST      = "gpt-4.1-mini"
    AI_MAX_USD_PER_RUN = "0.10"
  }
  depends_on = [aws_iam_role_policy.runtime]
}

variable "deploy_runtime" {
  type    = bool
  default = false
  description = "Stage 1 (false): ECR + secret + role. Push the image, then stage 2 (true): the runtime."
}

resource "aws_budgets_budget" "cap" {
  name         = local.name
  budget_type  = "COST"
  limit_amount = "2"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"
  cost_filter {
    name   = "TagKeyValue"
    values = ["user:Project$warotrans-ai-test"]
  }
  dynamic "notification" {
    for_each = var.budget_email == "" ? [] : [1]
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = 80
      threshold_type             = "PERCENTAGE"
      notification_type          = "ACTUAL"
      subscriber_email_addresses = [var.budget_email]
    }
  }
}

output "ecr_url" { value = aws_ecr_repository.agent.repository_url }
output "secret_arn" { value = aws_secretsmanager_secret.openai.arn }
output "runtime_arn" { value = try(aws_bedrockagentcore_agent_runtime.agent[0].agent_runtime_arn, null) }
