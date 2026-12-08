# The one public entrance (no own domain): https://<id>.cloudfront.net serves the web app from the private S3 bucket
# and passes /api/*, /hubs/* (WebSocket), /map-assets/* and /health to the ALB with the secret origin header. Same
# origin for the browser: the HttpOnly refresh cookie stays first-party, no CORS between web and API.
# The distribution survives the lab being off (stable address for robots and the app); its ALB origin is updated by
# every lab start.

variable "name" {
  type = string
}

variable "web_bucket_id" {
  type = string
}

variable "web_bucket_arn" {
  type = string
}

variable "web_bucket_regional_domain_name" {
  type = string
}

variable "alb_dns_name" {
  description = "Current ALB; a placeholder while the lab is off (API calls then fail with 502, the web still loads)."
  type        = string
}

variable "origin_verify_header" {
  type    = string
  default = "X-Origin-Verify"
}

variable "origin_verify_value" {
  type      = string
  sensitive = true
}

variable "aliases" {
  description = "Custom domain names (prod: [\"synctis.in\"]); empty = the *.cloudfront.net address only."
  type        = list(string)
  default     = []
}

variable "acm_certificate_arn" {
  description = "us-east-1 ACM certificate covering every alias (required when aliases is not empty)."
  type        = string
  default     = null
}

variable "origin_protocol_policy" {
  description = "CloudFront -> ALB. https-only needs an ALB certificate for the Host header CloudFront forwards (synctis.in)."
  type        = string
  default     = "http-only"
  validation {
    condition     = contains(["http-only", "https-only"], var.origin_protocol_policy)
    error_message = "origin_protocol_policy must be http-only or https-only."
  }
}

variable "security_headers" {
  description = "Attach a response headers policy (HSTS, nosniff, frame DENY, referrer policy, CSP) to every behaviour."
  type        = bool
  default     = false
}

variable "content_security_policy" {
  description = "CSP value; sent as Content-Security-Policy-Report-Only unless csp_enforce is true."
  type        = string
  default     = "default-src 'self'; frame-ancestors 'none'"
}

variable "csp_enforce" {
  description = "false: Report-Only (observe first, design §6.2 S4); true: enforced."
  type        = bool
  default     = false
}

locals {
  # AWS managed policies
  caching_optimized                 = "658327ea-f89d-4fab-a63d-7e88639e58f6"
  caching_disabled                  = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
  all_viewer_and_cloudfront_headers = "33f36d7e-f396-46d9-90e0-52428a34d9dc" # incl. CloudFront-Forwarded-Proto
  api_paths                         = ["/api/*", "/hubs/*", "/map-assets/*", "/health"]
}

resource "aws_cloudfront_origin_access_control" "web" {
  name                              = "${var.name}-web"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# Deep links (/tech/fleet/RBT-001) are client-side routes: anything without a file extension is the SPA's index.html.
# Only the default (S3) behaviour runs it, so API 403/404 responses stay what the API said.
resource "aws_cloudfront_function" "spa" {
  name    = "${var.name}-spa-rewrite"
  runtime = "cloudfront-js-2.0"
  publish = true
  code    = <<-JS
    function handler(event) {
      var request = event.request;
      var last = request.uri.split('/').pop();
      if (last.indexOf('.') === -1) {
        request.uri = '/index.html';
      }
      return request;
    }
  JS
}

# Security response headers (design §6.2 S4). The CSP starts as Report-Only: it is enforced only after the replay and
# live camera checks ran without violations.
resource "aws_cloudfront_response_headers_policy" "security" {
  count   = var.security_headers ? 1 : 0
  name    = "${var.name}-security-headers"
  comment = "HSTS, nosniff, frame DENY, referrer policy, CSP (${var.csp_enforce ? "enforced" : "report-only"})"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = true
      preload                    = false
      override                   = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
    dynamic "content_security_policy" {
      for_each = var.csp_enforce ? [1] : []
      content {
        content_security_policy = var.content_security_policy
        override                = true
      }
    }
  }

  dynamic "custom_headers_config" {
    for_each = var.csp_enforce ? [] : [1]
    content {
      items {
        header   = "Content-Security-Policy-Report-Only"
        value    = var.content_security_policy
        override = true
      }
    }
  }
}

locals {
  response_headers_policy_id = var.security_headers ? aws_cloudfront_response_headers_policy.security[0].id : null
}

resource "aws_cloudfront_distribution" "this" {
  enabled             = true
  comment             = var.name
  default_root_object = "index.html"
  price_class         = "PriceClass_200" # includes Singapore / Vietnam edges
  http_version        = "http2and3"
  is_ipv6_enabled     = true
  aliases             = var.aliases

  origin {
    origin_id                = "web"
    domain_name              = var.web_bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.web.id
  }

  origin {
    origin_id   = "alb"
    domain_name = var.alb_dns_name
    custom_origin_config {
      http_port                = 80
      https_port               = 443
      origin_protocol_policy   = var.origin_protocol_policy # demo: http-only (no own domain); prod: https-only
      origin_ssl_protocols     = ["TLSv1.2"]
      origin_read_timeout      = 60
      origin_keepalive_timeout = 60
    }
    custom_header {
      name  = var.origin_verify_header
      value = var.origin_verify_value
    }
  }

  default_cache_behavior {
    target_origin_id           = "web"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = local.caching_optimized
    compress                   = true
    response_headers_policy_id = local.response_headers_policy_id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.spa.arn
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = local.api_paths
    content {
      path_pattern               = ordered_cache_behavior.value
      target_origin_id           = "alb"
      viewer_protocol_policy     = "redirect-to-https"
      allowed_methods            = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods             = ["GET", "HEAD"]
      cache_policy_id            = local.caching_disabled
      origin_request_policy_id   = local.all_viewer_and_cloudfront_headers
      response_headers_policy_id = local.response_headers_policy_id
      compress                   = true
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = length(var.aliases) == 0
    acm_certificate_arn            = length(var.aliases) == 0 ? null : var.acm_certificate_arn
    ssl_support_method             = length(var.aliases) == 0 ? null : "sni-only"
    minimum_protocol_version       = length(var.aliases) == 0 ? "TLSv1" : "TLSv1.2_2021"
  }

  lifecycle {
    precondition {
      condition     = length(var.aliases) == 0 || var.acm_certificate_arn != null
      error_message = "aliases need an us-east-1 ACM certificate (acm_certificate_arn)."
    }
  }
}

resource "aws_s3_bucket_policy" "web" {
  bucket = var.web_bucket_id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "CloudFrontRead"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${var.web_bucket_arn}/*"
        Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.this.arn } }
      },
      {
        Sid       = "TlsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [var.web_bucket_arn, "${var.web_bucket_arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
    ]
  })
}

output "domain_name" {
  value = aws_cloudfront_distribution.this.domain_name
}

output "distribution_id" {
  value = aws_cloudfront_distribution.this.id
}

output "distribution_arn" {
  value = aws_cloudfront_distribution.this.arn
}

output "hosted_zone_id" {
  description = "For Route 53 alias records (always Z2FDTNDATAQYW2 for CloudFront)."
  value       = aws_cloudfront_distribution.this.hosted_zone_id
}
