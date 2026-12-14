# 共通：コンテナイメージの置き場（ECR）。マスターやチーム環境を消しても残す（保管料は月数円）
terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    # Teams への中継の Lambda のコードを zip にする（watch-teams.tf。中継が off なら使わない）
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.0"
    }
  }

  backend "s3" {
    bucket       = "travel-pulse-tfstate-481116707014"
    key          = "shared/terraform.tfstate"
    region       = "ap-northeast-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region              = "ap-northeast-1"
  allowed_account_ids = ["481116707014"]

  default_tags {
    tags = {
      Project   = "travel-pulse"
      Stack     = "shared"
      ManagedBy = "terraform"
    }
  }
}

locals {
  repos = toset(["api", "web", "watch"]) # watch は運営の見張り（docs/watch.md。取り出せるのは下の team_pull の実行ロールだけ）
}

resource "aws_ecr_repository" "this" {
  for_each = local.repos
  name     = "travel-pulse/${each.key}"
  # 同じタグの上書きを禁止（「動いていた版」がすり替わらない）
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration {
    scan_on_push = true
  }
  encryption_configuration {
    encryption_type = "AES256"
  }
}

# 古いイメージは新しい200個を残して自動削除。12/4 に20個から増やした（大会前に作り直しが続き、安定版 a182317 が消えるのを防ぐ）
resource "aws_ecr_lifecycle_policy" "this" {
  for_each   = aws_ecr_repository.this
  repository = each.value.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "keep last 200 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 200
      }
      action = { type = "expire" }
    }]
  })
}

# チーム別アカウント案（docs/plan-accounts.md P2）：運営アカウントの外にあるチーム環境の、ECS のタスク実行ロール
# （tp-<環境>-ecs-execution）にはイメージの取り出し（pull）を許す。
# 参加者の配備用 ECS 実行ロール（participant-<環境>-execution）には、サイドカーに使う共有 API イメージの取得だけを許す。
# 相手はアカウントで書き、呼んだ役割を条件（aws:PrincipalArn）で絞る：役割を相手に直接書くと、役割がまだ無いうちは
# AWS が設定を受け付けないため（環境を立てる前にこの設定を反映できるように）。
# アカウントと環境の一覧は環境とアカウントの対応表 ops/envs.conf から読む（表が1か所＝渡し忘れ・書き忘れが起きない）。
# チームが運営と同一のアカウントにあるとき、このクロスアカウントの一覧からは外れる。書き込み（push）・削除は許さない。
locals {
  ops_account = "481116707014"
  # 行の読み方は ops/lib/envmap.sh と同じ（# 以降・Windows の改行・メモ帳の BOM を取り、空の行は飛ばす）
  envs_lines = [
    for l in split("\n", file("${path.module}/../../ops/envs.conf")) :
    trimspace(replace(replace(replace(split("#", l)[0], "\r", ""), "﻿", ""), "/[ \t]+/", " "))
  ]
  envs_rows  = [for l in local.envs_lines : split(" ", l) if l != ""]
  envs_names = ["ops", "master", "team1", "team2", "team3", "team4", "team5", "team6"]
  # 確認済みのアカウント（ops/acct-confirmed.conf。envmap.sh の envmap_load と同じ突き合わせ）。運営アカウントの外の行は「名前 ID」がこの一覧にあること
  # （道具より先にこの設定を反映するので、ここで止めないと、確かめていない ID に取り出しの許可が付く。12/7 敵対的レビュー）
  confirmed_pairs = [
    for l in split("\n", file("${path.module}/../../ops/acct-confirmed.conf")) :
    trimspace(replace(replace(split("#", l)[0], "\r", ""), "/[ \t]+/", " ")) if trimspace(replace(split("#", l)[0], "\r", "")) != ""
  ]
  # 表の形の誤り（envmap.sh が止めるものと同じ）。1つでもあれば計画の時点で止める（下の output の precondition）
  envs_errors = concat(
    [for r in local.envs_rows : "列が4つでない行: ${join(" ", r)}" if length(r) != 4],
    [for r in local.envs_rows : "知らない名前: ${r[0]}" if !contains(local.envs_names, r[0])],
    [for r in local.envs_rows : "アカウント ID が12桁の数字でない: ${join(" ", r)}" if length(r) >= 2 && !can(regex("^[0-9]{12}$", r[1]))],
    [for r in local.envs_rows : "リージョンの形が違う: ${join(" ", r)}" if length(r) >= 3 && !can(regex("^[a-z]{2}-[a-z]+-[0-9]$", r[2]))],
    [for r in local.envs_rows : "プロファイルの形が違う: ${join(" ", r)}" if length(r) >= 4 && !can(regex("^(-|[A-Za-z0-9._-]+)$", r[3]))],
    [for n in local.envs_names : "${n} が ${length([for r in local.envs_rows : r if r[0] == n])} 回ある（1回だけ）" if length([for r in local.envs_rows : r if r[0] == n]) != 1],
    [for r in local.envs_rows : "確認済みの一覧（ops/acct-confirmed.conf）に無いアカウント: ${r[0]} ${r[1]}" if length(r) >= 2 && r[0] != "ops" && r[1] != local.ops_account && !contains(local.confirmed_pairs, "${r[0]} ${r[1]}")],
  )
  team_pull = [
    for r in local.envs_rows : { env = r[0], account = r[1] }
    if length(r) >= 2 && can(regex("^team[1-6]$", r[0])) && r[1] != local.ops_account
  ]
  team_pull_accounts = sort(distinct([for t in local.team_pull : t.account]))
  team_pull_roles    = sort([for t in local.team_pull : "arn:aws:iam::${t.account}:role/tp-${t.env}-ecs-execution"])

  # 既存の共有 API イメージをサイドカーに使う6チームの ECS 実行ロールに、取得だけを許可する。
  participant_sidecar_teams = toset(["team1", "team2", "team3", "team4", "team5", "team6"])
  participant_sidecar_roles = sort([
    for t in local.team_pull : "arn:aws:iam::${t.account}:role/participant-${t.env}-execution"
    if contains(local.participant_sidecar_teams, t.env)
  ])
}

resource "aws_ecr_repository_policy" "team_pull" {
  for_each   = length(local.team_pull) > 0 ? aws_ecr_repository.this : {}
  repository = each.value.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "TeamExecutionRolesPullOnly"
      Effect    = "Allow"
      Principal = { AWS = [for a in local.team_pull_accounts : "arn:aws:iam::${a}:root"] }
      Action    = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
      Condition = { ArnEquals = { "aws:PrincipalArn" = each.key == "api" ? sort(concat(local.team_pull_roles, local.participant_sidecar_roles)) : local.team_pull_roles } }
    }]
  })
}

output "repository_urls" {
  value = { for k, r in aws_ecr_repository.this : k => r.repository_url }
  precondition {
    condition     = length(local.envs_errors) == 0
    error_message = "ops/envs.conf の形が違う（重複・書き間違いがあると取り出しの許可がずれる）: ${join(" / ", local.envs_errors)}"
  }
}
