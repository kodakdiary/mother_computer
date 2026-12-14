locals {
  region       = "ap-northeast-1"
  app          = "tp-${var.team}"
  prefix       = "participant-${var.team}"
  oidc_host    = "token.actions.githubusercontent.com"
  repositories = toset(["api", "web"])
  services     = toset(["api", "web", "worker"])
  role_prefix  = "arn:aws:iam::${var.account_id}:role/"
  deploy_role_name = var.reuse_legacy_deploy_role ? (
    "team0${trimprefix(var.team, "team")}-github-deploy"
  ) : "${local.prefix}-deploy"
  deploy_policy_name = var.reuse_legacy_deploy_role ? "deploy-only-${local.app}" : "participant-deploy"
  execution_role     = "${local.role_prefix}${local.prefix}-execution"
  baseline_execution = "${local.role_prefix}${local.app}-ecs-execution"
  task_role          = "${local.role_prefix}${local.app}-ecs-task"
  ecs_prefix         = "arn:aws:ecs:${local.region}:${var.account_id}"
  cluster_arn        = "${local.ecs_prefix}:cluster/${local.app}"
  service_arns       = { for name in local.services : name => "${local.ecs_prefix}:service/${local.app}/${name}" }
  task_definitions   = { for name in local.services : name => "${local.ecs_prefix}:task-definition/${local.app}-${name}:*" }
  running_tasks      = "${local.ecs_prefix}:task/${local.app}/*"
  repository_arns    = [for name in local.repositories : "arn:aws:ecr:${local.region}:${var.account_id}:repository/${local.prefix}/${name}"]
  oidc_provider_arn  = "arn:aws:iam::${var.account_id}:oidc-provider/${local.oidc_host}"
  pull_actions       = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
  push_actions = concat(local.pull_actions, [
    "ecr:CompleteLayerUpload", "ecr:DescribeImages", "ecr:InitiateLayerUpload",
    "ecr:PutImage", "ecr:UploadLayerPart",
  ])

  confirmed_accounts = {
    for row in regexall("(?m)^(team[1-6])[ \\t]+([0-9]{12})[ \\t]*\\r?$", file("${path.root}/../../ops/acct-confirmed.conf")) :
    row[0] => row[1]
  }

  # 参加者 SSO は正式日程を維持し、GitHub Actions の開始だけを独立させる。
  participant_policy = jsondecode(file("${path.root}/../../ops/policy/participant-permset.json"))
  contest_schedule   = jsondecode(file("${path.root}/../../ops/contest/schedule.json"))
  contest_date_operators = {
    DenyAllBeforeContestStart = "DateLessThan"
    DenyAllAfterContestEnd    = "DateGreaterThanEquals"
  }
  contest_statements = {
    for sid, operator in local.contest_date_operators : sid => try(one([
      for statement in local.participant_policy.Statement : statement
      if try(statement.Sid, null) == sid
    ]), null)
  }
  contest_times = {
    for sid, operator in local.contest_date_operators : sid => try(local.contest_statements[sid].Condition[operator]["aws:CurrentTime"], null)
  }
  contest_start = local.contest_times.DenyAllBeforeContestStart
  contest_end   = local.contest_times.DenyAllAfterContestEnd
  cd_start      = try(local.contest_schedule.deployStart, local.contest_start)
  cd_start_valid = try(
    timecmp(local.cd_start, local.contest_start) <= 0 &&
    timecmp(local.cd_start, local.contest_end) < 0,
    false
  )

  contest_night_sids = [
    for index in range(length(local.contest_schedule.nights) - 1) : "DenyAllDuringNight${index + 1}"
  ]
  contest_nights = {
    for sid in local.contest_night_sids : sid => try(one([
      for statement in local.participant_policy.Statement : statement
      if try(statement.Sid, null) == sid
    ]), null)
  }
  contest_night_conditions = {
    for sid, statement in local.contest_nights : sid => try(statement.Condition, null)
  }
  # 予行の15分前から初期化の期限まで。参加者 SSO と正式4夜の日程は変えない。
  cd_pause_conditions = merge(local.contest_night_conditions, var.pause_rehearsal_deploys ? {
    DenyAllDuringRehearsal = {
      DateGreaterThanEquals = { "aws:CurrentTime" = timeadd("${local.contest_schedule.rehearsal.date}T${local.contest_schedule.rehearsal.window.from}:00+09:00", "-15m") }
      DateLessThan          = { "aws:CurrentTime" = local.contest_schedule.nightlyMaintenance.rehearsalResetDeadline }
    }
  } : {})
  contest_window_valid = try(
    local.contest_schedule.deliveryWindowStatus == "confirmed" &&
    length(local.contest_schedule.nights) == 4 &&
    local.contest_schedule.window.from == "00:00" &&
    local.contest_schedule.window.to == "03:00" &&
    timecmp(local.contest_start, local.contest_schedule.participantStart) == 0 &&
    timecmp(local.contest_end, local.contest_schedule.participantEnd) == 0 &&
    timecmp(local.contest_schedule.participantEnd, "${local.contest_schedule.nights[3]}T00:00:00+09:00") == 0 &&
    timecmp(local.contest_schedule.contestEnd, "${local.contest_schedule.nights[3]}T03:00:00+09:00") == 0 &&
    alltrue([
      for i, sid in local.contest_night_sids :
      timecmp(local.contest_night_conditions[sid].DateGreaterThanEquals["aws:CurrentTime"], "${local.contest_schedule.nights[i]}T00:00:00+09:00") == 0 &&
      timecmp(local.contest_night_conditions[sid].DateLessThan["aws:CurrentTime"], "${local.contest_schedule.nights[i]}T03:00:00+09:00") == 0 &&
      timecmp(timeadd("${local.contest_schedule.nights[i]}T00:00:00+09:00", "24h"), "${local.contest_schedule.nights[i + 1]}T00:00:00+09:00") == 0 &&
      timecmp(local.contest_start, local.contest_night_conditions[sid].DateGreaterThanEquals["aws:CurrentTime"]) < 0 &&
      jsonencode(local.contest_nights[sid]) == jsonencode({
        Sid      = sid
        Effect   = "Deny"
        Action   = "*"
        Resource = "*"
        Condition = {
          DateGreaterThanEquals = { "aws:CurrentTime" = local.contest_night_conditions[sid].DateGreaterThanEquals["aws:CurrentTime"] }
          DateLessThan          = { "aws:CurrentTime" = local.contest_night_conditions[sid].DateLessThan["aws:CurrentTime"] }
        }
      })
    ]), false
  )

  contest_statements_valid = alltrue([
    for sid, operator in local.contest_date_operators :
    can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", local.contest_times[sid])) &&
    jsonencode(local.contest_statements[sid]) == jsonencode({
      Sid       = sid
      Effect    = "Deny"
      Action    = "*"
      Resource  = "*"
      Condition = { (operator) = { "aws:CurrentTime" = local.contest_times[sid] } }
    })
  ])
}

# Team06 が作成済みの ECR と OIDC は既存の state アドレスを維持する。
resource "aws_ecr_repository" "this" {
  for_each             = local.repositories
  name                 = "${local.prefix}/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = false

  encryption_configuration {
    encryption_type = "AES256"
  }
  image_scanning_configuration {
    scan_on_push = true
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.manage_oidc_provider ? 1 : 0
  url            = "https://${local.oidc_host}"
  client_id_list = ["sts.amazonaws.com"]

  lifecycle {
    prevent_destroy = true
  }
}

data "aws_iam_openid_connect_provider" "github" {
  count = var.manage_oidc_provider ? 0 : 1
  url   = "https://${local.oidc_host}"
}

resource "aws_iam_role" "deploy" {
  name                 = local.deploy_role_name
  max_session_duration = 3600

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([{
      Effect    = var.enable_deploy_trust ? "Allow" : "Deny"
      Principal = { Federated = local.oidc_provider_arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "${local.oidc_host}:aud" = "sts.amazonaws.com"
          "${local.oidc_host}:sub" = var.github_oidc_subject
        }
        DateGreaterThanEquals = { "aws:CurrentTime" = local.cd_start }
        DateLessThan          = { "aws:CurrentTime" = local.contest_end }
      }
      }], [
      for sid, condition in local.cd_pause_conditions : {
        Sid       = sid
        Effect    = "Deny"
        Principal = { Federated = local.oidc_provider_arn }
        Action    = "sts:AssumeRoleWithWebIdentity"
        Condition = condition
      }
    ])
  })

  depends_on = [aws_iam_openid_connect_provider.github]

  lifecycle {
    prevent_destroy = true
    precondition {
      condition     = local.contest_statements_valid && local.contest_window_valid && try(timecmp(local.contest_start, local.contest_end) < 0, false)
      error_message = "参加者許可セットの開始前・終了以降と第1〜3夜の全面拒否を ops/contest/schedule.json に一致させてください。"
    }
    precondition {
      condition     = local.cd_start_valid
      error_message = "CI/CD開始時刻が正式競技日程と矛盾しています。"
    }
    precondition {
      condition     = lookup(local.confirmed_accounts, var.team, null) == var.account_id
      error_message = "チームとアカウントを ops/acct-confirmed.conf の確認済み一覧に一致させてください。"
    }
    precondition {
      condition     = var.manage_oidc_provider || contains(data.aws_iam_openid_connect_provider.github[0].client_id_list, "sts.amazonaws.com")
      error_message = "既存 GitHub OIDC プロバイダーには sts.amazonaws.com のクライアント ID が必要です。"
    }
  }
}

resource "aws_iam_role_policy" "deploy" {
  name   = local.deploy_policy_name
  role   = aws_iam_role.deploy.id
  policy = jsonencode({ Version = "2012-10-17", Statement = local.deploy_statements })
}
