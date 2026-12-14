# 開始・終了の合図（contest-signals.tf。docs/contest-signals.md）の組み立てを偽物の AWS（mock_provider）で：
# off なら何も作らない・on の予定の時刻と中身・最小の権限（Identity Center は読むだけ）・予行は一般へ送らない中身。AWS には触らない
mock_provider "aws" {
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-northeast-1:481116707014:tp-ops-watch" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:481116707014:log-group:/aws/lambda/tp-contest-signals" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::481116707014:role/tp-contest-signals" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:481116707014:function:tp-contest-signals" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::travel-pulse-watch-481116707014", bucket = "travel-pulse-watch-481116707014" }
  }
}

run "off" {
  command = apply # 偽物の AWS なので apply でも AWS に触らない（SNS の許可の文字列を見るため）
  assert {
    condition     = length(aws_lambda_function.contest_signals) == 0 && length(aws_scheduler_schedule.contest_signals) == 0 && length(aws_iam_role.contest_signals_scheduler) == 0 && length(aws_cloudwatch_metric_alarm.contest_signals_errors) == 0
    error_message = "off なのに合図の仕組みを作る（既定 off で計画が変わってしまう）"
  }
  assert {
    condition     = !strcontains(aws_sns_topic_policy.watch.policy, "ContestSignalsAlarmPublish")
    error_message = "off なのに SNS の許可が増える"
  }
}

run "on" {
  command = apply
  variables {
    contest_signals = { on = true }
  }
  assert {
    condition = (
      length(aws_scheduler_schedule.contest_signals) == 13 &&
      toset(keys(aws_scheduler_schedule.contest_signals)) == toset(["start", "start-02", "start-05", "start-10", "start-15", "end-12", "end-15", "end-20", "end-25", "end-30", "end-35", "watch-start", "watch-end"])
    )
    error_message = "予定は開始の確かめ5つ（0 分は名前 start のまま）・終了の確かめ6つ・送信印の見張り2つ"
  }
  assert {
    condition = (
      aws_scheduler_schedule.contest_signals["start"].schedule_expression == "at(2026-12-14T00:00:00)" &&
      aws_scheduler_schedule.contest_signals["start-02"].schedule_expression == "at(2026-12-14T00:02:00)" &&
      aws_scheduler_schedule.contest_signals["start-15"].schedule_expression == "at(2026-12-14T00:15:00)" &&
      aws_scheduler_schedule.contest_signals["end-12"].schedule_expression == "at(2026-12-17T18:12:00)" &&
      aws_scheduler_schedule.contest_signals["end-35"].schedule_expression == "at(2026-12-17T18:35:00)" &&
      aws_scheduler_schedule.contest_signals["watch-start"].schedule_expression == "at(2026-12-14T00:20:00)" &&
      aws_scheduler_schedule.contest_signals["watch-end"].schedule_expression == "at(2026-12-17T18:40:00)" &&
      alltrue([for s in aws_scheduler_schedule.contest_signals : s.schedule_expression_timezone == "UTC" && s.flexible_time_window[0].mode == "OFF"])
    )
    error_message = "予定の時刻が違う（開始 12/14 09:00〜09:15 JST・終了の確かめ 12/18 00:12〜00:35 JST・見張り 9:20・0:40）"
  }
  assert {
    condition = (
      jsondecode(aws_scheduler_schedule.contest_signals["start"].target[0].input) == { kind = "start", mode = "prod", source = "schedule", first = true, final = false } &&
      jsondecode(aws_scheduler_schedule.contest_signals["start-05"].target[0].input) == { kind = "start", mode = "prod", source = "schedule", first = false, final = false } &&
      jsondecode(aws_scheduler_schedule.contest_signals["start-15"].target[0].input) == { kind = "start", mode = "prod", source = "schedule", first = false, final = true } &&
      jsondecode(aws_scheduler_schedule.contest_signals["end-12"].target[0].input) == { kind = "end", mode = "prod", source = "schedule", first = false, final = false } &&
      jsondecode(aws_scheduler_schedule.contest_signals["end-35"].target[0].input).final == true &&
      jsondecode(aws_scheduler_schedule.contest_signals["watch-start"].target[0].input) == { kind = "start", mode = "prod", source = "schedule", watchdog = true } &&
      jsondecode(aws_scheduler_schedule.contest_signals["watch-end"].target[0].input) == { kind = "end", mode = "prod", source = "schedule", watchdog = true }
    )
    error_message = "本番の予定の中身が違う（本番は kind・mode・source・first・final か watchdog だけ。最初の回だけ first・最後の回だけ final）"
  }
  assert {
    condition = (
      aws_lambda_function.contest_signals[0].environment[0].variables.ROSTER_PARAM == "/travel-pulse/ops/contest-roster" &&
      aws_lambda_function.contest_signals[0].environment[0].variables.TEAM_SIZE == "2" &&
      aws_lambda_function.contest_signals[0].environment[0].variables.APP_TOKEN_MIN == "10" &&
      aws_lambda_function.contest_signals[0].environment[0].variables.ALERT_TOPIC_ARN == "arn:aws:sns:ap-northeast-1:481116707014:tp-ops-watch" &&
      strcontains(aws_iam_role_policy.contest_signals[0].policy, "parameter/travel-pulse/ops/contest-roster") &&
      strcontains(aws_iam_role_policy.contest_signals[0].policy, "identitystore:DescribeUser") &&
      length(regexall("\"sns:Publish\"", aws_iam_role_policy.contest_signals[0].policy)) == 1 &&
      strcontains(aws_iam_role_policy.contest_signals[0].policy, "tp-ops-watch")
    )
    error_message = "名簿・人数・トークンの持ち時間・警報の送り先の設定、または名簿を読む・ユーザーを読む・見張りの SNS へ送る権限が違う"
  }
  assert {
    condition = (
      aws_lambda_function.contest_signals[0].environment[0].variables.GENERAL_PARAM == "/travel-pulse/ops/teams-webhook-general" &&
      aws_lambda_function.contest_signals[0].environment[0].variables.OPS_PARAM == "/travel-pulse/ops/teams-webhook" &&
      aws_lambda_function.contest_signals[0].environment[0].variables.FREEZE_AT == "2026-12-17T15:00:00Z" &&
      aws_lambda_function.contest_signals[0].environment[0].variables.START_AT == "2026-12-14T00:00:00Z" &&
      aws_lambda_function.contest_signals[0].environment[0].variables.CONTEST_TEAMS == "team1,team2,team3,team4,team5" &&
      length(jsondecode(aws_lambda_function.contest_signals[0].environment[0].variables.CONTEST_SCHEDULE).teamRoster) == 6 &&
      jsondecode(aws_lambda_function.contest_signals[0].environment[0].variables.TEAM_ACCOUNTS).team3 == "496365232094"
    )
    error_message = "Lambda の設定が違う（送り先の名前・締め切り・開始〔許可セットの DenyAllBeforeContestStart から〕・対象・アカウント）"
  }
  # 最小の権限：Identity Center・グループは読むだけ。書けるのは印のパラメータだけ
  assert {
    condition = (
      length(regexall("\"(sso|identitystore|organizations):(Create|Put|Delete|Update|Provision|Attach|Detach|Tag|Untag)", aws_iam_role_policy.contest_signals[0].policy)) == 0 &&
      length(regexall("\"ssm:(PutParameter|DeleteParameter)\"", aws_iam_role_policy.contest_signals[0].policy)) == 2 &&
      strcontains(aws_iam_role_policy.contest_signals[0].policy, "parameter/travel-pulse/ops/contest-signals/*") &&
      !strcontains(aws_iam_role_policy.contest_signals[0].policy, "s3:PutObject") &&
      !strcontains(aws_iam_role_policy.contest_signals[0].policy, "lambda:") &&
      strcontains(aws_iam_role_policy.contest_signals[0].policy, "ssm.ap-northeast-1.amazonaws.com")
    )
    error_message = "権限が広い（Identity Center に書ける・印の外に書ける・S3 に書ける）"
  }
  assert {
    condition     = strcontains(aws_iam_role_policy.contest_signals_scheduler[0].policy, "lambda:InvokeFunction") && strcontains(aws_iam_role_policy.contest_signals_scheduler[0].policy, "function:tp-contest-signals") && strcontains(aws_sns_topic_policy.watch.policy, "ContestSignalsAlarmPublish")
    error_message = "Scheduler の役割はこの関数を呼ぶだけ・監視の通知の許可"
  }
}

run "rehearsal" {
  command = apply
  variables {
    contest_signals = { on = true, rehearsal = { tag = "r1212", start_at = "2026-12-12T03:00:00Z", freeze_at = "2026-12-12T05:30:00Z" } }
  }
  assert {
    condition = (
      aws_scheduler_schedule.contest_signals["start"].schedule_expression == "at(2026-12-12T03:00:00)" &&
      aws_scheduler_schedule.contest_signals["start-15"].schedule_expression == "at(2026-12-12T03:15:00)" &&
      aws_scheduler_schedule.contest_signals["end-12"].schedule_expression == "at(2026-12-12T05:42:00)" &&
      aws_scheduler_schedule.contest_signals["watch-end"].schedule_expression == "at(2026-12-12T06:10:00)" &&
      jsondecode(aws_scheduler_schedule.contest_signals["watch-start"].target[0].input).watchdog == true &&
      alltrue([for s in aws_scheduler_schedule.contest_signals : jsondecode(s.target[0].input).mode == "rehearsal" && jsondecode(s.target[0].input).teams == ["team6"] && jsondecode(s.target[0].input).tag == "r1212"])
    )
    error_message = "予行の予定（時刻の差し替え・mode=rehearsal・対象 team6）が違う"
  }
}

run "rehearsal_same_freeze_rejected" {
  command = plan
  variables {
    contest_signals = { on = true, rehearsal = { tag = "x", start_at = "2026-12-12T03:00:00Z", freeze_at = "2026-12-17T15:00:00Z" } }
  }
  expect_failures = [aws_lambda_function.contest_signals]
}
