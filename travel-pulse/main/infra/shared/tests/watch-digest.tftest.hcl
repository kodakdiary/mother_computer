# 運営の部屋への一覧表（watch-digest.tf）の組み立てを偽物の AWS（mock_provider）で：既定 off で何も作らない（中継の環境変数も前のまま）・
# on の形（時刻・最後の表・中継が要確認だけになる）と権限（S3 は読むだけ・その記録だけ／SSM は webhook 1つと要約の下だけ）。AWS には触らない
mock_provider "aws" {
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-northeast-1:481116707014:tp-ops-watch" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:481116707014:log-group:/aws/lambda/tp-ops-watch-digest" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::481116707014:role/tp-ops-watch-digest" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:481116707014:function:tp-ops-watch-digest" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::travel-pulse-watch-481116707014" }
  }
}

run "off_by_default" {
  command = plan
  assert {
    condition     = length(aws_lambda_function.watch_digest) == 0 && length(aws_scheduler_schedule.watch_digest) == 0 && length(aws_scheduler_schedule.watch_digest_final) == 0 && length(aws_iam_role_policy.watch_digest) == 0 && length(aws_cloudwatch_metric_alarm.watch_digest_errors) == 0
    error_message = "既定（off）なのに一覧表を作る（マージだけで計画が変わる）"
  }
  assert {
    condition     = !contains(keys(aws_lambda_function.teams_relay[0].environment[0].variables), "IMMEDIATE")
    error_message = "一覧表が off なのに中継の即時の通知を減らす（まとめる先が無いのに黙って減る）"
  }
}

run "on" {
  command = apply
  variables {
    watch_digest = { on = true }
  }
  assert {
    condition     = aws_lambda_function.watch_digest[0].runtime == "nodejs22.x" && aws_lambda_function.watch_digest[0].environment[0].variables.TEAMS == "team1,team2,team3,team4,team5,team6" && aws_lambda_function.watch_digest[0].environment[0].variables.REHEARSAL_TEAMS == "team6" && aws_lambda_function.watch_digest[0].environment[0].variables.WEBHOOK_PARAM == "/travel-pulse/ops/teams-webhook"
    error_message = "on の Lambda の形が違う（本番は実行6組・予行は team6・webhook はパラメータの名前だけ）"
  }
  assert {
    condition     = aws_scheduler_schedule.watch_digest[0].schedule_expression == "cron(0 0,9,12,15,18,21 * * ? *)" && aws_scheduler_schedule.watch_digest[0].schedule_expression_timezone == "Asia/Tokyo" && aws_scheduler_schedule.watch_digest[0].start_date == "2026-12-13T23:59:00Z" && aws_scheduler_schedule.watch_digest[0].end_date == "2026-12-17T12:30:00Z"
    error_message = "決まった時刻が違う（日本時間 0・9・12・15・18・21 時、12/14 09:00〜12/17 21:00）"
  }
  assert {
    condition     = aws_scheduler_schedule.watch_digest_final[0].schedule_expression == "at(2026-12-17T15:00:00)" && strcontains(aws_scheduler_schedule.watch_digest_final[0].target[0].input, "\"final\":true")
    error_message = "最後の表（12/18 00:00 JST）の予定が違う"
  }
  assert {
    condition     = aws_lambda_function.teams_relay[0].environment[0].variables.IMMEDIATE == "needs"
    error_message = "一覧表が on なのに中継が全部を即時に送る"
  }
  assert {
    condition = alltrue([
      strcontains(aws_iam_role_policy.watch_digest[0].policy, "\"s3:GetObject\""),
      !strcontains(aws_iam_role_policy.watch_digest[0].policy, "s3:PutObject"),
      !strcontains(aws_iam_role_policy.watch_digest[0].policy, "s3:*"),
      strcontains(aws_iam_role_policy.watch_digest[0].policy, "travel-pulse-watch-481116707014/team1/state.json"),
      strcontains(aws_iam_role_policy.watch_digest[0].policy, "travel-pulse-watch-481116707014/team6/runs/*"),
      strcontains(aws_iam_role_policy.watch_digest[0].policy, "travel-pulse-watch-481116707014/team1/waste.json"),
      strcontains(aws_iam_role_policy.watch_digest[0].policy, "travel-pulse-watch-481116707014/team6/pii/*"),
      strcontains(aws_iam_role_policy.watch_digest[0].policy, "\"team3/pii/*\""),
      !strcontains(aws_iam_role_policy.watch_digest[0].policy, "\"team3/*\""),
      !strcontains(aws_iam_role_policy.watch_digest[0].policy, "travel-pulse-watch-481116707014/team1/*"),
      !strcontains(aws_iam_role_policy.watch_digest[0].policy, "master/"),
      strcontains(aws_iam_role_policy.watch_digest[0].policy, "arn:aws:ssm:ap-northeast-1:481116707014:parameter/travel-pulse/ops/teams-webhook\""),
      strcontains(aws_iam_role_policy.watch_digest[0].policy, "arn:aws:ssm:ap-northeast-1:481116707014:parameter/travel-pulse/ops/watch-digest/*"),
      !strcontains(aws_iam_role_policy.watch_digest[0].policy, "teams-webhook-general"),
      strcontains(aws_sns_topic_policy.watch.policy, "WatchDigestAlarmPublish"),
    ])
    error_message = "権限の相手が違う（S3 は state.json・runs/・waste.json・pii/ を読むだけ・SSM は webhook 1つと要約の下だけ・監視の通知の許可）"
  }
}

run "on_pii_range" {
  command = plan
  variables {
    watch_digest = { on = true }
  }
  assert {
    condition     = aws_lambda_function.watch_digest[0].environment[0].variables.PII_FROM == "2026-12-14T09:00:00+09:00" && aws_lambda_function.watch_digest[0].environment[0].variables.PII_TO == "2026-12-18T00:00:00+09:00"
    error_message = "ログの個人情報の範囲が CONTEST_TIME.p3（12/14 9:00〜12/18 0:00）と違う"
  }
}

run "bad_pii_range" {
  command = plan
  variables {
    watch_digest = { on = true, pii_from = "2026-12-18T00:00:00+09:00", pii_to = "2026-12-14T09:00:00+09:00" }
  }
  expect_failures = [var.watch_digest]
}

run "on_immediate_all" {
  command = plan
  variables {
    watch_digest = { on = true, immediate = "all" }
  }
  assert {
    condition     = aws_lambda_function.teams_relay[0].environment[0].variables.IMMEDIATE == "all"
    error_message = "immediate = all で戻せない"
  }
}

run "bad_immediate" {
  command = plan
  variables {
    watch_digest = { on = true, immediate = "some" }
  }
  expect_failures = [var.watch_digest]
}
