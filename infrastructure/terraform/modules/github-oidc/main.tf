# GitHub Actions -> AWS without stored keys (design §8). Roles, each limited to this repository:
#   publish: push images to the ECR repositories (publish_subjects: demo any ref, prod release branch / v* tags only)
#   deploy:  register task definitions, update ECS services, run the migration task, release the web
#            (GitHub environment `deploy_environment`, which has required reviewers)
#   lab:     Terraform apply/destroy of the runtime and edge stacks (PowerUserAccess). demo only: prod sets
#            enable_lab_role = false, its Terraform runs from the operator's machine (deployment plan §6.2 S8).
# iam:PassRole is limited to the listed role ARNs and to the services that may receive them.

variable "name" {
  type = string
}

variable "repository" {
  description = "owner/name"
  type        = string
}

variable "create_provider" {
  description = "false when the account already has the token.actions.githubusercontent.com provider."
  type        = bool
  default     = false
}

variable "ecr_repository_arns" {
  type = list(string)
}

variable "pass_role_arns" {
  description = "Task and execution roles the deploy role hands to ECS."
  type        = list(string)
}

variable "web_bucket_arn" {
  type = string
}

variable "state_bucket_arn" {
  type = string
}

variable "deploy_environment" {
  description = "GitHub environment the deploy (and lab) role trusts."
  type        = string
  default     = "demo"
}

variable "publish_subjects" {
  description = "OIDC sub patterns after \"repo:<repository>:\" that may push images (prod: release branch and v* tags)."
  type        = list(string)
  default     = ["*"]
}

variable "enable_lab_role" {
  description = "The PowerUser role for CI Terraform (demo). Never in prod."
  type        = bool
  default     = true
}

variable "release_parameter_name" {
  description = "SSM parameter the deploy role writes the release into (default /<name>/release)."
  type        = string
  default     = null
}

variable "state_object_prefixes" {
  description = "State keys the deploy role may read (prefixes in the state bucket); empty = the whole bucket (demo)."
  type        = list(string)
  default     = []
}

data "aws_caller_identity" "current" {}

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.create_provider ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

locals {
  provider_arn = var.create_provider ? aws_iam_openid_connect_provider.github[0].arn : "arn:aws:iam::${data.aws_caller_identity.current.account_id}:oidc-provider/token.actions.githubusercontent.com"

  subjects = merge(
    {
      publish = [for s in var.publish_subjects : "repo:${var.repository}:${s}"]
      deploy  = ["repo:${var.repository}:environment:${var.deploy_environment}"]
    },
    var.enable_lab_role ? { lab = ["repo:${var.repository}:environment:${var.deploy_environment}"] } : {},
  )
  release_parameter = coalesce(var.release_parameter_name, "/${var.name}/release")
  state_objects     = length(var.state_object_prefixes) == 0 ? ["${var.state_bucket_arn}/*"] : [for p in var.state_object_prefixes : "${var.state_bucket_arn}/${p}*"]

  trust = { for k, sub in local.subjects : k => jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = local.provider_arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = { "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" }
        StringLike   = { "token.actions.githubusercontent.com:sub" = sub }
      }
    }]
  }) }
}

resource "aws_iam_role" "this" {
  for_each             = local.trust
  name                 = "${var.name}-github-${each.key}"
  assume_role_policy   = each.value
  max_session_duration = 3600
}

resource "aws_iam_role_policy" "publish" {
  name = "ecr-push"
  role = aws_iam_role.this["publish"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:BatchGetImage", "ecr:DescribeImages",
          "ecr:DescribeImageScanFindings",
        ]
        Resource = var.ecr_repository_arns
      },
    ]
  })
}

resource "aws_iam_role_policy" "deploy" {
  name = "ecs-deploy"
  role = aws_iam_role.this["deploy"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "ecs:RegisterTaskDefinition", "ecs:DescribeTaskDefinition", "ecs:DescribeServices", "ecs:UpdateService",
          "ecs:RunTask", "ecs:DescribeTasks", "ecs:ListTasks", "ecs:DescribeClusters",
          "ecr:DescribeImages", "logs:GetLogEvents", "logs:FilterLogEvents",
          "elasticloadbalancing:DescribeTargetHealth", "elasticloadbalancing:DescribeTargetGroups",
          "cloudfront:CreateInvalidation", "cloudfront:GetInvalidation", "cloudfront:ListDistributions",
        ]
        Resource = "*"
      },
      {
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = var.pass_role_arns
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = "arn:aws:ssm:*:${data.aws_caller_identity.current.account_id}:parameter${local.release_parameter}"
      },
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = var.web_bucket_arn },
      { Effect = "Allow", Action = ["s3:PutObject", "s3:DeleteObject", "s3:GetObject"], Resource = "${var.web_bucket_arn}/*" },
      { Effect = "Allow", Action = ["s3:GetObject"], Resource = local.state_objects },
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = var.state_bucket_arn },
    ]
  })
}

# Terraform of the runtime/edge stacks creates VPC networking, load balancers, ECS, EC2 Auto Scaling and CloudFront;
# PowerUser covers those, the IAM statements cover what it needs without making IAM principals.
resource "aws_iam_role_policy_attachment" "lab_power_user" {
  count      = var.enable_lab_role ? 1 : 0
  role       = aws_iam_role.this["lab"].name
  policy_arn = "arn:aws:iam::aws:policy/PowerUserAccess"
}

resource "aws_iam_role_policy" "lab_iam" {
  count = var.enable_lab_role ? 1 : 0
  name  = "iam-for-runtime"
  role  = aws_iam_role.this["lab"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["iam:PassRole", "iam:GetRole", "iam:GetInstanceProfile"], Resource = "*" },
      { Effect = "Allow", Action = "iam:CreateServiceLinkedRole", Resource = "*" },
    ]
  })
}

output "role_arns" {
  value = { for k, r in aws_iam_role.this : k => r.arn }
}

# The lab role's resources became optional (count); existing states keep their objects.
moved {
  from = aws_iam_role_policy_attachment.lab_power_user
  to   = aws_iam_role_policy_attachment.lab_power_user[0]
}

moved {
  from = aws_iam_role_policy.lab_iam
  to   = aws_iam_role_policy.lab_iam[0]
}
