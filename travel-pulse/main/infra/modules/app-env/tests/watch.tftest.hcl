# watch.tf（運営の見張り）の組み立ての試験（偽物の AWS＝mock_provider。AWS に触らない・0円）。
#   cd infra/modules/app-env && terraform init -backend=false && terraform test
# CI の plan は既定（off）でしか動かないので、on のときの組み立て・期間の変換・入力の検査はここで止める。

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["ap-northeast-1a", "ap-northeast-1c", "ap-northeast-1d"] }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-northeast-1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/mock" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:loadbalancer/app/mock/0123456789abcdef", arn_suffix = "app/mock/0123456789abcdef" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:targetgroup/mock/0123456789abcdef", arn_suffix = "targetgroup/mock/0123456789abcdef" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:listener/app/mock/0123456789abcdef/0123456789abcdef" }
  }
  mock_resource "aws_cognito_user_pool" {
    defaults = { id = "ap-northeast-1_mock" }
  }
  mock_resource "aws_db_instance" {
    defaults = { master_user_secret = [{ secret_arn = "arn:aws:secretsmanager:ap-northeast-1:111111111111:secret:mock", kms_key_id = "", secret_status = "active" }] }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:ap-northeast-1:111111111111:cluster/mock" }
  }
  mock_resource "aws_cloudfront_key_value_store" {
    defaults = { arn = "arn:aws:cloudfront::111111111111:key-value-store/mock" }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::111111111111:function/mock" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:ap-northeast-1:111111111111:task-definition/mock:1", arn_without_revision = "arn:aws:ecs:ap-northeast-1:111111111111:task-definition/mock" }
  }
}

variables {
  name          = "tp-team6"
  vpc_cidr      = "10.16.0.0/16"
  allowed_cidrs = ["203.0.113.1/32"]
  image_tag     = "abc1234"
  image_repos = {
    api   = "481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api"
    web   = "481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/web"
    watch = "481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/watch"
  }
  watch_ops_account = "481116707014"
}

run "off_is_plain" {
  command = apply
  assert {
    condition = (
      length(aws_scheduler_schedule.watch) == 0 && length(aws_ecs_task_definition.watch) == 0 && length(aws_ecs_cluster.watch) == 0 &&
      length(aws_security_group.watch) == 0 && length(aws_vpc_security_group_ingress_rule.alb_from_watch) == 0 &&
      length(aws_vpc_security_group_ingress_rule.data_from_watch) == 0 && length(aws_iam_role.watch) == 0 &&
      length(aws_cloudwatch_log_group.watch) == 0 && output.watch_summary == ""
    )
    error_message = "off なのに見張りの資源がある"
  }
}

run "on" {
  command = apply
  variables {
    watch = { on = true, tag = "a9a4445", start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00", thresholds = { slowP95Sec = 2.5 } }
  }
  # 終わりは UTC に直して渡す。始まりは渡さない（過去の始まりは更新で拒まれうる。タスクが自分で確かめる）
  assert {
    condition     = aws_scheduler_schedule.watch[0].start_date == null && aws_scheduler_schedule.watch[0].end_date == "2026-12-18T03:00:00Z"
    error_message = "期間の渡し方が違う（始まりは渡さない・終わりは UTC）"
  }
  assert {
    condition = (
      aws_scheduler_schedule.watch[0].name == "tp-team6-ops-watch" && aws_scheduler_schedule.watch[0].schedule_expression == "rate(5 minutes)" &&
      aws_ecs_task_definition.watch[0].family == "tp-team6-ops-watch" && aws_ecs_cluster.watch[0].name == "tp-team6-ops-watch" &&
      aws_iam_role.watch[0].name == "tp-team6-ops-watch" && aws_cloudwatch_log_group.watch[0].name == "/tp-team6/ops-watch" &&
      aws_security_group.watch[0].name == "tp-team6-ops-watch"
    )
    error_message = "名前の約束（tp-<環境>-ops-watch。参加者の拒否の資源の形）と違う"
  }
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].image == "481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/watch:a9a4445" &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_ENV=team6") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_BUCKET=travel-pulse-watch-481116707014") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_TOPIC_ARN=arn:aws:sns:ap-northeast-1:481116707014:tp-ops-watch") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_THRESHOLDS={\"slowP95Sec\":2.5}") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_WRITES=0") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_SALE_START=2026-12-16T21:00:00+09:00") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_SALE_END=2026-12-18T00:00:00+09:00") &&
      !contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : e.name], "WATCH_EDGE_HEADER")
    )
    error_message = "見張りのタスク定義の中身が違う"
  }
  # 通り道：ALB（80。お客様と同じ入口）と DB（5432）だけ。アプリのタスクへ直接は入らない。アプリの定義・台数は変えない
  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.alb_from_watch[0].from_port == 80 && aws_vpc_security_group_ingress_rule.alb_from_watch[0].security_group_id == aws_security_group.alb.id &&
      aws_vpc_security_group_ingress_rule.data_from_watch[0].from_port == 5432
    )
    error_message = "見張りの通り道が違う"
  }
  assert {
    condition     = length(jsondecode(aws_ecs_task_definition.api.container_definitions)) == 1 && aws_ecs_task_definition.api.cpu == "256"
    error_message = "見張りを on にしたらアプリの定義が変わった"
  }
  # 12/12：仕掛け waste の資源を見る・ログの保存期間を読む権限は読むだけ（EC2・ロググループへの操作は Describe だけ）
  assert {
    condition = (
      toset(one([for s in jsondecode(aws_iam_role_policy.watch[0].policy).Statement : s.Action if s.Sid == "WasteCheck"])) == toset(["ec2:DescribeAddresses", "ec2:DescribeVolumes", "ec2:DescribeSnapshots"]) &&
      toset(one([for s in jsondecode(aws_iam_role_policy.watch[0].policy).Statement : s.Action if s.Sid == "AppLogsRetention"])) == toset(["logs:DescribeLogGroups"]) &&
      alltrue([for a in flatten([for s in jsondecode(aws_iam_role_policy.watch[0].policy).Statement : s.Action]) : startswith(a, "ec2:Describe") if startswith(a, "ec2:")])
    )
    error_message = "見張りの EC2・ロググループの権限が読むだけ（Describe）でない"
  }
  assert {
    condition     = output.watch_summary == "on,2026-12-14T09:00:00+09:00~2026-12-18T12:00:00+09:00,tag=a9a4445,thresholds={\"slowP95Sec\":2.5},sale=2026-12-16T21:00:00+09:00~2026-12-18T00:00:00+09:00"
    error_message = "要約が違う"
  }
}

# 書き込み（口コミ・施設からの連絡）は別に on にする。要約にも出る（ops/teams.sh が計画の前後で気づく）
run "writes_on" {
  command = apply
  variables {
    watch = { on = true, tag = "a9a4445", start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00", writes = true }
  }
  assert {
    condition     = contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_WRITES=1")
    error_message = "書き込みを on にしたのにタスクに渡っていない"
  }
  assert {
    condition     = output.watch_summary == "on,2026-12-14T09:00:00+09:00~2026-12-18T12:00:00+09:00,tag=a9a4445,sale=2026-12-16T21:00:00+09:00~2026-12-18T00:00:00+09:00,writes"
    error_message = "要約に書き込みが出ていない"
  }
}

run "utc_and_negative_offset" {
  command = plan
  variables {
    watch = { on = true, tag = "a9a4445", start = "2026-12-14T00:00:00Z", end = "2026-12-17T22:30:00-05:00" }
  }
  assert {
    condition     = aws_scheduler_schedule.watch[0].end_date == "2026-12-18T03:30:00Z"
    error_message = "UTC・負の時差の期間の直し方が違う"
  }
}

# 入口のパスワードの環境では、ALB が求める CloudFront の印のヘッダを渡す（お客様と同じ入口を通るため）
run "edge_header" {
  command = apply
  variables {
    edge_auth = true
    watch     = { on = true, tag = "a9a4445", start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00" }
  }
  assert {
    condition     = length([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : e if e.name == "WATCH_EDGE_HEADER" && startswith(e.value, "x-tp-edge:")]) == 1
    error_message = "入口のパスワードの環境で印のヘッダを渡していない"
  }
  assert {
    condition = (
      var.name == "tp-team6" &&
      local.edge_contest_times != null &&
      strcontains(aws_cloudfront_function.edge[0].code, "const contest = ${jsonencode(local.edge_contest_times)};") &&
      local.edge_contest_times.start == local.edge_contest_schedule.participantStart &&
      local.edge_contest_times.end == local.edge_contest_schedule.participantEnd &&
      length(local.edge_contest_times.nightLocks) == 3 &&
      alltrue([for i, lock in local.edge_contest_times.nightLocks :
        lock.start == "${local.edge_contest_schedule.nights[i]}T00:00:00+09:00" &&
      lock.end == "${local.edge_contest_schedule.nights[i]}T03:00:00+09:00"])
    )
    error_message = "通常の Team06 に開始前、3夜の停止、最終締切の制限が組み込まれていません。"
  }
}

run "edge_participant_hours" {
  command = plan
  variables {
    name      = "tp-team1"
    edge_auth = true
  }
  assert {
    condition     = local.edge_contest_times != null && length(local.edge_contest_times.nightLocks) == 3
    error_message = "参加組の時間制限が外れています。"
  }
}

run "edge_master_outside_contest" {
  command = plan
  variables {
    name      = "tp-master"
    edge_auth = true
  }
  assert {
    condition     = local.edge_contest_times == null
    error_message = "master に大会の時間制限を適用できません。"
  }
}

# 大会後の判定用：正しいセールの期間を変えられる（順番が逆なら止める）
run "sale_window" {
  command = plan
  variables {
    watch = { on = true, tag = "a9a4445", start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00", sale_start = "2026-12-18T00:00:00+09:00", sale_end = "2026-12-16T21:00:00+09:00" }
  }
  expect_failures = [var.watch]
}

run "tag_required" {
  command = plan
  variables {
    watch = { on = true, start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00" }
  }
  expect_failures = [var.watch]
}

run "period_order" {
  command = plan
  variables {
    watch = { on = true, tag = "a9a4445", start = "2026-12-18T12:00:00+09:00", end = "2026-12-14T09:00:00+09:00" }
  }
  expect_failures = [var.watch]
}

run "period_format" {
  command = plan
  variables {
    watch = { on = true, tag = "a9a4445", start = "2026-12-14 09:00", end = "2026-12-18T12:00:00+09:00" }
  }
  expect_failures = [var.watch]
}

run "threshold_typo" {
  command = plan
  variables {
    watch = { on = false, thresholds = { slowP95 = 2 } }
  }
  expect_failures = [var.watch]
}

run "ops_account_required" {
  command = plan
  variables {
    watch_ops_account = ""
    watch             = { on = true, tag = "a9a4445", start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00" }
  }
  expect_failures = [var.watch_ops_account]
}
