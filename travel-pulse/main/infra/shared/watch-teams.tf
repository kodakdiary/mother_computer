# 運営の見張りの通知（SNS tp-ops-watch）を Teams の運営の部屋（非公開チャネル。小鷹さん・藤原さん）へ中継する Lambda（docs/watch.md 14.）。
# webhook の URL は秘密：人が SSM Parameter Store に SecureString で置く（このリポジトリ・state・ログには書かない。Terraform は値を読まない）。
# 既定は on（12/11 運営の部屋へ反映済み）。止めるときは TF_VAR_watch_teams_relay=false で計画 → OK → 反映。
# 運営アカウントだけに置く（参加者はチームのアカウントにしか入れない。DenyAssumeRoleOutsideOwnAccount）。
# 費用：通知1件ごとに Lambda 1回（無料枠の内）・ログ数KB・数値の監視1つ（約 $0.1/月）＝ほぼ0円。

variable "watch_teams_relay" {
  description = "見張りの通知を Teams へ中継する Lambda を作るか（先に SSM /travel-pulse/ops/teams-webhook を人が置く。docs/watch.md 14.）"
  type        = bool
  default     = true # 12/11 反映済み（Actions の terraform-apply で消えないように）
}

locals {
  teams_relay_name  = "tp-ops-watch-teams"
  teams_param_name  = "/travel-pulse/ops/teams-webhook"
  teams_param_arn   = "arn:aws:ssm:ap-northeast-1:${local.ops_account}:parameter${local.teams_param_name}"
  teams_relay_count = var.watch_teams_relay ? 1 : 0
}

data "archive_file" "teams_relay" {
  count = local.teams_relay_count
  type  = "zip"
  source {
    content  = file("${path.module}/../../ops/contest/team-roster.mjs")
    filename = "team-roster.mjs"
  }
  source {
    content  = local.cs_schedule_raw
    filename = "schedule.json"
  }
  source {
    content  = file("${path.module}/files/teams-relay.mjs")
    filename = "teams-relay.mjs"
  }
  output_path      = "${path.module}/.terraform/teams-relay.zip"
  output_file_mode = "0644"
}

resource "aws_cloudwatch_log_group" "teams_relay" {
  count             = local.teams_relay_count
  name              = "/aws/lambda/${local.teams_relay_name}"
  retention_in_days = 14
}

resource "aws_iam_role" "teams_relay" {
  count = local.teams_relay_count
  name  = local.teams_relay_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

# 最小の権限：その1つのパラメータを読む・SSM 経由でその1つのパラメータの復号だけ（AWS 管理の鍵 alias/aws/ssm）・自分のロググループに書く
resource "aws_iam_role_policy" "teams_relay" {
  count = local.teams_relay_count
  name  = "teams-relay"
  role  = aws_iam_role.teams_relay[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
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
        Sid      = "OwnLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.teams_relay[0].arn}:*"
      },
    ]
  })
}

resource "aws_lambda_function" "teams_relay" {
  count            = local.teams_relay_count
  function_name    = local.teams_relay_name
  description      = "見張りの通知（SNS tp-ops-watch）を Teams へ中継（docs/watch.md 14.）"
  role             = aws_iam_role.teams_relay[0].arn
  runtime          = "nodejs22.x"
  handler          = "teams-relay.handler"
  filename         = data.archive_file.teams_relay[0].output_path
  source_code_hash = data.archive_file.teams_relay[0].output_base64sha256
  memory_size      = 128
  timeout          = 30
  environment {
    # パラメータの名前だけ（値＝URL は渡さない）。一覧表（watch-digest.tf）が on なら IMMEDIATE（即時に送るのは【要確認】だけ）も
    variables = merge({
      WEBHOOK_PARAM = local.teams_param_name
    }, local.wd_relay_env)
  }
  depends_on = [aws_cloudwatch_log_group.teams_relay, aws_iam_role_policy.teams_relay]
}

# SNS からは非同期の呼び出し：失敗（例外）は Lambda が2回まで再試行する。それでも送れなければ下の数値の監視が鳴る
resource "aws_lambda_function_event_invoke_config" "teams_relay" {
  count                        = local.teams_relay_count
  function_name                = aws_lambda_function.teams_relay[0].function_name
  maximum_retry_attempts       = 2
  maximum_event_age_in_seconds = 3600
}

resource "aws_lambda_permission" "teams_relay_sns" {
  count         = local.teams_relay_count
  statement_id  = "AllowSnsOpsWatch"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.teams_relay[0].function_name
  principal     = "sns.amazonaws.com"
  source_arn    = aws_sns_topic.watch.arn
}

resource "aws_sns_topic_subscription" "watch_teams" {
  count      = local.teams_relay_count
  topic_arn  = aws_sns_topic.watch.arn
  protocol   = "lambda"
  endpoint   = aws_lambda_function.teams_relay[0].arn
  depends_on = [aws_lambda_permission.teams_relay_sns]
}

# 中継の失敗を見えるようにする（URL 未登録・Teams が断った・通信の失敗）。通知先は同じ SNS（メールの購読があればそこへ届く。
# Teams が壊れているときは中継もまた失敗するが、監視が知らせるのは状態が変わったときの1回だけなので繰り返さない）
resource "aws_cloudwatch_metric_alarm" "teams_relay_errors" {
  count               = local.teams_relay_count
  alarm_name          = "${local.teams_relay_name}-errors"
  alarm_description   = "見張りの通知を Teams へ送れていない（ログ /aws/lambda/${local.teams_relay_name}。docs/watch.md 14.）"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.teams_relay[0].function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.watch.arn]
}
