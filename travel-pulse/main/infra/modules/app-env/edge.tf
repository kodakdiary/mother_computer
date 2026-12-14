# 入口のパスワード（edge_auth。12/9 藤原さん決定：参加者はリモートでばらばらの場所からつなぐ）
# CloudFront（*.cloudfront.net の HTTPS）を入口にし、チームごとの共通パスワード（Basic 認証）を CloudFront Functions で確かめる。
# false（既定）のときは何も作らず、ALB も今と1行も変わらない。手順は docs/edge-auth.md
#
# 抜け道ふさぎ：ALB へ直接来た要求は、次のどちらかでなければ 403
#   - CloudFront または運営の見張りが使うオリジン認証値。参照経路は参加者に与える権限とあわせて確認する。
#   - 送信元が allowed_cidrs（運営の IP。負荷配信・採点・partner-check は ALB 直のまま）
# ALB の SG は allowed_cidrs に加えて CloudFront の origin-facing の prefix list を 80 番で許可する
# （prefix list は SG の規則の枠を大きく使うので、別の SG に分けて ALB に足す）

locals {
  edge = var.edge_auth ? 1 : 0
  # ALB の規則1つに書ける値は5つまで → 送信元 IP は4つずつ（＋/api/* の1つ）に分ける。規則の番号は 3〜8（10 は既存の /api/*）
  edge_cidr_chunks = var.edge_auth ? chunklist(var.allowed_cidrs, 4) : []
  edge_header      = "x-tp-edge"

  edge_contest_schedule = jsondecode(file("${path.module}/../../../ops/contest/schedule.json"))
  # 時間制限は参考組を含む通常の実行環境だけ。順位・参加者権限では判定しない。
  edge_execution_names = [for team in local.edge_contest_schedule.teamRoster : "tp-${team.id}" if team.executionEnabled]
  edge_contest_times = contains(local.edge_execution_names, var.name) ? {
    start = local.edge_contest_schedule.participantStart
    end   = local.edge_contest_schedule.participantEnd
    nightLocks = [for night in slice(local.edge_contest_schedule.nights, 0, 3) : {
      start = "${night}T${local.edge_contest_schedule.window.from}:00+09:00"
      end   = "${night}T${local.edge_contest_schedule.window.to}:00+09:00"
    }]
  } : null
}

resource "random_password" "edge" {
  count   = local.edge
  length  = 40
  special = false
}

resource "aws_cloudfront_key_value_store" "edge" {
  count   = local.edge
  name    = "${var.name}-edge"
  comment = "TRAVEL-PULSE ${var.name} entrance password hash (ops/edge-pass.sh)"
}

resource "aws_cloudfront_function" "edge" {
  count   = local.edge
  name    = "${var.name}-edge-auth"
  runtime = "cloudfront-js-2.0"
  publish = true
  comment = "Basic auth for ${var.name} (docs/edge-auth.md)"
  code = templatefile("${path.module}/edge-auth.js", {
    KVS_ID        = aws_cloudfront_key_value_store.edge[0].id
    CONTEST_TIMES = jsonencode(local.edge_contest_times)
  })
  key_value_store_associations = [aws_cloudfront_key_value_store.edge[0].arn]
  lifecycle {
    precondition {
      condition = (
        length(local.edge_contest_schedule.teamRoster) == 6 &&
        length(distinct(local.edge_execution_names)) == 6 &&
        alltrue([for team in local.edge_contest_schedule.teamRoster : can(regex("^team[1-6]$", team.id)) && team.executionEnabled == true])
      )
      error_message = "日程正本の実行6組を確認できません。時間制限が欠落するため配備を止めます。"
    }
  }
}

data "aws_cloudfront_cache_policy" "disabled" {
  count = local.edge
  name  = "Managed-CachingDisabled"
}

data "aws_cloudfront_origin_request_policy" "all_except_host" {
  count = local.edge
  name  = "Managed-AllViewerExceptHostHeader"
}

resource "aws_cloudfront_distribution" "edge" {
  count           = local.edge
  enabled         = true
  comment         = "TRAVEL-PULSE ${var.name} entrance"
  price_class     = "PriceClass_200" # 日本を含む
  is_ipv6_enabled = true
  http_version    = "http2"

  origin {
    origin_id   = "alb"
    domain_name = aws_lb.this.dns_name
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "http-only" # ALB は HTTP だけ（中は AWS の網）
      origin_ssl_protocols   = ["TLSv1.2"]
      origin_read_timeout    = 60
    }
    custom_header {
      name  = local.edge_header
      value = random_password.edge[0].result
    }
  }

  default_cache_behavior {
    target_origin_id         = "alb"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    compress                 = true
    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled[0].id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_except_host[0].id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.edge[0].arn
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

# CloudFront からだけ ALB の 80 番に入れる（別の SG。allowed_cidrs の SG はそのまま）
data "aws_ec2_managed_prefix_list" "cloudfront" {
  count = local.edge
  name  = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_security_group" "alb_edge" {
  count       = local.edge
  name        = "${var.name}-alb-edge"
  description = "ALB - HTTP from CloudFront origin-facing only"
  vpc_id      = aws_vpc.this.id
}

resource "aws_vpc_security_group_ingress_rule" "alb_edge" {
  count             = local.edge
  security_group_id = aws_security_group.alb_edge[0].id
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront[0].id
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
}

# ---------- ALB の振り分け（edge_auth のときだけ足す。既定の行き先と /api/* の規則は 403 に変わる＝alb.tf） ----------
resource "aws_lb_listener_rule" "edge_api" {
  count        = local.edge
  listener_arn = aws_lb_listener.http.arn
  priority     = 1
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
  condition {
    http_header {
      http_header_name = local.edge_header
      values           = [random_password.edge[0].result]
    }
  }
  condition {
    path_pattern {
      values = ["/api/*"]
    }
  }
}

resource "aws_lb_listener_rule" "edge_web" {
  count        = local.edge
  listener_arn = aws_lb_listener.http.arn
  priority     = 2
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web.arn
  }
  condition {
    http_header {
      http_header_name = local.edge_header
      values           = [random_password.edge[0].result]
    }
  }
}

resource "aws_lb_listener_rule" "direct_api" {
  count        = length(local.edge_cidr_chunks)
  listener_arn = aws_lb_listener.http.arn
  priority     = 3 + count.index * 2
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
  condition {
    source_ip {
      values = local.edge_cidr_chunks[count.index]
    }
  }
  condition {
    path_pattern {
      values = ["/api/*"]
    }
  }
}

resource "aws_lb_listener_rule" "direct_web" {
  count        = length(local.edge_cidr_chunks)
  listener_arn = aws_lb_listener.http.arn
  priority     = 4 + count.index * 2
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web.arn
  }
  condition {
    source_ip {
      values = local.edge_cidr_chunks[count.index]
    }
  }
}
