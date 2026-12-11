# envs/prod/evidence: the Evidence pipeline of production on the EXISTING bucket warotrans-ob-storage (deployment plan
# §3, §4): bucket-wide policy / lifecycle / notification, SQS (segment-ingest, media-process, media-result + DLQs),
# MediaConvert queue + role, EventBridge rule, the playback CloudFront on media.synctis.in, the laptop IAM users of
# envs/dev, alarms, and the CloudTrail trail (its objects live under audit/cloudtrail/ of the same bucket, so the one
# bucket policy stays owned here). Module addresses are the ones of envs/dev: its state is moved here unchanged.
# NEVER `terraform destroy` this stack.

data "aws_caller_identity" "current" {}

data "terraform_remote_state" "dns" {
  backend = "s3"
  config = {
    bucket = var.state_bucket
    key    = "warotrans/prod/dns.tfstate"
    region = "ap-southeast-1"
  }
}

locals {
  account_id = data.aws_caller_identity.current.account_id
  # The CloudFront private key lives in SSM (SecureString) only. Terraform references it by ARN and never reads it.
  signing_key_parameter_arn  = "arn:aws:ssm:${var.region}:${local.account_id}:parameter${var.signing_key_parameter_name}"
  cloudfront_public_key_path = "${path.module}/${var.cloudfront_public_key_file}"
  playback_domain            = "${var.playback_subdomain}.${var.domain}"
  ui_origins                 = ["https://${var.domain}"]
  trail_name                 = "warotrans-prod-management"
  trail_prefix               = "audit/cloudtrail/"
  trail_arn                  = "arn:aws:cloudtrail:${var.region}:${local.account_id}:trail/${local.trail_name}"
}

# PROD never serves playback without a signing key (§1: a hard failure, not a warning). file() below fails the plan
# when the PEM is missing; this makes the reason explicit.
resource "terraform_data" "signing_key_present" {
  input = local.cloudfront_public_key_path
  lifecycle {
    precondition {
      condition     = fileexists(local.cloudfront_public_key_path)
      error_message = "No CloudFront public key at ${local.cloudfront_public_key_path}: run scripts/prod-bootstrap.sh cloudfront-key first (private key -> SSM ${var.signing_key_parameter_name})."
    }
  }
}

module "queues" {
  source      = "../../../modules/evidence-queues"
  environment = var.resource_suffix
  bucket_arn  = module.storage.bucket_arn
  account_id  = local.account_id
}

module "storage" {
  source                      = "../../../modules/evidence-storage"
  bucket_name                 = var.bucket_name
  public_map_assets           = var.public_map_assets
  raw_retention_days          = var.raw_retention_days
  playback_retention_days     = var.playback_retention_days
  mongo_backup_retention_days = var.mongo_backup_retention_days
  segment_ingest_queue_arn    = module.queues.segment_ingest_queue_arn
  cloudfront_distribution_arn = module.cdn.distribution_arn
  cloudtrail = var.enable_cloudtrail ? {
    trail_arn  = local.trail_arn
    prefix     = local.trail_prefix
    account_id = local.account_id
  } : null
}

module "mediaconvert" {
  source          = "../../../modules/evidence-mediaconvert"
  environment     = var.resource_suffix
  account_id      = local.account_id
  bucket_arn      = module.storage.bucket_arn
  raw_prefix      = module.storage.raw_prefix
  playback_prefix = module.storage.playback_prefix
}

module "events" {
  source                 = "../../../modules/evidence-events"
  environment            = var.resource_suffix
  mediaconvert_queue_arn = module.mediaconvert.queue_arn
  result_queue_arn       = module.queues.queue_arns["media-result"]
  result_queue_url       = module.queues.queue_urls["media-result"]
}

module "cdn" {
  source                      = "../../../modules/evidence-cdn"
  environment                 = var.resource_suffix
  bucket_regional_domain_name = module.storage.bucket_regional_domain_name
  public_key_pem              = file(local.cloudfront_public_key_path)
  key_version                 = var.cloudfront_key_version
  ui_origins                  = local.ui_origins
  custom_domain               = local.playback_domain
  acm_certificate_arn         = data.terraform_remote_state.dns.outputs.cloudfront_certificate_arn
  depends_on                  = [terraform_data.signing_key_present]
}

# envs/dev created the CDN with count (only when the key existed); production always has it.
moved {
  from = module.cdn[0]
  to   = module.cdn
}

module "iam" {
  source                    = "../../../modules/evidence-iam"
  environment               = var.resource_suffix
  region                    = var.region
  bucket_arn                = module.storage.bucket_arn
  raw_prefix                = module.storage.raw_prefix
  playback_prefix           = module.storage.playback_prefix
  queue_arns                = values(module.queues.queue_arns)
  mediaconvert_role_arn     = module.mediaconvert.role_arn
  signing_key_parameter_arn = local.signing_key_parameter_arn
}

module "alarms" {
  source      = "../../../modules/evidence-alarms"
  environment = var.resource_suffix
  queue_names = module.queues.queue_names
  dlq_names   = module.queues.dlq_names
  alert_email = var.alert_email
}

# Management events of every region (S9). No data events (cost), no CloudWatch delivery. Standard log files hold API
# calls, never request bodies; nothing here records CloudFront/ALB query strings (S5).
resource "aws_cloudtrail" "management" {
  count                         = var.enable_cloudtrail ? 1 : 0
  name                          = local.trail_name
  s3_bucket_name                = module.storage.bucket_name
  s3_key_prefix                 = trimsuffix(local.trail_prefix, "/")
  is_multi_region_trail         = true
  include_global_service_events = true
  enable_log_file_validation    = true
  depends_on                    = [module.storage]
}
