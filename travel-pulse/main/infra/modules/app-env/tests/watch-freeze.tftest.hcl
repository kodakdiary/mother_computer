# watch-freeze.tf（締め切り後のアプリのログインの凍結。docs/watch.md 13.）の組み立ての試験（偽物の AWS＝mock_provider。AWS に触らない・0円）。
#   cd infra/modules/app-env && terraform init -backend=false && terraform test
# 時刻は ops/policy/participant-permset.json・ops/contest/schedule.json から読む（書き写さない）こと、役割の権限の形（自分のプールだけ・止める時刻から・4つの操作だけ）、
# 予行の上書きは team6 だけ、見張りの終わりが凍結の終わりより前なら止める、トークンの長さを確かめる。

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
    defaults = { id = "ap-northeast-1_mock", arn = "arn:aws:cognito-idp:ap-northeast-1:111111111111:userpool/ap-northeast-1_mock" }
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
  name          = "tp-team3"
  vpc_cidr      = "10.13.0.0/16"
  allowed_cidrs = ["203.0.113.1/32"]
  image_tag     = "abc1234"
  image_repos = {
    api   = "481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api"
    web   = "481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/web"
    watch = "481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/watch"
  }
  watch_ops_account = "481116707014"
  watch             = { on = true, tag = "a9a4445", start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00" }
}

# 既定：締め切り（参加者の許可セットの DenyAllAfterContestEnd と同じ時刻）から、最後の夜の終わり（schedule.json）まで
run "default_times_from_one_place" {
  command = apply
  assert {
    condition = (
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_FREEZE=on") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_FREEZE_FROM=2026-12-17T15:00:00Z") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_FREEZE_UNTIL=2026-12-18T03:00:00+09:00") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_FREEZE_POOL=ap-northeast-1_mock")
    )
    error_message = "凍結の時刻・プールの渡し方が違う（時刻は participant-permset.json と schedule.json から）"
  }
  assert {
    condition     = local.freeze_from == one([for s in jsondecode(file("../../../ops/policy/participant-permset.json")).Statement : s if try(s.Sid, "") == "DenyAllAfterContestEnd"]).Condition.DateGreaterThanEquals["aws:CurrentTime"]
    error_message = "凍結の始まりが参加者の許可セットの時刻と違う"
  }
  # 役割の権限：自分のプールだけ・止める時刻から・4つの操作だけ（一覧・作る・消す・パスワードは無い）
  assert {
    condition = (
      length(jsondecode(aws_iam_role_policy.watch_freeze[0].policy).Statement) == 1 &&
      jsondecode(aws_iam_role_policy.watch_freeze[0].policy).Statement[0].Effect == "Allow" &&
      toset(jsondecode(aws_iam_role_policy.watch_freeze[0].policy).Statement[0].Action) == toset(["cognito-idp:AdminGetUser", "cognito-idp:AdminDisableUser", "cognito-idp:AdminUserGlobalSignOut"]) &&
      jsondecode(aws_iam_role_policy.watch_freeze[0].policy).Statement[0].Resource == "arn:aws:cognito-idp:ap-northeast-1:111111111111:userpool/ap-northeast-1_mock" &&
      jsondecode(aws_iam_role_policy.watch_freeze[0].policy).Statement[0].Condition.DateGreaterThanEquals["aws:CurrentTime"] == "2026-12-17T15:00:00Z" &&
      length(keys(jsondecode(aws_iam_role_policy.watch_freeze[0].policy).Statement[0].Condition)) == 1
    )
    error_message = "凍結の権限の形が違う（自分のプール・3つの操作〔戻す AdminEnableUser は無い〕・止める時刻からだけ）"
  }
  assert {
    condition     = output.watch_summary == "on,2026-12-14T09:00:00+09:00~2026-12-18T12:00:00+09:00,tag=a9a4445,sale=2026-12-16T21:00:00+09:00~2026-12-18T00:00:00+09:00"
    error_message = "既定の凍結で要約が変わった（ops/teams.sh が差分と誤る）"
  }
}

# トークンの長さ（docs/watch.md 13.）：参加者の画面は10分（切れる前に画面が取り直す）。更新のトークンは1日のまま。
# 運営の道具（採点の判定）用は別のクライアント：秘密つき・60分。API は両方を受け付ける（COGNITO_EXTRA_CLIENT_IDS）
run "token_validity" {
  command = apply
  assert {
    condition     = aws_cognito_user_pool_client.web.access_token_validity == 10 && aws_cognito_user_pool_client.web.id_token_validity == 10 && aws_cognito_user_pool_client.web.refresh_token_validity == 1 && !aws_cognito_user_pool_client.web.generate_secret
    error_message = "参加者の画面のトークンの長さが違う（10分・更新1日・秘密なし）"
  }
  assert {
    condition     = aws_cognito_user_pool_client.ops.generate_secret && aws_cognito_user_pool_client.ops.access_token_validity == 60 && aws_cognito_user_pool_client.ops.id_token_validity == 60 && aws_cognito_user_pool_client.ops.enable_token_revocation
    error_message = "運営用のクライアントは秘密つき・60分"
  }
  assert {
    condition     = contains([for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : "${e.name}=${e.value}"], "COGNITO_EXTRA_CLIENT_IDS=${aws_cognito_user_pool_client.ops.id}") && contains([for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : "${e.name}=${e.value}"], "COGNITO_CLIENT_ID=${aws_cognito_user_pool_client.web.id}")
    error_message = "API が運営用のクライアントを受け付けない（COGNITO_EXTRA_CLIENT_IDS）"
  }
}

# master は参加者がいないので止めない（権限も渡さない）
run "master_off" {
  command = apply
  variables {
    name = "tp-master"
  }
  assert {
    condition = (
      length(aws_iam_role_policy.watch_freeze) == 0 &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_FREEZE=off") &&
      !contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : e.name], "WATCH_FREEZE_FROM")
    )
    error_message = "master で凍結が on になっている"
  }
}

run "freeze_logins_false" {
  command = apply
  variables {
    watch = { on = true, tag = "a9a4445", start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00", freeze_logins = false }
  }
  assert {
    condition     = length(aws_iam_role_policy.watch_freeze) == 0 && strcontains(output.watch_summary, "freeze=off")
    error_message = "freeze_logins = false で止まっていない・要約に出ない"
  }
}

# 見張りが off なら何も変わらない
run "watch_off" {
  command = apply
  variables {
    watch = {}
  }
  assert {
    condition     = length(aws_iam_role_policy.watch_freeze) == 0
    error_message = "見張りが off なのに凍結の権限がある"
  }
}

# 予行（team6 だけ）：近い時刻に上書きできる。権限の時刻も同じに
run "rehearsal_team6" {
  command = apply
  variables {
    name     = "tp-team6"
    vpc_cidr = "10.16.0.0/16"
    watch    = { on = true, tag = "a9a4445", start = "2026-12-11T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00", freeze_from = "2026-12-12T05:30:00Z", freeze_until = "2026-12-12T05:50:00Z" }
  }
  assert {
    condition = (
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_FREEZE_FROM=2026-12-12T05:30:00Z") &&
      contains([for e in jsondecode(aws_ecs_task_definition.watch[0].container_definitions)[0].environment : "${e.name}=${e.value}"], "WATCH_FREEZE_UNTIL=2026-12-12T05:50:00Z") &&
      jsondecode(aws_iam_role_policy.watch_freeze[0].policy).Statement[0].Condition.DateGreaterThanEquals["aws:CurrentTime"] == "2026-12-12T05:30:00Z" &&
      strcontains(output.watch_summary, "freeze=2026-12-12T05:30:00Z~2026-12-12T05:50:00Z")
    )
    error_message = "team6 の予行の時刻が渡っていない・要約に出ない"
  }
}

# 予行の上書きを team1〜5 で使うと止める（大会のチームで早く止める事故を防ぐ）
run "rehearsal_not_on_contest_team" {
  command = plan
  variables {
    watch = { on = true, tag = "a9a4445", start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00", freeze_from = "2026-12-12T05:30:00Z", freeze_until = "2026-12-12T05:50:00Z" }
  }
  expect_failures = [aws_iam_role_policy.watch_freeze]
}

run "rehearsal_needs_both_utc" {
  command = plan
  variables {
    name     = "tp-team6"
    vpc_cidr = "10.16.0.0/16"
    watch    = { on = true, tag = "a9a4445", start = "2026-12-11T09:00:00+09:00", end = "2026-12-18T12:00:00+09:00", freeze_from = "2026-12-12T14:30:00+09:00" }
  }
  expect_failures = [aws_iam_role_policy.watch_freeze]
}

# 見張りが凍結の終わりより前に終わると、採点のログインを戻せない（4:00 の採点が判定不能）→ 止める
run "watch_ends_before_until" {
  command = plan
  variables {
    watch = { on = true, tag = "a9a4445", start = "2026-12-14T09:00:00+09:00", end = "2026-12-18T02:00:00+09:00" }
  }
  expect_failures = [aws_iam_role_policy.watch_freeze]
}
