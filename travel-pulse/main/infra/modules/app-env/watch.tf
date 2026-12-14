# 運営の見張り（watch。運営専用・参加者に見せない。説明は docs/watch.md）。12/9〜10 藤原さん決定。
# 大会の期間だけ、5分ごとにチームのアカウントの中で小さなタスクを1回動かし、症状（遅い・エラー・集計の遅れ・ログ量・
# タイムセールのボタン）を測って、運営アカウントの置き場（S3）に記録し、変わったときだけ運営に通知（SNS）する。
# 負荷配信（ops/contest）・採点には関わらない（予約を作らない・参加者の API を通さない）。
# 既定は off。off のときはどの資源の計画も1行も変わらない（master・team1〜6 の CI plan と tests/watch.tftest.hcl で確かめる）。
# 参加者に触らせない：ops/policy/participant-permset.json の DenyOpsWatch ほか（docs/contest-register.md「運営の仕組み」）

variable "watch" {
  description = "運営の見張り（docs/watch.md）。既定は off。on のときは版（tag）と期間（start・end。RFC3339）が要る"
  type = object({
    on         = optional(bool, false)
    tag        = optional(string, "")      # 見張りのイメージ（運営の ECR travel-pulse/watch）のタグ
    start      = optional(string, "")      # 見張る期間の始まり（例 2026-12-14T09:00:00+09:00）
    end        = optional(string, "")      # 終わり（この時刻より後は動かない）
    thresholds = optional(map(number), {}) # 閾値の上書き（ops/watch/src/config.ts の Thresholds の項目だけ。空なら既定）
    # 正しいセールの期間（決まった期間。チームの DB の time_sales は参加者が変えうるので、正にしない。DB の値は突き合わせの記録だけ）
    # 大会後の判定で ops/sale-window.sh が期間をずらすときは、S3 の上書き（docs/watch.md 2.）を使う＝反映は要らない
    sale_start = optional(string, "2026-12-16T21:00:00+09:00")
    sale_end   = optional(string, "2026-12-18T00:00:00+09:00")
    writes     = optional(bool, false) # 口コミ・施設からの連絡を参加者の DB に書く（既定は書かない＝測って記録・通知するだけ）
    # 締め切り後のアプリのログインの凍結（watch-freeze.tf・docs/watch.md 13.）。既定は on（team1〜6 だけ）。時刻の上書きは team6 の予行だけ（空＝決まった時刻）
    freeze_logins = optional(bool, true)
    freeze_from   = optional(string, "")
    freeze_until  = optional(string, "")
  })
  default  = {}
  nullable = false
  validation {
    condition = !var.watch.on ? true : (
      can(regex("^[0-9a-f]{7,40}$", var.watch.tag)) &&
      try(timecmp(var.watch.start, var.watch.end) < 0, false)
    )
    error_message = "watch を on にするときは tag（コミットの短い番号）と、start < end の期間（RFC3339。例 2026-12-14T09:00:00+09:00）が要る"
  }
  validation {
    condition     = try(timecmp(var.watch.sale_start, var.watch.sale_end) < 0, false)
    error_message = "watch.sale_start < watch.sale_end（RFC3339。例 2026-12-16T21:00:00+09:00）"
  }
  validation {
    condition = alltrue([for k in keys(var.watch.thresholds) : contains([
      "minRequests", "slowP95Sec", "errorRatePct", "minErrors", "queueLagSec", "logBytesPerHour",
      "saleGraceMin", "complaintsPerSymptom", "maxComplaintsPerRun", "normalPerRun", "queueWindowMin", "inquiryPerMin", "sendBudgetSec",
    ], k)]) && alltrue([for v in values(var.watch.thresholds) : v >= 0])
    error_message = "watch.thresholds の項目名が違うか、負の数（項目は ops/watch/src/config.ts の Thresholds）"
  }
}

variable "watch_ops_account" {
  description = "見張りの記録の置き場（S3）と通知（SNS）を持つ運営アカウント（infra/shared）。空のときは watch を on にできない"
  type        = string
  default     = ""
  validation {
    condition     = var.watch_ops_account == "" || can(regex("^[0-9]{12}$", var.watch_ops_account))
    error_message = "watch_ops_account は空か12桁の数字。"
  }
  validation {
    condition     = !var.watch.on || (var.watch_ops_account != "" && var.image_repos.watch != "")
    error_message = "watch を on にするときは watch_ops_account と image_repos.watch が要る"
  }
}

locals {
  w            = var.watch.on ? 1 : 0
  watch_name   = "${var.name}-ops-watch" # 名前の約束：tp-<環境>-ops-watch（参加者の拒否の資源の形と同じ。register-check が目印を見る）
  watch_env    = trimprefix(var.name, "tp-")
  watch_bucket = "travel-pulse-watch-${var.watch_ops_account}"
  watch_topic  = "arn:aws:sns:${local.region}:${var.watch_ops_account}:tp-ops-watch"
  # 期間を UTC（…Z）に直す（timeadd は時差を残すので、時差の分を自分で引く。AWS は UTC で返すので、時差付きのまま渡すと計画に毎回差分が出る）
  watch_utc = { for k, s in { end = var.watch.end } : k => try(
    regex("Z$", s) == "Z" ? s : "",
    timeadd("${regex("^(.*)[+-][0-9]{2}:[0-9]{2}$", s)[0]}Z", "${substr(regex("([+-])[0-9]{2}:[0-9]{2}$", s)[0], 0, 1) == "+" ? "-" : ""}${tonumber(regex("([0-9]{2}):([0-9]{2})$", s)[0]) * 60 + tonumber(regex("([0-9]{2}):([0-9]{2})$", s)[1])}m"),
    "",
  ) }
  watch_summary = var.watch.on ? join(",", compact([
    "on", "${var.watch.start}~${var.watch.end}", "tag=${var.watch.tag}",
    length(var.watch.thresholds) > 0 ? "thresholds=${jsonencode(var.watch.thresholds)}" : "",
    "sale=${var.watch.sale_start}~${var.watch.sale_end}",
    var.watch.writes ? "writes" : "",
    var.watch.freeze_logins ? "" : "freeze=off",
    local.freeze_rehearsal ? "freeze=${local.freeze_from}~${local.freeze_until}" : "",
  ])) : ""
}

resource "aws_cloudwatch_log_group" "watch" {
  count             = local.w
  name              = "/${var.name}/ops-watch"
  retention_in_days = 14
}

# 見張りのタスクは、アプリのとは別のクラスタで動かす（運営の道具がアプリのタスクを数えるときに混ざらない・参加者の拒否を絞れる）
resource "aws_ecs_cluster" "watch" {
  count = local.w
  name  = local.watch_name
  setting {
    name  = "containerInsights"
    value = "disabled"
  }
}

# ---------- 見張りのタスクの役割：数値を読む・アプリのログの件数を数える（P3）・ALB の VPC の中の住所を読む・運営の置き場の自分の場所に置く／読む・運営の通知に送る ----------
resource "aws_iam_role" "watch" {
  count              = local.w
  name               = local.watch_name
  description        = "Operator watch task. See docs/watch.md"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy" "watch" {
  count = local.w
  name  = "ops-watch"
  role  = aws_iam_role.watch[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "Metrics", Effect = "Allow", Action = ["cloudwatch:GetMetricData"], Resource = "*" },
      # ALB の VPC の中の住所（ネットワークの口の一覧。読むだけ・資源で絞れない操作）。お客様と同じく ALB を通って開くため
      { Sid = "AlbAddress", Effect = "Allow", Action = ["ec2:DescribeNetworkInterfaces"], Resource = "*" },
      { Sid = "Evidence", Effect = "Allow", Action = ["s3:PutObject", "s3:GetObject"], Resource = "arn:aws:s3:::${local.watch_bucket}/${local.watch_env}/*" },
      # 置き場に state.json がまだ無いとき、一覧の権限が無いと「無い」ではなく「拒否」が返る
      {
        Sid       = "EvidenceList", Effect = "Allow", Action = ["s3:ListBucket"], Resource = "arn:aws:s3:::${local.watch_bucket}"
        Condition = { StringLike = { "s3:prefix" = ["${local.watch_env}/*"] } }
      },
      { Sid = "Notify", Effect = "Allow", Action = ["sns:Publish"], Resource = local.watch_topic },
      # P3（1時間ごとのログの量・ログの中の個人情報の数。ops/watch/src/p3.ts）：チームのアプリの3つのロググループだけを Logs Insights で数える。
      # 結果の読み出し・止めるは資源で絞れない操作（問い合わせの番号で読む）。本文は持ち出さない（件数の1行だけを返す検索）
      {
        Sid      = "AppLogsQuery", Effect = "Allow", Action = ["logs:StartQuery"]
        Resource = flatten([for k in ["api", "web", "worker"] : [aws_cloudwatch_log_group.this[k].arn, "${aws_cloudwatch_log_group.this[k].arn}:*"]])
      },
      { Sid = "AppLogsQueryResults", Effect = "Allow", Action = ["logs:GetQueryResults", "logs:StopQuery"], Resource = "*" },
      # P3 の取り返しで、ロググループの保存期間より古い時間を検索しない（消えたログは 0 に見える。ops/watch/src/p3.ts）。保存期間を読むだけ
      { Sid = "AppLogsRetention", Effect = "Allow", Action = ["logs:DescribeLogGroups"], Resource = "*" },
      # 仕掛けの使っていない資源（faults.tf の spare・data・data-backup）が今あるかを5分ごとに見て、消えた時刻を残す（ops/watch/src/waste.ts）。
      # 読むだけ（Describe は資源で絞れない操作）
      { Sid = "WasteCheck", Effect = "Allow", Action = ["ec2:DescribeAddresses", "ec2:DescribeVolumes", "ec2:DescribeSnapshots"], Resource = "*" },
    ]
  })
}

resource "aws_ecs_task_definition" "watch" {
  count                    = local.w
  family                   = local.watch_name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  # 運営の道具なのでアプリの固定の大きさ（256/512）とは別。Chromium が動く大きさ（docs/watch.md「費用」）
  cpu                = 1024
  memory             = 2048
  execution_role_arn = aws_iam_role.execution.arn # イメージの取り出し・DB のパスワードの読み出し（アプリと同じ）
  task_role_arn      = aws_iam_role.watch[0].arn
  runtime_platform {
    operating_system_family = local.runtime.operating_system_family
    cpu_architecture        = local.runtime.cpu_architecture
  }
  container_definitions = jsonencode([{
    name      = "watch"
    image     = "${var.image_repos.watch}:${var.watch.tag}"
    essential = true
    environment = concat([
      { name = "WATCH_ENV", value = local.watch_env },
      { name = "WATCH_CLUSTER", value = aws_ecs_cluster.this.name },
      { name = "WATCH_ALB_SUFFIX", value = aws_lb.this.arn_suffix },
      { name = "WATCH_API_TG_SUFFIX", value = aws_lb_target_group.api.arn_suffix },
      { name = "WATCH_LOG_GROUPS", value = join(",", [for k in ["api", "web", "worker"] : aws_cloudwatch_log_group.this[k].name]) },
      { name = "WATCH_BUCKET", value = local.watch_bucket },
      { name = "WATCH_TOPIC_ARN", value = local.watch_topic },
      { name = "WATCH_START", value = var.watch.start },
      { name = "WATCH_END", value = var.watch.end },
      { name = "WATCH_SALE_START", value = var.watch.sale_start },
      { name = "WATCH_SALE_END", value = var.watch.sale_end },
      { name = "WATCH_ALB_DNS", value = aws_lb.this.dns_name },
      { name = "WATCH_WRITES", value = var.watch.writes ? "1" : "0" },
      { name = "AWS_REGION", value = local.region },
      # DB は運営の利用者で直接（初期化の道具 ops/reset.sh と同じ）。アプリの接続先の差し替え（faults の中継）は通らない
      { name = "DB_HOST", value = aws_db_instance.this.address },
      { name = "DB_PORT", value = tostring(aws_db_instance.this.port) },
      { name = "DB_NAME", value = aws_db_instance.this.db_name },
      { name = "DB_USER", value = aws_db_instance.this.username },
      { name = "DB_SSL_ROOT_CERT", value = "/app/rds-ca.pem" },
      ],
      length(var.watch.thresholds) > 0 ? [{ name = "WATCH_THRESHOLDS", value = jsonencode(var.watch.thresholds) }] : [],
      # 入口のパスワード（edge_auth）の環境では、ALB は CloudFront の印のヘッダが無い要求を断る。お客様（CloudFront 経由）と同じ印を付ける。
      # この値は ALB の規則に書いてあり、参加者の読み取り権限でも見える（新しく見せるものではない。docs/watch.md 6.）
      var.edge_auth ? [{ name = "WATCH_EDGE_HEADER", value = "${local.edge_header}:${random_password.edge[0].result}" }] : [],
      local.freeze_env, # 締め切り後のアプリのログインの凍結（watch-freeze.tf）
    )
    secrets = local.app_secrets
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.watch[0].name
        awslogs-region        = local.region
        awslogs-stream-prefix = "watch"
      }
    }
  }])
  tags = { Description = "運営の見張り docs/watch.md 参照 参加者は変えられない" }
}

# ---------- 通り道：見張りの SG から、ALB（80。お客様と同じ入口）と DB（5432）へ（docs/watch.md） ----------
resource "aws_security_group" "watch" {
  count       = local.w
  name        = local.watch_name
  description = "Operator watch task - see docs/watch.md"
  vpc_id      = aws_vpc.this.id
}

resource "aws_vpc_security_group_egress_rule" "watch_https" {
  count             = local.w
  security_group_id = aws_security_group.watch[0].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "watch_to_vpc" {
  count             = local.w
  security_group_id = aws_security_group.watch[0].id
  cidr_ipv4         = var.vpc_cidr
  ip_protocol       = "-1"
}

# ALB の VPC の中の住所へ（公開の住所へ出ると送信元がタスクの公開 IP になり、SG で許せない）
resource "aws_vpc_security_group_ingress_rule" "alb_from_watch" {
  count                        = local.w
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = aws_security_group.watch[0].id
  ip_protocol                  = "tcp"
  from_port                    = 80
  to_port                      = 80
}

resource "aws_vpc_security_group_ingress_rule" "data_from_watch" {
  count                        = local.w
  security_group_id            = aws_security_group.data.id
  referenced_security_group_id = aws_security_group.watch[0].id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

# ---------- 5分ごとに起動する（EventBridge Scheduler。期間の外は AWS が起動しない） ----------
resource "aws_iam_role" "watch_scheduler" {
  count       = local.w
  name        = "${local.watch_name}-scheduler"
  description = "Starts the operator watch task. See docs/watch.md"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "scheduler.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "watch_scheduler" {
  count = local.w
  name  = "run-ops-watch"
  role  = aws_iam_role.watch_scheduler[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow", Action = ["ecs:RunTask"], Resource = ["${aws_ecs_task_definition.watch[0].arn_without_revision}:*"]
        Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.watch[0].arn } }
      },
      { Effect = "Allow", Action = ["iam:PassRole"], Resource = [aws_iam_role.execution.arn, aws_iam_role.watch[0].arn] },
    ]
  })
}

resource "aws_scheduler_schedule" "watch" {
  count       = local.w
  name        = local.watch_name
  description = "運営の見張り（5分ごと・大会の期間だけ）。何をするか・止め方は docs/watch.md。予約・採点には関わらない"
  # 始まりは渡さない（過去の始まりは後の更新で拒まれうる。期間の前はタスクが自分で確かめて何もしないで終わる＝1回 数十秒の起動の費用だけ）。
  # 終わりは UTC に直して渡す（AWS が UTC で返すので、時差付きのまま渡すと計画に毎回差分が出る）。終わりを過ぎた後に変えるときは off にする（docs/watch.md 7.）
  end_date                     = local.watch_utc.end
  schedule_expression          = "rate(5 minutes)"
  schedule_expression_timezone = "Asia/Tokyo"
  state                        = "ENABLED"
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_ecs_cluster.watch[0].arn
    role_arn = aws_iam_role.watch_scheduler[0].arn
    ecs_parameters {
      task_definition_arn = aws_ecs_task_definition.watch[0].arn
      launch_type         = "FARGATE"
      task_count          = 1
      network_configuration {
        subnets          = local.app_subnets
        security_groups  = [aws_security_group.watch[0].id]
        assign_public_ip = local.app_public_ip
      }
    }
    # 起動に失敗しても次の回（5分後）があるので、やり直さない（重ねない）
    retry_policy {
      maximum_retry_attempts       = 0
      maximum_event_age_in_seconds = 300
    }
  }
}

output "watch_summary" {
  description = "運営の見張りの要約（off なら空）。ops/teams.sh が計画の前後で比べる"
  value       = local.watch_summary
}

output "watch_json" {
  description = "今の見張りの設定（ops/teams.sh が TF_VAR_watch を指定しないとき、これを引き継ぐ）"
  value       = jsonencode(var.watch)
}
