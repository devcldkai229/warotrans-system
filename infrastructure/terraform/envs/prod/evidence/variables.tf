variable "state_bucket" {
  description = "warotrans-tfstate-<account id>: read the dns stack's outputs."
  type        = string
}

variable "region" {
  description = "Same region as the bucket and MediaConvert (S3 -> SQS notifications need one region)."
  type        = string
  default     = "ap-southeast-1"
}

variable "resource_suffix" {
  description = <<-EOT
    Suffix of the physical names (queues warotrans-evidence-*-<suffix>, MediaConvert role, CloudFront key group).
    "dev" because these resources were created by envs/dev and are adopted in place (deployment plan §3): renaming
    them would replace the queues and the bucket notification. Logical ownership is prod regardless of the name.
  EOT
  type        = string
  default     = "dev"
}

variable "bucket_name" {
  description = "The existing evidence/maps bucket (never recreated; prevent_destroy)."
  type        = string
  default     = "warotrans-ob-storage"
}

variable "public_map_assets" {
  description = "maps/ stays public while the app returns direct S3 URLs (S11 known gap, P1)."
  type        = bool
  default     = true
}

variable "raw_retention_days" {
  description = "Kept at 90 for the cutover (§3.1); lowered to 7 only after verification and a review of what would expire."
  type        = number
  default     = 90
}

variable "playback_retention_days" {
  type    = number
  default = 30
}

variable "mongo_backup_retention_days" {
  description = "backups/mongo/ only (S11). Null = no rule."
  type        = number
  default     = 30
}

variable "cloudfront_public_key_file" {
  description = "PEM written by scripts/prod-bootstrap.sh cloudfront-key (the private key goes to SSM only)."
  type        = string
  default     = "cloudfront_public_key.pem"
}

variable "cloudfront_key_version" {
  description = "A fresh PROD signing key (S6): prod-v1. The dev state had v1; changing it creates the new key first."
  type        = string
  default     = "prod-v1"
}

variable "signing_key_parameter_name" {
  description = "SSM SecureString with the CloudFront private key."
  type        = string
  default     = "/warotrans/evidence/prod/cloudfront-private-key"
}

variable "domain" {
  type    = string
  default = "synctis.in"
}

variable "playback_subdomain" {
  type    = string
  default = "media"
}

variable "enable_cloudtrail" {
  description = "Multi-region management-event trail into <bucket>/audit/cloudtrail/ (S9; first trail has no CloudTrail charge)."
  type        = bool
  default     = true
}

variable "alert_email" {
  description = "Queue/DLQ alarms (never committed: terraform.tfvars is git-ignored)."
  type        = string
  default     = null
}
