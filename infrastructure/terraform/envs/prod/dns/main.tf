# envs/prod/dns: certificates of synctis.in (deployment plan §5). Depends on nothing else in prod, so it is applied
# first. The public hosted zone already exists (Route 53 Domains registration, NS records match the registrar) and is
# only READ here: other records in it (MX, TXT ...) are never touched.
#   - us-east-1 certificate for CloudFront: synctis.in + media.synctis.in
#   - ap-southeast-1 certificate for the ALB: origin.synctis.in + synctis.in. Both names are needed: CloudFront forwards
#     the viewer Host (synctis.in, origin request policy AllViewerAndCloudFrontHeaders) and checks the origin
#     certificate against it; a certificate for origin.synctis.in alone gives 502 on every API call.
# Validation records stay in DNS (renewal). Certificates are free; deleting them breaks the distributions.

terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
  backend "s3" {
    key          = "warotrans/prod/dns.tfstate"
    region       = "ap-southeast-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = "ap-southeast-1"
  default_tags {
    tags = { Project = "WaroTrans", Environment = "prod", Stack = "dns", ManagedBy = "Terraform" }
  }
}

provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
  default_tags {
    tags = { Project = "WaroTrans", Environment = "prod", Stack = "dns", ManagedBy = "Terraform" }
  }
}

variable "domain" {
  type    = string
  default = "synctis.in"
}

variable "playback_subdomain" {
  type    = string
  default = "media"
}

variable "origin_subdomain" {
  type    = string
  default = "origin"
}

data "aws_route53_zone" "public" {
  name         = var.domain
  private_zone = false
}

locals {
  media  = "${var.playback_subdomain}.${var.domain}"
  origin = "${var.origin_subdomain}.${var.domain}"
}

resource "aws_acm_certificate" "cloudfront" {
  provider                  = aws.us_east_1
  domain_name               = var.domain
  subject_alternative_names = [local.media]
  validation_method         = "DNS"
  key_algorithm             = "RSA_2048"
  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate" "alb" {
  domain_name               = local.origin
  subject_alternative_names = [var.domain]
  validation_method         = "DNS"
  key_algorithm             = "RSA_2048"
  lifecycle {
    create_before_destroy = true
  }
}

locals {
  # Keyed by domain name (known at plan time; the record name is not). ACM gives the same validation record for the
  # same name in one account, so synctis.in, named by both certificates, has one record that validates both.
  validation_records = merge(
    { for o in aws_acm_certificate.alb.domain_validation_options : o.domain_name => { name = o.resource_record_name, type = o.resource_record_type, value = o.resource_record_value } },
    { for o in aws_acm_certificate.cloudfront.domain_validation_options : o.domain_name => { name = o.resource_record_name, type = o.resource_record_type, value = o.resource_record_value } },
  )
}

resource "aws_route53_record" "validation" {
  for_each        = local.validation_records
  zone_id         = data.aws_route53_zone.public.zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 300
  records         = [each.value.value]
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "cloudfront" {
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.cloudfront.arn
  validation_record_fqdns = [for o in aws_acm_certificate.cloudfront.domain_validation_options : aws_route53_record.validation[o.domain_name].fqdn]
}

resource "aws_acm_certificate_validation" "alb" {
  certificate_arn         = aws_acm_certificate.alb.arn
  validation_record_fqdns = [for o in aws_acm_certificate.alb.domain_validation_options : aws_route53_record.validation[o.domain_name].fqdn]
}

output "zone_id" {
  value = data.aws_route53_zone.public.zone_id
}

output "domain" {
  value = var.domain
}

output "playback_domain" {
  value = local.media
}

output "origin_domain" {
  value = local.origin
}

output "cloudfront_certificate_arn" {
  description = "ISSUED (the validation resource waits for it)."
  value       = aws_acm_certificate_validation.cloudfront.certificate_arn
}

output "alb_certificate_arn" {
  value = aws_acm_certificate_validation.alb.certificate_arn
}
