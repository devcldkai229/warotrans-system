# envs/prod/edge: the public entrance https://synctis.in (deployment plan §5): one CloudFront distribution serves the
# web app from the private web bucket and passes /api/*, /hubs/*, /map-assets/* and /health over HTTPS to
# origin.synctis.in (the ALB, a record of the runtime stack) with the secret origin header. The origin is a fixed
# name, so starting or stopping the runtime never re-applies this stack; while the runtime is off the API answers 502
# and the web still loads. Also the DNS of synctis.in and media.synctis.in, created only at cutover (publish_dns).
# Not destroyed with the runtime.

terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
  backend "s3" {
    key          = "warotrans/prod/edge.tfstate"
    region       = "ap-southeast-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = "ap-southeast-1"
  default_tags {
    tags = { Project = "WaroTrans", Environment = "prod", Stack = "edge", ManagedBy = "Terraform" }
  }
}

variable "state_bucket" {
  type = string
}

variable "publish_dns" {
  description = "Cutover switch: point synctis.in and media.synctis.in at the distributions. Only after the readiness checks (§4.2 step 8, §11)."
  type        = bool
  default     = false
}

variable "csp_enforce" {
  description = "false = Content-Security-Policy-Report-Only (first release); true after A18/A21 pass without violations."
  type        = bool
  default     = false
}

data "terraform_remote_state" "persistent" {
  backend = "s3"
  config  = { bucket = var.state_bucket, key = "warotrans/prod/persistent.tfstate", region = "ap-southeast-1" }
}

data "terraform_remote_state" "dns" {
  backend = "s3"
  config  = { bucket = var.state_bucket, key = "warotrans/prod/dns.tfstate", region = "ap-southeast-1" }
}

data "terraform_remote_state" "evidence" {
  backend = "s3"
  config  = { bucket = var.state_bucket, key = "warotrans/prod/evidence.tfstate", region = "ap-southeast-1" }
}

locals {
  p      = data.terraform_remote_state.persistent.outputs
  dns    = data.terraform_remote_state.dns.outputs
  domain = local.dns.domain
  media  = local.dns.playback_domain
  # S4. connect-src: the API and SignalR (same origin + wss), HLS from media, map images from the public maps/ prefix
  # (S3 direct URLs) and the robots' presigned uploads never come from a browser.
  csp = join("; ", [
    "default-src 'self'",
    "connect-src 'self' wss://${local.domain} https://${local.media} https://*.s3.ap-southeast-1.amazonaws.com",
    "img-src 'self' data: blob: https://*.s3.ap-southeast-1.amazonaws.com",
    "media-src 'self' blob: https://${local.media}",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
  ])
}

# CloudFront adds it to every request to the ALB; the ALB forwards only requests that carry it, and the Host trusts
# CloudFront-Viewer-Address / CloudFront-Forwarded-Proto only with it (ReverseProxy__OriginVerifyValue). Fresh for
# PROD (S6); in this state as a sensitive value (restrict state access), copied into Secrets Manager for the tasks.
resource "random_password" "origin_verify" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret_version" "origin_verify" {
  secret_id     = local.p.secret_arns["origin-verify"]
  secret_string = jsonencode({ value = random_password.origin_verify.result })
}

module "cdn" {
  source                          = "../../../modules/web-cdn"
  name                            = "warotrans-prod"
  web_bucket_id                   = local.p.web_bucket.id
  web_bucket_arn                  = local.p.web_bucket.arn
  web_bucket_regional_domain_name = local.p.web_bucket.regional_domain_name
  alb_dns_name                    = local.dns.origin_domain
  origin_protocol_policy          = "https-only"
  origin_verify_value             = random_password.origin_verify.result
  aliases                         = [local.domain]
  acm_certificate_arn             = local.dns.cloudfront_certificate_arn
  security_headers                = true
  content_security_policy         = local.csp
  csp_enforce                     = var.csp_enforce
}

resource "aws_route53_record" "web" {
  for_each = var.publish_dns ? toset(["A", "AAAA"]) : toset([])
  zone_id  = local.dns.zone_id
  name     = local.domain
  type     = each.value
  alias {
    name                   = module.cdn.domain_name
    zone_id                = module.cdn.hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "media" {
  for_each = var.publish_dns ? toset(["A", "AAAA"]) : toset([])
  zone_id  = local.dns.zone_id
  name     = local.media
  type     = each.value
  alias {
    name                   = data.terraform_remote_state.evidence.outputs.playback_distribution.domain_name
    zone_id                = data.terraform_remote_state.evidence.outputs.playback_distribution.zone_id
    evaluate_target_health = false
  }
}

output "web_url" {
  description = "The public URL (robots, app, Recorder CoreBaseUrl, CORS)."
  value       = "https://${local.domain}"
}

output "cloudfront_domain_name" {
  description = "Test the distribution before publish_dns: curl --resolve or Host header against this name."
  value       = module.cdn.domain_name
}

output "distribution_id" {
  value = module.cdn.distribution_id
}

output "dns_published" {
  value = var.publish_dns
}

output "origin_verify_secret_arn" {
  value = local.p.secret_arns["origin-verify"]
}

output "origin_verify_value" {
  value     = random_password.origin_verify.result
  sensitive = true
}
