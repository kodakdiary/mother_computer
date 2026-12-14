# faults.tf の組み立ての試験（偽物の AWS＝mock_provider。AWS に触らない・0円）。
#   cd infra/modules/app-env && terraform init -backend=false && terraform test
# CI の plan は既定（全部 off）でしか動かないので、on の組み合わせの組み立ての誤り（型の食い違い等）はここで止める。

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
  # 形の検査がある値（ARN・プール ID）と、作った後にだけ入る値（DB のパスワードの置き場）
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/mock" }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:loadbalancer/app/mock/0123456789abcdef" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-northeast-1:111111111111:targetgroup/mock/0123456789abcdef" }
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
}

variables {
  name          = "tp-test"
  vpc_cidr      = "10.99.0.0/16"
  allowed_cidrs = ["203.0.113.1/32"]
  image_tag     = "abc1234"
  image_repos = {
    api = "111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api"
    web = "111111111111.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/web"
  }
}

run "reference_has_the_same_contest_window" {
  command = plan
  variables {
    name = "tp-team6"
  }
  assert {
    condition = (
      length(local.edge_execution_names) == 6 &&
      local.edge_contest_times.start == "2026-12-14T09:00:00+09:00" &&
      local.edge_contest_times.end == "2026-12-18T00:00:00+09:00" &&
      length(local.edge_contest_times.nightLocks) == 3 &&
      local.edge_contest_times.nightLocks[2].end == "2026-12-17T03:00:00+09:00"
    )
    error_message = "通常の参考環境にも日程正本の開始・夜間・最終終了が必要です。"
  }
}

run "off_is_plain" {
  command = apply
  assert {
    condition     = local.edge_contest_times == null
    error_message = "実行6環境以外には競技時間を適用しません。"
  }
  assert {
    condition     = length(jsondecode(aws_ecs_task_definition.api.container_definitions)) == 1 && length(jsondecode(aws_ecs_task_definition.worker.container_definitions)) == 1
    error_message = "off なのに同居コンテナがある"
  }
  assert {
    condition     = !contains(keys(jsondecode(aws_ecs_task_definition.api.container_definitions)[0]), "cpu")
    error_message = "off なのにアプリのコンテナに cpu が付いた（今の定義と変わる）"
  }
  assert {
    condition     = output.faults_summary == "" && length(aws_eip.spare) == 0
    error_message = "off なのに仕掛けがある"
  }
}

run "all_on" {
  command = apply
  variables {
    fault_helper_tag = "a9a4445"
    faults = {
      cpu_steal   = 70, worker_slow = 50, db_delay = 30, cache_delay = 10, db_maxconn = 25,
      queue_retry = true, alb_strict = true, no_watch = true, waste = true
    }
  }
  # アプリが先頭（運営の道具は containerDefinitions[0] を読む）・CPU の取り分の合計はタスクの 256
  assert {
    condition = (
      [for c in jsondecode(aws_ecs_task_definition.api.container_definitions) : c.name] == ["api", "proxy", "agent"] &&
      sum([for c in jsondecode(aws_ecs_task_definition.api.container_definitions) : c.cpu]) == 256 &&
      jsondecode(aws_ecs_task_definition.api.container_definitions)[2].cpu == 179 &&
      jsondecode(aws_ecs_task_definition.api.container_definitions)[1].cpu == 64
    )
    error_message = "API のコンテナの並び・CPU の配分が違う"
  }
  assert {
    condition = (
      [for c in jsondecode(aws_ecs_task_definition.worker.container_definitions) : c.name] == ["worker", "proxy", "agent"] &&
      sum([for c in jsondecode(aws_ecs_task_definition.worker.container_definitions) : c.cpu]) == 256
    )
    error_message = "worker のコンテナの並び・CPU の配分が違う"
  }
  # アプリは中継へつなぐ（DB の証明書の指定は外す）
  assert {
    condition = (
      contains([for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : "${e.name}=${e.value}"], "DB_HOST=127.0.0.1") &&
      contains([for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : "${e.name}=${e.value}"], "REDIS_URL=redis://127.0.0.1:16379") &&
      !contains([for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name], "DB_SSL_ROOT_CERT")
    )
    error_message = "アプリの接続先が中継になっていない"
  }
  assert {
    condition     = length(aws_eip.spare) == 1 && length(aws_ebs_volume.spare) == 1 && aws_ebs_volume.spare[0].size == 100
    error_message = "無駄な資源が無い"
  }
  assert {
    condition     = aws_appautoscaling_target.api[0].max_capacity == var.api_max_count
    error_message = "仕掛けで自動増減の上限が変わった（台数は仕掛けではなく規定値 api_max_count で決める。12/10）"
  }
  assert {
    condition     = aws_sqs_queue.events.visibility_timeout_seconds == 5 && alltrue([for g in aws_cloudwatch_log_group.this : g.retention_in_days == 1])
    error_message = "キュー・ログの保存の仕掛けが効いていない"
  }
}

run "relay_only" {
  command = apply
  variables {
    fault_helper_tag = "a9a4445"
    faults           = { db_delay = 30 }
  }
  assert {
    condition     = [for c in jsondecode(aws_ecs_task_definition.api.container_definitions) : c.name] == ["api", "proxy"] && sum([for c in jsondecode(aws_ecs_task_definition.api.container_definitions) : c.cpu]) == 256
    error_message = "中継だけのときの並び・配分が違う"
  }
  # 運営の使い捨てタスク（ops/lib/onetask.sh）は、中継の設定（PG_HOST・PG_PORT・PG_CA）から DB の直の接続先を作る（12/10 レビュー⑫）
  assert {
    condition = length(setsubtract(["PG_HOST", "PG_PORT", "PG_CA"], [for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[1].environment : e.name])) == 0 && alltrue([
      for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[1].environment : e.value == "/app/rds-ca.pem" if e.name == "PG_CA"
    ])
    error_message = "中継に DB の直の接続先（PG_HOST・PG_PORT・PG_CA）が無い（運営の初期化・期間をずらす道具が DB につなげない）"
  }
}

# 規定値（12/10）：チームは api_count＝api_max_count＝1。仕掛けの有無にかかわらず自動で増えない
run "team_fixed_count" {
  command = apply
  variables {
    api_count     = 1
    api_max_count = 1
    faults        = { queue_retry = true }
  }
  assert {
    condition     = aws_appautoscaling_target.api[0].min_capacity == 1 && aws_appautoscaling_target.api[0].max_capacity == 1 && aws_ecs_service.api.desired_count == 1
    error_message = "チームの台数が1に固定されていない"
  }
}

# pin_count は廃止（項目は前の設定の引き継ぎのために残す。false は通り、true は止まる）
run "pin_count_false_is_harmless" {
  command = plan
  variables {
    faults = { pin_count = false }
  }
  assert {
    condition     = output.faults_summary == ""
    error_message = "pin_count = false で仕掛けが出た"
  }
}

run "pin_count_retired" {
  command = plan
  variables {
    faults = { pin_count = true }
  }
  expect_failures = [var.faults]
}

run "steal_only" {
  command = apply
  variables {
    fault_helper_tag = "a9a4445"
    faults           = { cpu_steal = 50 }
  }
  assert {
    condition     = [for c in jsondecode(aws_ecs_task_definition.api.container_definitions) : c.name] == ["api", "agent"] && length(jsondecode(aws_ecs_task_definition.worker.container_definitions)) == 1
    error_message = "CPU だけのときの並びが違う（worker に付いた）"
  }
}

run "helper_tag_required" {
  command = plan
  variables {
    faults = { cpu_steal = 50 }
  }
  expect_failures = [var.faults]
}

# 大会の決めた値（12/11 CPU30＋DB150＋キャッシュ10、12/12 朝 waste・no_watch を足す。docs/decisions-log.md）で組み立てた faults_summary が、
# 照合の正本 ops/contest/faults-expected.conf の team1〜5 の行と同じか（書式のずれで、入れても NG・入れ忘れても OK になるのを止める）
run "contest_decided" {
  command = plan
  variables {
    fault_helper_tag = "a9a4445"
    faults           = { cpu_steal = 30, db_delay = 150, cache_delay = 10, waste = true, no_watch = true }
  }
  assert {
    condition     = output.faults_summary == "api_cpu=30%,db=150ms,cache=10ms,no_watch,waste,helper=a9a4445"
    error_message = "決めた値の faults_summary の書式が変わった（ops/contest/faults-expected.conf と ops/test/contest-status-test.sh も直す）"
  }
  assert {
    condition = (
      length(distinct([for t in jsondecode(file("../../../ops/contest/schedule.json")).teamRoster : t.id if t.executionEnabled])) == 6 &&
      sort([for t in jsondecode(file("../../../ops/contest/schedule.json")).teamRoster : "${t.id} ${output.faults_summary}" if t.executionEnabled]) ==
      sort([for line in split("\n", file("../../../ops/contest/faults-expected.conf")) : trimspace(split("#", line)[0]) if trimspace(split("#", line)[0]) != ""])
    )
    error_message = "本番実行6組の名簿・決定済みの faults_summary と ops/contest/faults-expected.conf の行が一致しません。"
  }
}
