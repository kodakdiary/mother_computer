# team6 の予行ランナー専用経路。承認済みの /28 をチーム環境の root から渡す。
variable "scenario_runner_cidr" {
  type        = string
  default     = null
  nullable    = true
  description = "承認済みの team6 検証用 /28。null の環境には一切作成しない。"

  validation {
    condition = var.scenario_runner_cidr == null ? true : (
      can(cidrnetmask(var.scenario_runner_cidr)) && endswith(var.scenario_runner_cidr, "/28")
    )
    error_message = "IPv4 /28 の CIDR または null を指定してください。"
  }
}

data "aws_caller_identity" "scenario_runner" {
  count = var.scenario_runner_cidr == null ? 0 : 1
}

locals {
  scenario_runner = var.scenario_runner_cidr == null ? 0 : 1
  scenario_runner_tags = {
    Scenario = "travel-pulse-scenario"
    Team     = "team6"
  }
}

resource "aws_subnet" "scenario_runner" {
  count                   = local.scenario_runner
  vpc_id                  = aws_vpc.this.id
  cidr_block              = var.scenario_runner_cidr
  availability_zone       = aws_subnet.public[0].availability_zone
  map_public_ip_on_launch = false
  tags                    = merge(local.scenario_runner_tags, { Name = "tp-team6-scenario-public" })

  lifecycle {
    precondition {
      condition = (
        var.name == "tp-team6" &&
        data.aws_caller_identity.scenario_runner[0].account_id == "496744632741" &&
        var.edge_auth &&
        length(local.edge_cidr_chunks) <= 3
      )
      error_message = "edge_auth が有効な承認済み team6 アカウントのみ。優先度9は既存許可リストと重複させないでください。"
    }
  }
}

resource "aws_route_table_association" "scenario_runner" {
  count          = local.scenario_runner
  subnet_id      = aws_subnet.scenario_runner[0].id
  route_table_id = aws_route_table.public.id
}

resource "aws_security_group" "scenario_runner" {
  count       = local.scenario_runner
  name        = "tp-team6-scenario"
  description = "Dedicated team6 scenario runner with no ingress"
  vpc_id      = aws_subnet.scenario_runner[0].vpc_id
  tags        = local.scenario_runner_tags
}

resource "aws_vpc_security_group_egress_rule" "scenario_runner_to_alb" {
  count                        = local.scenario_runner
  security_group_id            = aws_security_group.scenario_runner[0].id
  referenced_security_group_id = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = 80
  to_port                      = 80
}

resource "aws_vpc_security_group_egress_rule" "scenario_runner_https" {
  count             = local.scenario_runner
  security_group_id = aws_security_group.scenario_runner[0].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_ingress_rule" "alb_from_scenario_runner" {
  count                        = local.scenario_runner
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = aws_security_group.scenario_runner[0].id
  ip_protocol                  = "tcp"
  from_port                    = 80
  to_port                      = 80
}

resource "aws_lb_listener_rule" "scenario_runner_api" {
  count        = local.scenario_runner
  listener_arn = aws_lb_listener.http.arn
  priority     = 9

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }

  condition {
    path_pattern {
      values = ["/api/*"]
    }
  }

  condition {
    source_ip {
      values = [aws_subnet.scenario_runner[0].cidr_block]
    }
  }
}
