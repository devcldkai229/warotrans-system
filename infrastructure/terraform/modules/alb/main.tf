# Internet-facing ALB behind CloudFront: reachable from CloudFront's origin-facing addresses only (security group), and
# only requests carrying the secret origin header CloudFront adds are forwarded (listener rules); anything else gets
# 403. /api/evidence/* goes to the Evidence Recorder, /api/ai/* to WaroTrans.AI, everything else to the System API.
# Without certificate_arn (demo) the rules sit on HTTP 80. With it (prod) they sit on HTTPS 443 (TLS 1.3/1.2 policy)
# and port 80 only answers 403 (the security group admits 443 alone, design §5.2).

variable "name" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  type = list(string)
}

variable "security_group_id" {
  type = string
}

variable "origin_verify_header" {
  type    = string
  default = "X-Origin-Verify"
}

variable "origin_verify_value" {
  type      = string
  sensitive = true
}

variable "certificate_arn" {
  description = "Regional ACM certificate (prod: origin.synctis.in + synctis.in, CloudFront forwards Host: synctis.in); null = HTTP only."
  type        = string
  default     = null
}

variable "ssl_policy" {
  type    = string
  default = "ELBSecurityPolicy-TLS13-1-2-2021-06"
}

resource "aws_lb" "this" {
  name                       = var.name
  load_balancer_type         = "application"
  internal                   = false
  subnets                    = var.public_subnet_ids
  security_groups            = [var.security_group_id]
  idle_timeout               = 120 # SignalR WebSocket keep-alives are 15 s; long report downloads
  drop_invalid_header_fields = true
}

resource "aws_lb_target_group" "system" {
  name                 = "${var.name}-system"
  port                 = 5090
  protocol             = "HTTP"
  target_type          = "instance"
  vpc_id               = var.vpc_id
  deregistration_delay = 15
  health_check {
    path                = "/health"
    matcher             = "200"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 3
    timeout             = 5
  }
}

resource "aws_lb_target_group" "recorder" {
  name                 = "${var.name}-recorder"
  port                 = 5095
  protocol             = "HTTP"
  target_type          = "instance"
  vpc_id               = var.vpc_id
  deregistration_delay = 15
  health_check {
    path                = "/health"
    matcher             = "200"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 3
    timeout             = 5
  }
}

# WaroTrans.AI API. The ALB does not rewrite paths: the service runs with root path /api/ai (AI_PATH_PREFIX) and
# answers /api/ai/v1/... itself, as the web's dev proxy does by stripping the prefix.
resource "aws_lb_target_group" "ai" {
  name                 = "${var.name}-ai"
  port                 = 8090
  protocol             = "HTTP"
  target_type          = "instance"
  vpc_id               = var.vpc_id
  deregistration_delay = 15
  health_check {
    path                = "/api/ai/v1/health"
    matcher             = "200"
    interval            = 15
    healthy_threshold   = 2
    unhealthy_threshold = 3
    timeout             = 5
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Forbidden"
      status_code  = "403"
    }
  }
}

resource "aws_lb_listener" "https" {
  count             = var.certificate_arn == null ? 0 : 1
  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = var.ssl_policy
  certificate_arn   = var.certificate_arn
  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Forbidden"
      status_code  = "403"
    }
  }
}

locals {
  # The listener that carries the forwarding rules: HTTPS when a certificate is given, else HTTP.
  front_listener_arn = var.certificate_arn == null ? aws_lb_listener.http.arn : aws_lb_listener.https[0].arn
}

resource "aws_lb_listener_rule" "recorder" {
  listener_arn = local.front_listener_arn
  priority     = 10
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.recorder.arn
  }
  condition {
    http_header {
      http_header_name = var.origin_verify_header
      values           = [var.origin_verify_value]
    }
  }
  condition {
    path_pattern {
      values = ["/api/evidence/*", "/api/evidence"]
    }
  }
}

resource "aws_lb_listener_rule" "ai" {
  listener_arn = local.front_listener_arn
  priority     = 15
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.ai.arn
  }
  condition {
    http_header {
      http_header_name = var.origin_verify_header
      values           = [var.origin_verify_value]
    }
  }
  condition {
    path_pattern {
      values = ["/api/ai/*", "/api/ai"]
    }
  }
}

resource "aws_lb_listener_rule" "system" {
  listener_arn = local.front_listener_arn
  priority     = 20
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.system.arn
  }
  condition {
    http_header {
      http_header_name = var.origin_verify_header
      values           = [var.origin_verify_value]
    }
  }
}

output "dns_name" {
  value = aws_lb.this.dns_name
}

output "zone_id" {
  description = "For the Route 53 alias of origin.<domain>."
  value       = aws_lb.this.zone_id
}

output "arn_suffix" {
  value = aws_lb.this.arn_suffix
}

output "target_group_arns" {
  value = { system = aws_lb_target_group.system.arn, recorder = aws_lb_target_group.recorder.arn, ai = aws_lb_target_group.ai.arn }
}
