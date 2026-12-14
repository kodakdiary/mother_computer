# 運営の部屋（Teams）へ、見張りの様子を「チェックシート」の一覧表で決まった時刻に送る Lambda（docs/watch.md 14.。12/11 藤原さん）。
#   時刻：12/14〜17 の 9:00・12:00・15:00・18:00・21:00・0:00（日本時間）と、12/18 0:00 の最後の表。
#   表：行＝課題・列＝実行6組・ます＝✅❌⚠?。下に前回の表からの変化。コードは files/watch-digest.mjs。
#   12/13：むだの資源（<チーム>/waste.json）・ログの個人情報（<チーム>/pii/ の1時間ごと）の2行を足した。
# on のとき、見張りの中継（watch-teams.tf）が1件ずつ即時に送るのは【要確認】だけになる（環境変数 IMMEDIATE=needs）。戻すときは immediate = "all"。
# webhook は中継と同じ SSM /travel-pulse/ops/teams-webhook（Terraform は値を読まない・state に入らない）。カードの形も同じ部品（teams-relay.mjs の toCard）。
# 既定は off（watch_digest.on = false）＝マージしただけでは何も作らない。on は TF_VAR_watch_digest='{"on":true}' で計画 → 人の OK → 反映。
# 運営アカウントだけに置く。費用：Lambda 25回程度・Scheduler 2件・ログ数KB・数値の監視1つ＝月 $0.1 程度（ほぼ0円）。

variable "watch_digest" {
  description = "運営の部屋への一覧表（docs/watch.md 14.）。on で作る。immediate は on のときの中継の即時の通知（needs＝要確認だけ・all＝全部）"
  type = object({
    on         = optional(bool, false)
    immediate  = optional(string, "needs")
    cron_start = optional(string, "2026-12-13T23:59:00Z")      # 決まった時刻の始まり（UTC）。最初は 12/14 09:00 JST
    cron_end   = optional(string, "2026-12-17T12:30:00Z")      # 決まった時刻の終わり（UTC）。最後は 12/17 21:00 JST
    final_at   = optional(string, "2026-12-17T15:00:00Z")      # 最後の表（UTC）＝12/18 00:00 JST
    stale_min  = optional(number, 15)                          # これより古い記録は ?（見張りは5分ごと。ops/watch-status.sh check と同じ既定）
    pii_from   = optional(string, "2026-12-14T09:00:00+09:00") # ログの個人情報の行の範囲（CONTEST_TIME.p3。12/13 藤原さん）
    pii_to     = optional(string, "2026-12-18T00:00:00+09:00")
  })
  default = {}
  validation {
    condition     = contains(["needs", "all"], var.watch_digest.immediate)
    error_message = "immediate は needs（要確認だけ即時）か all（全部即時＝前のまま）"
  }
  validation {
    condition = alltrue([for t in [var.watch_digest.cron_start, var.watch_digest.cron_end, var.watch_digest.final_at] :
    can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", t))]) && var.watch_digest.stale_min >= 6
    error_message = "時刻は UTC の …Z、stale_min は6以上（分）"
  }
  validation {
    condition     = can(timecmp(var.watch_digest.pii_from, var.watch_digest.pii_to)) && try(timecmp(var.watch_digest.pii_from, var.watch_digest.pii_to) < 0, false)
    error_message = "pii_from・pii_to は ISO 8601（…+09:00 か …Z）で pii_from < pii_to"
  }
}

locals {
  wd_name           = "tp-ops-watch-digest"
  wd_count          = var.watch_digest.on ? 1 : 0
  wd_summary_prefix = "/travel-pulse/ops/watch-digest" # 前回の表の要約（last-prod・last-rehearsal）
  wd_teams          = local.execution_teams
  wd_read_teams     = local.execution_teams
  # 中継（watch-teams.tf）に渡す環境変数。一覧表が off なら何も足さない（中継は全部送る＝前のまま）
  wd_relay_env = var.watch_digest.on ? { IMMEDIATE = var.watch_digest.immediate } : {}
}

data "archive_file" "watch_digest" {
  count            = local.wd_count
  type             = "zip"
  output_path      = "${path.module}/.terraform/watch-digest.zip"
  output_file_mode = "0644"
  source {
    content  = file("${path.module}/../../ops/contest/team-roster.mjs")
    filename = "team-roster.mjs"
  }
  source {
    content  = local.cs_schedule_raw
    filename = "schedule.json"
  }
  source {
    content  = file("${path.module}/files/watch-digest.mjs")
    filename = "watch-digest.mjs"
  }
  # カードの形は見張りの中継と同じ部品を使う（書き写さない）
  source {
    content  = file("${path.module}/files/teams-relay.mjs")
    filename = "teams-relay.mjs"
  }
}

resource "aws_cloudwatch_log_group" "watch_digest" {
  count             = local.wd_count
  name              = "/aws/lambda/${local.wd_name}"
  retention_in_days = 30
}

resource "aws_iam_role" "watch_digest" {
  count = local.wd_count
  name  = local.wd_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

# 最小の権限：S3 は見張りの記録のうち state.json・runs/・waste.json・pii/ を読むだけ（team1〜6。一覧は runs/ と pii/ の前缀だけ）。webhook は1つのパラメータを読むだけ（復号は SSM 経由でその1つだけ）。
# 書けるのは前回の表の要約（/travel-pulse/ops/watch-digest/ の下）と自分のログだけ
resource "aws_iam_role_policy" "watch_digest" {
  count = local.wd_count
  name  = "watch-digest"
  role  = aws_iam_role.watch_digest[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "ReadWatchRecords"
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = flatten([for t in local.wd_read_teams : ["${aws_s3_bucket.watch.arn}/${t}/state.json", "${aws_s3_bucket.watch.arn}/${t}/runs/*", "${aws_s3_bucket.watch.arn}/${t}/waste.json", "${aws_s3_bucket.watch.arn}/${t}/pii/*"]])
      },
      {
        Sid       = "ListWatchRuns"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = aws_s3_bucket.watch.arn
        Condition = { StringLike = { "s3:prefix" = flatten([for t in local.wd_read_teams : ["${t}/runs/*", "${t}/pii/*"]]) } }
      },
      {
        Sid      = "ReadWebhookParam"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = local.teams_param_arn
      },
      {
        Sid      = "DecryptViaSsmOnly"
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = "arn:aws:kms:ap-northeast-1:${local.ops_account}:key/*"
        Condition = {
          StringEquals = {
            "kms:ViaService"                      = "ssm.ap-northeast-1.amazonaws.com"
            "kms:EncryptionContext:PARAMETER_ARN" = local.teams_param_arn
          }
        }
      },
      {
        Sid      = "DigestSummary"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter"]
        Resource = "arn:aws:ssm:ap-northeast-1:${local.ops_account}:parameter${local.wd_summary_prefix}/*"
      },
      {
        Sid      = "OwnLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.watch_digest[0].arn}:*"
      },
    ]
  })
}

resource "aws_lambda_function" "watch_digest" {
  count            = local.wd_count
  function_name    = local.wd_name
  description      = "見張りの一覧表を運営の部屋へ（docs/watch.md 14.）"
  role             = aws_iam_role.watch_digest[0].arn
  runtime          = "nodejs22.x"
  handler          = "watch-digest.handler"
  filename         = data.archive_file.watch_digest[0].output_path
  source_code_hash = data.archive_file.watch_digest[0].output_base64sha256
  memory_size      = 256
  timeout          = 120
  environment {
    variables = {
      BUCKET          = aws_s3_bucket.watch.bucket
      TEAMS           = join(",", local.wd_teams)
      REHEARSAL_TEAMS = join(",", local.reference_teams)
      WEBHOOK_PARAM   = local.teams_param_name # パラメータの名前だけ（値＝URL は渡さない）
      SUMMARY_PREFIX  = local.wd_summary_prefix
      STALE_MIN       = tostring(var.watch_digest.stale_min)
      PII_FROM        = var.watch_digest.pii_from # ログの個人情報の行が足す範囲（ops/watch/src/schedule.ts の CONTEST_TIME.p3 と同じ）
      PII_TO          = var.watch_digest.pii_to
    }
  }
  depends_on = [aws_cloudwatch_log_group.watch_digest, aws_iam_role_policy.watch_digest]
  lifecycle {
    precondition {
      condition     = local.roster_valid
      error_message = "監視対象は実行6組、うち参考組はteam6のみです。"
    }
  }
}

# Scheduler からの呼び出しは非同期。失敗（例外）は1回だけやり直す（送れた後に要約を置けなかったときは同じ表がもう1枚出うる）。それでも失敗なら下の監視
resource "aws_lambda_function_event_invoke_config" "watch_digest" {
  count                        = local.wd_count
  function_name                = aws_lambda_function.watch_digest[0].function_name
  maximum_retry_attempts       = 1
  maximum_event_age_in_seconds = 900
}

# Scheduler が Lambda を呼ぶための役割（呼べるのはこの関数だけ）
resource "aws_iam_role" "watch_digest_scheduler" {
  count = local.wd_count
  name  = "${local.wd_name}-scheduler"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.ops_account } }
    }]
  })
}

resource "aws_iam_role_policy" "watch_digest_scheduler" {
  count = local.wd_count
  name  = "invoke-watch-digest"
  role  = aws_iam_role.watch_digest_scheduler[0].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.watch_digest[0].arn }]
  })
}

# 決まった時刻（日本時間の 0・9・12・15・18・21 時）。12/14 09:00〜12/17 21:00 の間だけ
resource "aws_scheduler_schedule" "watch_digest" {
  count                        = local.wd_count
  name                         = local.wd_name
  description                  = "見張りの一覧表（docs/watch.md 14.）"
  schedule_expression          = "cron(0 0,9,12,15,18,21 * * ? *)"
  schedule_expression_timezone = "Asia/Tokyo"
  start_date                   = var.watch_digest.cron_start
  end_date                     = var.watch_digest.cron_end
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_lambda_function.watch_digest[0].arn
    role_arn = aws_iam_role.watch_digest_scheduler[0].arn
    input    = jsonencode({ mode = "prod", source = "schedule" })
    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 600
    }
  }
}

# 最後の表（12/18 00:00 JST）。済んだ後も消さずに残す（何がいつ呼ばれたかを後から見られる）
resource "aws_scheduler_schedule" "watch_digest_final" {
  count                        = local.wd_count
  name                         = "${local.wd_name}-final"
  description                  = "見張りの最後の一覧表（docs/watch.md 14.）"
  schedule_expression          = "at(${formatdate("YYYY-MM-DD'T'hh:mm:ss", var.watch_digest.final_at)})"
  schedule_expression_timezone = "UTC"
  action_after_completion      = "NONE"
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_lambda_function.watch_digest[0].arn
    role_arn = aws_iam_role.watch_digest_scheduler[0].arn
    input    = jsonencode({ mode = "prod", source = "schedule", final = true })
    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 600
    }
  }
}

# 一覧表の失敗（送れない・記録を読めない・要約を置けない）を見えるようにする。通知先は見張りの SNS（中継が【要確認】で運営の部屋へ出す）
resource "aws_cloudwatch_metric_alarm" "watch_digest_errors" {
  count               = local.wd_count
  alarm_name          = "${local.wd_name}-errors"
  alarm_description   = "見張りの一覧表を運営の部屋へ出せていない（ログ /aws/lambda/${local.wd_name}。docs/watch.md 14.）"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.watch_digest[0].function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.watch.arn]
}

output "watch_digest" {
  value = var.watch_digest.on ? {
    function  = aws_lambda_function.watch_digest[0].function_name
    immediate = var.watch_digest.immediate
    cron      = "${var.watch_digest.cron_start} 〜 ${var.watch_digest.cron_end}（Asia/Tokyo 0・9・12・15・18・21 時）"
    final     = var.watch_digest.final_at
  } : null
}
