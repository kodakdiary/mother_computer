# Teams への中継（watch-teams.tf）の組み立てを偽物の AWS（mock_provider）で：off なら何も作らない・on の形と権限の相手。AWS には触らない
mock_provider "aws" {
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-northeast-1:481116707014:tp-ops-watch" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:481116707014:log-group:/aws/lambda/tp-ops-watch-teams" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::481116707014:role/tp-ops-watch-teams" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:481116707014:function:tp-ops-watch-teams" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::travel-pulse-watch-481116707014" }
  }
}
run "off" {
  command = plan
  variables {
    watch_teams_relay = false
  }
  assert {
    condition     = length(aws_lambda_function.teams_relay) == 0 && length(aws_sns_topic_subscription.watch_teams) == 0
    error_message = "off なのに中継を作る（止めたいときに止まらない）"
  }
}
run "on" {
  command = apply
  variables {
    watch_teams_relay = true
  }
  assert {
    condition     = aws_lambda_function.teams_relay[0].runtime == "nodejs22.x" && aws_sns_topic_subscription.watch_teams[0].protocol == "lambda" && aws_cloudwatch_log_group.teams_relay[0].retention_in_days == 14
    error_message = "on の形が違う（実行環境・購読・ログの保存期間）"
  }
  assert {
    condition     = strcontains(aws_iam_role_policy.teams_relay[0].policy, "arn:aws:ssm:ap-northeast-1:481116707014:parameter/travel-pulse/ops/teams-webhook") && strcontains(aws_iam_role_policy.teams_relay[0].policy, "ssm.ap-northeast-1.amazonaws.com") && strcontains(aws_sns_topic_policy.watch.policy, "TeamsRelayAlarmPublish")
    error_message = "権限の相手が違う（パラメータ1つ・SSM 経由の復号・監視の通知の許可）"
  }
}

run "no_individual_team_mute" {
  command = plan
  assert {
    condition     = alltrue([for k in keys(aws_lambda_function.teams_relay[0].environment[0].variables) : !startswith(k, "MUTE_")])
    error_message = "運営基準の通知を抑止してはいけません"
  }
}
