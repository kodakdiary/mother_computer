# 大会の開始・終了の合図を、確かめてから Teams の「一般」チャネル（参加者全員）へ自動で出す（docs/contest-signals.md。12/11 藤原さんの決定）。
#   開始：2026-12-14 09:00・9:02・9:05・9:10・9:15 JST に確かめ、全部 OK の最初の回だけ出す（9:00 の一時的な読み取りの失敗でも自動で戻る）。
#         NG は最初の回（9:00）と最後の回（9:15）だけ運営の部屋へ。
#   終了：競技終了（12/18 03:00 JST）の 12・15・20・25・30・35 分後に確かめ、全部 OK の最初の回に出す。
#         参加者の操作締め切り（00:00）に伴うアプリのログイン凍結と、発行済みトークンの有効期限も確認する。最後の回（03:35）も NG なら運営の部屋へ理由を送る。
#   見張り：09:20 と 03:40 に送信印が「出した」でなければ、運営の部屋へ【要確認】＋見張りの SNS（tp-ops-watch）へ警報。
# 名簿（team1〜5 の各グループに入るべきユーザー名）は人が SSM /travel-pulse/ops/contest-roster（SecureString）に置く（ops/contest-signals.sh roster set。リポジトリに書かない）。
# 一般の webhook は人が SSM に置いた /travel-pulse/ops/teams-webhook-general（SecureString。Terraform は値を読まない・state に入らない）。
# 運営の部屋は見張りの中継（watch-teams.tf）と同じ /travel-pulse/ops/teams-webhook。カードの形も同じ部品（files/teams-relay.mjs の toCard）を zip に入れて使う。
# 既定は off（contest_signals.on = false）＝マージしただけでは計画が変わらない。on は TF_VAR_contest_signals='{"on":true}' で計画 → 人の OK → 反映。
# 予行（rehearsal を書く）：予定の時刻・対象（team6）・許可セット（tp-participant-rehearsal）を差し替え、合図は運営の部屋へ（一般の webhook を読まない）。
# 運営アカウントだけに置く。費用：Lambda 二十回ほど・Scheduler 13件・ログ数KB・数値の監視1つ＝月 $0.1 程度（ほぼ0円）。

variable "contest_signals" {
  description = "開始・終了の合図（docs/contest-signals.md）。on で作る。rehearsal を書くと予行（時刻・対象を差し替え、一般へは送らない）"
  type = object({
    on = optional(bool, false)
    rehearsal = optional(object({
      tag       = string # 予行の名前（印を本番と分ける。英小文字・数字・-）
      start_at  = string # 開始の合図を確かめる時刻（UTC …Z）
      freeze_at = string # 予行の許可セット tp-participant-rehearsal の止まる時刻（UTC …Z）。終了はこの 12〜35 分後に確かめる
      teams     = optional(list(string), ["team6"])
    }))
  })
  default = {}
  validation {
    condition = var.contest_signals.rehearsal == null ? true : (
      can(regex("^[a-z0-9-]{1,32}$", var.contest_signals.rehearsal.tag)) &&
      can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.contest_signals.rehearsal.start_at)) &&
      can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.contest_signals.rehearsal.freeze_at)) &&
      length(var.contest_signals.rehearsal.teams) > 0 && alltrue([for t in var.contest_signals.rehearsal.teams : can(regex("^team[1-6]$", t))])
    )
    error_message = "予行は tag（英小文字・数字・-）・start_at・freeze_at（UTC …Z）・teams（team1〜6）"
  }
}

locals {
  cs_name          = "tp-contest-signals"
  cs_count         = var.contest_signals.on ? 1 : 0
  cs_rehearsal     = var.contest_signals.rehearsal
  cs_general_param = "/travel-pulse/ops/teams-webhook-general"
  cs_ops_param     = "/travel-pulse/ops/teams-webhook"  # watch-teams.tf の teams_param_name と同じ
  cs_roster_param  = "/travel-pulse/ops/contest-roster" # 名簿（「ユーザー名 teamN」。人が置く SecureString。Terraform は値を読まない）
  cs_read_params   = [for n in [local.cs_general_param, local.cs_ops_param, local.cs_roster_param] : "${local.cs_param_arn}${n}"]
  cs_team_size     = 2  # 各チームの人数（docs/sso-runbook.md「チームごとに2人」。名簿の人数と突き合わせる）
  cs_token_min     = 10 # アプリのログインのトークンの持ち時間（分）＝infra/modules/app-env/cognito.tf の web。ずれは ops/test/contest-signals-test.mjs が見る
  cs_param_arn     = "arn:aws:ssm:ap-northeast-1:${local.ops_account}:parameter"
  cs_marker_prefix = "/travel-pulse/ops/contest-signals"
  # 予定は参加者の許可セットの UTC を基準に作り、日程正本の競技終了と照合する。
  # Lambda は参加者の許可セットを正本の開始・3夜・最終締め切りと照合する。
  cs_schedule_raw = file("${path.module}/../../ops/contest/schedule.json")
  cs_schedule     = jsondecode(local.cs_schedule_raw)
  # 日程正本は全Lambdaで同一。参加者のいる組だけをIdentity Centerに照合する。
  execution_teams = sort([for team in local.cs_schedule.teamRoster : team.id if team.executionEnabled])
  ranking_teams   = sort([for team in local.cs_schedule.teamRoster : team.id if team.rankingEligible])
  reference_teams = sort(tolist(setsubtract(local.execution_teams, local.ranking_teams)))
  roster_valid = (
    length(local.cs_schedule.teamRoster) == 6 &&
    length(distinct(local.execution_teams)) == 6 &&
    length(local.ranking_teams) == 5 &&
    local.reference_teams == tolist(["team6"]) &&
    alltrue([for t in local.cs_schedule.teamRoster :
    can(regex("^team[1-6]$", t.id)) && t.executionEnabled == true && t.rankingEligible == (t.id != "team6")])
  )
  cs_permset      = jsondecode(file("${path.module}/../../ops/policy/participant-permset.json"))
  cs_start_at     = try([for s in local.cs_permset.Statement : s.Condition.DateLessThan["aws:CurrentTime"] if try(s.Sid, "") == "DenyAllBeforeContestStart"][0], "")
  cs_freeze_at    = try([for s in local.cs_permset.Statement : s.Condition.DateGreaterThanEquals["aws:CurrentTime"] if try(s.Sid, "") == "DenyAllAfterContestEnd"][0], "")
  cs_start_offset = [0, 2, 5, 10, 15]        # 分。NG を運営の部屋へ出すのは最初（0）と最後（15）だけ
  cs_end_offset   = [12, 15, 20, 25, 30, 35] # 分。最初はトークンの持ち時間（10分）＋ゆとり2分の後。NG を運営の部屋へ出すのは最後（35）だけ
  cs_watch_after  = { start = 20, end = 40 } # 分。送信印の見張り（09:20・03:40）
  cs_accounts     = { for r in local.envs_rows : r[0] => r[1] if length(r) >= 2 && can(regex("^team[1-6]$", r[0])) }

  # 予定ごとの呼び出しの中身。本番は kind・mode・final だけ（対象・時刻・許可セットは Lambda の設定で固定。呼び出しからは変えられない）
  cs_base_start = local.cs_rehearsal == null ? local.cs_start_at : local.cs_rehearsal.start_at
  # freeze_at は既存の証跡照合に使い、終了の合図は競技終了時刻以降に送る。
  cs_base_end = local.cs_rehearsal == null ? timeadd(local.cs_freeze_at, "3h") : local.cs_rehearsal.freeze_at
  # 本番と予行で項目が違うので JSON の文字列で選ぶ（Terraform の条件式は両側の型がそろわないと書けない）
  cs_extra = jsondecode(local.cs_rehearsal == null ? jsonencode({ mode = "prod" }) : jsonencode({ mode = "rehearsal", tag = local.cs_rehearsal.tag, freezeAt = local.cs_rehearsal.freeze_at, teams = local.cs_rehearsal.teams }))
  # 開始の 0 分の予定は名前を "start" のまま（反映済みの予定を置き換えない）
  cs_all_schedules = merge(
    { for m in local.cs_start_offset : (m == 0 ? "start" : format("start-%02d", m)) => {
      at    = timeadd(local.cs_base_start, "${m}m")
      input = jsonencode(merge(local.cs_extra, { kind = "start", source = "schedule", first = m == min(local.cs_start_offset...), final = m == max(local.cs_start_offset...) }))
    } },
    { for m in local.cs_end_offset : format("end-%02d", m) => {
      at    = timeadd(local.cs_base_end, "${m}m")
      input = jsonencode(merge(local.cs_extra, { kind = "end", source = "schedule", first = false, final = m == max(local.cs_end_offset...) }))
    } },
    { for k, m in local.cs_watch_after : "watch-${k}" => {
      at    = timeadd(k == "start" ? local.cs_base_start : local.cs_base_end, "${m}m")
      input = jsonencode(merge(local.cs_extra, { kind = k, source = "schedule", watchdog = true }))
    } }
  )
  cs_schedules = { for k, v in local.cs_all_schedules : k => v if var.contest_signals.on }
}

data "archive_file" "contest_signals" {
  count            = local.cs_count
  type             = "zip"
  output_path      = "${path.module}/.terraform/contest-signals.zip"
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
    content  = file("${path.module}/files/contest-signals.mjs")
    filename = "contest-signals.mjs"
  }
  # カードの形は見張りの中継と同じ部品を使う（書き写さない）
  source {
    content  = file("${path.module}/files/teams-relay.mjs")
    filename = "teams-relay.mjs"
  }
  # 許可セットの時刻つきの拒否の決まり（ops/lib/freeze.cjs と同じもの。書き写さない）
  source {
    content  = file("${path.module}/files/permset-times.cjs")
    filename = "permset-times.cjs"
  }
}

resource "aws_cloudwatch_log_group" "contest_signals" {
  count             = local.cs_count
  name              = "/aws/lambda/${local.cs_name}"
  retention_in_days = 30
}

resource "aws_iam_role" "contest_signals" {
  count = local.cs_count
  name  = local.cs_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

# 最小の権限：Identity Center・グループ・ユーザー・組織は読むだけ（作る・変える・反映する・消すは無い）。webhook 2つと名簿のパラメータを読むだけ（復号は SSM 経由でその3つだけ）。
# 書けるのは合図の印（/travel-pulse/ops/contest-signals/ の下のパラメータ）と自分のログと、見張りの SNS への警報だけ。S3 は見張りの記録のうち凍結の記録とアプリの様子を読むだけ
resource "aws_iam_role_policy" "contest_signals" {
  count = local.cs_count
  name  = "contest-signals"
  role  = aws_iam_role.contest_signals[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ReadIdentityCenter"
        Effect = "Allow"
        Action = [
          "sso:ListInstances", "sso:ListPermissionSets", "sso:DescribePermissionSet", "sso:GetInlinePolicyForPermissionSet",
          "sso:ListAccountAssignments", "sso:ListAccountsForProvisionedPermissionSet",
          "identitystore:GetGroupId", "identitystore:ListGroupMemberships", "identitystore:DescribeUser", "organizations:DescribeOrganization",
        ]
        Resource = "*"
      },
      {
        Sid      = "ReadWebhookAndRosterParams"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = local.cs_read_params
      },
      {
        Sid      = "DecryptViaSsmOnly"
        Effect   = "Allow"
        Action   = "kms:Decrypt"
        Resource = "arn:aws:kms:ap-northeast-1:${local.ops_account}:key/*"
        Condition = {
          StringEquals = {
            "kms:ViaService"                      = "ssm.ap-northeast-1.amazonaws.com"
            "kms:EncryptionContext:PARAMETER_ARN" = local.cs_read_params
          }
        }
      },
      {
        Sid      = "SignalMarkers"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:PutParameter", "ssm:DeleteParameter"]
        Resource = "${local.cs_param_arn}${local.cs_marker_prefix}/*"
      },
      {
        Sid      = "ReadWatchRecords"
        Effect   = "Allow"
        Action   = "s3:GetObject"
        Resource = flatten([for t in sort(keys(local.cs_accounts)) : ["${aws_s3_bucket.watch.arn}/${t}/freeze-logins/*", "${aws_s3_bucket.watch.arn}/${t}/runs/*"]])
      },
      {
        Sid       = "ListWatchRuns"
        Effect    = "Allow"
        Action    = "s3:ListBucket"
        Resource  = aws_s3_bucket.watch.arn
        Condition = { StringLike = { "s3:prefix" = [for t in sort(keys(local.cs_accounts)) : "${t}/runs/*"] } }
      },
      {
        Sid      = "AlertWatchTopic" # 送信印の見張りの警報（9:20・0:40）
        Effect   = "Allow"
        Action   = "sns:Publish"
        Resource = aws_sns_topic.watch.arn
      },
      {
        Sid      = "OwnLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.contest_signals[0].arn}:*"
      },
    ]
  })
}

resource "aws_lambda_function" "contest_signals" {
  count            = local.cs_count
  function_name    = local.cs_name
  description      = "開始・終了の合図を確かめてから Teams の一般へ（docs/contest-signals.md）"
  role             = aws_iam_role.contest_signals[0].arn
  runtime          = "nodejs22.x"
  handler          = "contest-signals.handler"
  filename         = data.archive_file.contest_signals[0].output_path
  source_code_hash = data.archive_file.contest_signals[0].output_base64sha256
  memory_size      = 256
  timeout          = 120
  # 同時の呼び出し（予定と手）は印（上書きしない作成）で1回に絞る。予約の同時実行数は付けない（アカウントの上限が小さいと反映で失敗するため）
  environment {
    variables = {
      GENERAL_PARAM            = local.cs_general_param # パラメータの名前だけ（値＝URL は渡さない）
      OPS_PARAM                = local.cs_ops_param
      ROSTER_PARAM             = local.cs_roster_param
      TEAM_SIZE                = tostring(local.cs_team_size)
      APP_TOKEN_MIN            = tostring(local.cs_token_min)
      ALERT_TOPIC_ARN          = aws_sns_topic.watch.arn
      MARKER_PREFIX            = local.cs_marker_prefix
      BUCKET                   = aws_s3_bucket.watch.bucket
      OPS_ACCOUNT              = local.ops_account
      TEAM_ACCOUNTS            = jsonencode(local.cs_accounts)
      CONTEST_TEAMS            = join(",", local.ranking_teams)
      PERMISSION_SET           = "tp-participant"
      REHEARSAL_PERMISSION_SET = "tp-participant-rehearsal" # ops/sso.sh の予行の許可セット
      CONTEST_SCHEDULE         = jsonencode(local.cs_schedule)
      FREEZE_AT                = local.cs_freeze_at
      START_AT                 = local.cs_start_at
    }
  }
  depends_on = [aws_cloudwatch_log_group.contest_signals, aws_iam_role_policy.contest_signals]
  lifecycle {
    precondition {
      condition     = try(timecmp(timeadd(local.cs_freeze_at, "3h"), local.cs_schedule.contestEnd) == 0, false)
      error_message = "参加者操作終了から3時間後が ops/contest/schedule.json の競技終了と一致しない"
    }
    precondition {
      condition     = local.roster_valid && length(distinct(values(local.cs_accounts))) == length(local.execution_teams) && alltrue([for t in local.execution_teams : can(regex("^[0-9]{12}$", lookup(local.cs_accounts, t, ""))) && lookup(local.cs_accounts, t, "") != local.ops_account])
      error_message = "実行6組の構成が不正、またはチーム別のアカウントになっていない（ops/envs.conf）"
    }
    precondition {
      condition     = min(local.cs_end_offset...) >= local.cs_token_min + 2
      error_message = "終了の最初の確かめ（cs_end_offset）がログインのトークンの持ち時間＋2分より早い"
    }
    precondition {
      condition     = local.cs_rehearsal == null ? true : local.cs_rehearsal.freeze_at != local.cs_freeze_at
      error_message = "予行の freeze_at が本番の締め切りと同じ（予行の許可セットの時刻を使う）"
    }
    precondition {
      condition     = local.cs_rehearsal == null ? true : alltrue([for t in local.cs_rehearsal.teams : contains(keys(local.cs_accounts), t)])
      error_message = "予行の teams に ops/envs.conf に無いチームがある"
    }
  }
}

# Scheduler からの呼び出しは非同期。思わぬ失敗（例外）は1回だけやり直す（印があるので一般へ二重には出ない）。それでも失敗なら下の監視
resource "aws_lambda_function_event_invoke_config" "contest_signals" {
  count                        = local.cs_count
  function_name                = aws_lambda_function.contest_signals[0].function_name
  maximum_retry_attempts       = 1
  maximum_event_age_in_seconds = 600
}

# Scheduler が Lambda を呼ぶための役割（呼べるのはこの関数だけ）
resource "aws_iam_role" "contest_signals_scheduler" {
  count = local.cs_count
  name  = "${local.cs_name}-scheduler"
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

resource "aws_iam_role_policy" "contest_signals_scheduler" {
  count = local.cs_count
  name  = "invoke-contest-signals"
  role  = aws_iam_role.contest_signals_scheduler[0].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.contest_signals[0].arn }]
  })
}

# 一度きりの予定（at）。時刻は UTC で書く。済んだ後も消さずに残す（何がいつ呼ばれたかを後から見られる）
resource "aws_scheduler_schedule" "contest_signals" {
  for_each                     = local.cs_schedules
  name                         = "${local.cs_name}-${each.key}"
  description                  = "合図（docs/contest-signals.md）${each.key}"
  schedule_expression          = "at(${formatdate("YYYY-MM-DD'T'hh:mm:ss", each.value.at)})"
  schedule_expression_timezone = "UTC"
  action_after_completion      = "NONE"
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_lambda_function.contest_signals[0].arn
    role_arn = aws_iam_role.contest_signals_scheduler[0].arn
    input    = each.value.input
    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 300
    }
  }
}

# 合図の道具の失敗（運営の部屋へも送れない・印を読めない 等）を見えるようにする。通知先は見張りの SNS（メール・中継があればそこへ）
resource "aws_cloudwatch_metric_alarm" "contest_signals_errors" {
  count               = local.cs_count
  alarm_name          = "${local.cs_name}-errors"
  alarm_description   = "開始・終了の合図の道具が失敗した（ログ /aws/lambda/${local.cs_name}。docs/contest-signals.md）"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.contest_signals[0].function_name }
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.watch.arn]
}

output "contest_signals" {
  value = var.contest_signals.on ? {
    function  = aws_lambda_function.contest_signals[0].function_name
    mode      = local.cs_rehearsal == null ? "prod" : "rehearsal ${local.cs_rehearsal.tag}"
    schedules = { for k, v in local.cs_schedules : k => v.at }
  } : null
}
