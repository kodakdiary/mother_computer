# 入口：ALB。/api/* は API へ、それ以外は画面（nginx）へ振り分ける
resource "aws_lb" "this" {
  name               = var.name
  load_balancer_type = "application"
  subnets            = aws_subnet.public[*].id
  # edge_auth のときだけ CloudFront からの SG を足す（edge.tf）。false なら今と同じ
  security_groups            = concat([aws_security_group.alb.id], aws_security_group.alb_edge[*].id)
  drop_invalid_header_fields = true
  idle_timeout               = local.f.alb_strict ? 5 : null # faults.tf（null＝既定 60秒のまま）
}

resource "aws_lb_target_group" "web" {
  name                 = "${var.name}-web"
  port                 = 8080
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.this.id
  deregistration_delay = 10
  health_check {
    path                = "/healthz"
    interval            = local.f.alb_strict ? 5 : 10
    timeout             = local.f.alb_strict ? 2 : null
    healthy_threshold   = local.f.alb_strict ? 5 : 2
    unhealthy_threshold = local.f.alb_strict ? 2 : 3
  }
}

resource "aws_lb_target_group" "api" {
  name                 = "${var.name}-api"
  port                 = 3000
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.this.id
  deregistration_delay = 10
  health_check {
    path                = "/api/health"
    interval            = local.f.alb_strict ? 5 : 10
    timeout             = local.f.alb_strict ? 2 : null
    healthy_threshold   = local.f.alb_strict ? 5 : 2
    unhealthy_threshold = local.f.alb_strict ? 2 : 3
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"
  # edge_auth のときは、CloudFront の秘密のヘッダか運営の IP の規則（edge.tf）に当たらなければ 403
  default_action {
    type             = var.edge_auth ? "fixed-response" : "forward"
    target_group_arn = var.edge_auth ? null : aws_lb_target_group.web.arn
    dynamic "fixed_response" {
      for_each = var.edge_auth ? [1] : []
      content {
        content_type = "text/plain"
        message_body = "Forbidden"
        status_code  = "403"
      }
    }
  }
}

resource "aws_lb_listener_rule" "api" {
  listener_arn = aws_lb_listener.http.arn
  priority     = 10
  action {
    type             = var.edge_auth ? "fixed-response" : "forward"
    target_group_arn = var.edge_auth ? null : aws_lb_target_group.api.arn
    dynamic "fixed_response" {
      for_each = var.edge_auth ? [1] : []
      content {
        content_type = "text/plain"
        message_body = "Forbidden"
        status_code  = "403"
      }
    }
  }
  condition {
    path_pattern {
      values = ["/api/*"]
    }
  }
}
