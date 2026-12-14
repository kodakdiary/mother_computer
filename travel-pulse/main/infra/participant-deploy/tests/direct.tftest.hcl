mock_provider "aws" {}

variables {
  team                             = "team6"
  account_id                       = "496744632741"
  aws_profile                      = "tp-team6"
  github_repository                = "mother-computer/techcon-2026-MothCom-Travel-team06"
  github_oidc_subject              = "repo:mother-computer@215455873/techcon-2026-MothCom-Travel-team06@1491942229:environment:team6-deploy"
  manage_oidc_provider             = true
  reuse_legacy_deploy_role         = true
  enable_deploy_trust              = true
  task_cpu_limit                   = 256
  task_memory_limit                = 512
  task_secret_arns                 = ["arn:aws:secretsmanager:ap-northeast-1:496744632741:secret:app-test123-1a2b3c"]
  approved_sidecar_repository_arns = ["arn:aws:ecr:ap-northeast-1:481116707014:repository/travel-pulse/api"]
  application_log_group_arns = {
    api    = "arn:aws:logs:ap-northeast-1:496744632741:log-group:/tp-team6/api"
    web    = "arn:aws:logs:ap-northeast-1:496744632741:log-group:/tp-team6/web"
    worker = "arn:aws:logs:ap-northeast-1:496744632741:log-group:/tp-team6/worker"
  }
}

run "direct_deploy_bounds" {
  command = plan

  assert {
    condition     = output.deploy_start == "2026-12-13T20:02:36+09:00" && output.contest_start_utc == "2026-12-14T00:00:00Z" && output.contest_end_utc == "2026-12-17T15:00:00Z"
    error_message = "CI/CD の承認時刻と参加者 SSO の開始・終了を別々に保ってください。"
  }
  assert {
    condition     = alltrue([for key, repository in aws_ecr_repository.this : repository.name == "participant-team6/${key}" && repository.image_tag_mutability == "IMMUTABLE" && !repository.force_delete])
    error_message = "自チームの ECR に immutable なタグを設定してください。"
  }
  assert {
    condition     = aws_iam_role.deploy.name == "team06-github-deploy" && aws_iam_role.execution.name == "participant-team6-execution"
    error_message = "既存の Team06 デプロイロールの名前を維持して、参加者版用の実行ロールを作成してください。"
  }
  assert {
    condition = one([
      for statement in jsondecode(aws_iam_role.deploy.assume_role_policy).Statement :
      statement.Effect == "Allow" &&
      statement.Action == "sts:AssumeRoleWithWebIdentity" &&
      statement.Principal.Federated == "arn:aws:iam::496744632741:oidc-provider/token.actions.githubusercontent.com" &&
      statement.Condition.StringEquals["token.actions.githubusercontent.com:aud"] == "sts.amazonaws.com" &&
      statement.Condition.StringEquals["token.actions.githubusercontent.com:sub"] == var.github_oidc_subject &&
      statement.Condition.DateGreaterThanEquals["aws:CurrentTime"] == output.deploy_start &&
      statement.Condition.DateLessThan["aws:CurrentTime"] == output.contest_end_utc
      if statement.Effect == "Allow"
    ])
    error_message = "信頼ポリシーはチームの完全な OIDC subject とデプロイ時間に限定してください。"
  }
  assert {
    condition = alltrue([
      for service in ["api", "web", "worker"] : one([
        for statement in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
        statement.Effect == "Allow" && statement.Action == ["ecs:UpdateService"] &&
        statement.Resource == ["arn:aws:ecs:ap-northeast-1:496744632741:service/tp-team6/${service}"] &&
        statement.Condition == {
          ArnEquals = { "ecs:cluster" = "arn:aws:ecs:ap-northeast-1:496744632741:cluster/tp-team6" }
          ArnLike   = { "ecs:task-definition" = "arn:aws:ecs:ap-northeast-1:496744632741:task-definition/tp-team6-${service}:*" }
        }
        if statement.Sid == "Update${title(service)}Definition"
      ])
    ])
    error_message = "ECS の更新は対応するチーム・サービス・タスク定義だけに限定してください。"
  }
  assert {
    condition = one([
      for statement in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
      statement.Effect == "Deny" && statement.Action == ["ecs:UpdateService"] &&
      toset(statement.Resource) == toset([
        for service in ["api", "web", "worker"] : "arn:aws:ecs:ap-northeast-1:496744632741:service/tp-team6/${service}"
      ]) &&
      statement.Condition == { Null = { "ecs:subnet" = "false" } }
      if statement.Sid == "DenyServiceNetworkConfiguration"
    ])
    error_message = "自チームの3サービスで、ネットワーク構成を明示した更新だけを拒否してください。"
  }
  assert {
    condition = one([
      for statement in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
      statement.Effect == "Deny" && statement.Action == ["*"] && statement.Resource == ["*"] &&
      statement.Condition == { DateLessThan = { "aws:CurrentTime" = output.deploy_start } }
      if statement.Sid == "DenyAllBeforeContestStart"
    ])
    error_message = "CI/CD 開始前は発行済みのデプロイセッションの操作も拒否してください。"
  }
  assert {
    condition = one([
      for statement in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
      statement.Effect == "Deny" && statement.Action == ["*"] && statement.Resource == ["*"] &&
      statement.Condition == { DateGreaterThanEquals = { "aws:CurrentTime" = output.contest_end_utc } }
      if statement.Sid == "DenyAllAfterContestEnd"
    ])
    error_message = "発行済みのデプロイセッションを既存の締切時刻で停止してください。"
  }
  assert {
    condition = length(jsondecode(aws_iam_role.deploy.assume_role_policy).Statement) == 4 && alltrue([
      for sid, times in {
        DenyAllDuringNight1 = ["2026-12-14T15:00:00Z", "2026-12-14T18:00:00Z"]
        DenyAllDuringNight2 = ["2026-12-15T15:00:00Z", "2026-12-15T18:00:00Z"]
        DenyAllDuringNight3 = ["2026-12-16T15:00:00Z", "2026-12-16T18:00:00Z"]
      } :
      one([
        for s in jsondecode(aws_iam_role.deploy.assume_role_policy).Statement :
        s.Effect == "Deny" && s.Action == "sts:AssumeRoleWithWebIdentity" &&
        s.Principal.Federated == "arn:aws:iam::496744632741:oidc-provider/token.actions.githubusercontent.com" &&
        s.Condition == {
          DateGreaterThanEquals = { "aws:CurrentTime" = times[0] }
          DateLessThan          = { "aws:CurrentTime" = times[1] }
        }
        if try(s.Sid, null) == sid
        ]) && one([
        for s in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
        s.Effect == "Deny" && s.Action == ["*"] && s.Resource == ["*"] &&
        s.Condition == {
          DateGreaterThanEquals = { "aws:CurrentTime" = times[0] }
          DateLessThan          = { "aws:CurrentTime" = times[1] }
        }
        if s.Sid == sid
      ])
    ])
    error_message = "第1〜3夜の00:00以上・03:00未満は新規 OIDC と発行済みセッションを両方停止してください。"
  }
  assert {
    condition = alltrue([
      for instant, allowed in {
        "2026-12-13T11:02:35Z" = false
        "2026-12-13T11:02:36Z" = true
        "2026-12-13T23:59:59Z" = true
        "2026-12-14T00:00:00Z" = true
        "2026-12-14T14:59:59Z" = true
        "2026-12-14T15:00:00Z" = false
        "2026-12-14T17:59:59Z" = false
        "2026-12-14T18:00:00Z" = true
        "2026-12-15T14:59:59Z" = true
        "2026-12-15T15:00:00Z" = false
        "2026-12-15T17:59:59Z" = false
        "2026-12-15T18:00:00Z" = true
        "2026-12-16T14:59:59Z" = true
        "2026-12-16T15:00:00Z" = false
        "2026-12-16T17:59:59Z" = false
        "2026-12-16T18:00:00Z" = true
        "2026-12-17T14:59:59Z" = true
        "2026-12-17T15:00:00Z" = false
        "2026-12-17T17:59:59Z" = false
        "2026-12-17T18:00:00Z" = false
        } : (
        timecmp(instant, output.deploy_start) >= 0 &&
        timecmp(instant, output.contest_end_utc) < 0 &&
        alltrue([
          for s in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
          timecmp(instant, s.Condition.DateGreaterThanEquals["aws:CurrentTime"]) < 0 ||
          timecmp(instant, s.Condition.DateLessThan["aws:CurrentTime"]) >= 0
          if startswith(s.Sid, "DenyAllDuringNight")
        ])
      ) == allowed
    ])
    error_message = "CI/CD の開始を含め、夜間停止中および参加者の終了以降を除外してください。"
  }
  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.execution.policy).Statement :
      !can(statement.Condition.DateLessThan) && !can(statement.Condition.DateGreaterThanEquals)
    ])
    error_message = "競技の時刻制限を ECS タスク実行ロールに適用しないでください。"
  }
  assert {
    condition = one([
      for statement in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
      statement.Condition.StringEquals["iam:PassedToService"] == "ecs-tasks.amazonaws.com" && toset(statement.Resource) == toset([
        "arn:aws:iam::496744632741:role/tp-team6-ecs-task",
        "arn:aws:iam::496744632741:role/participant-team6-execution",
        "arn:aws:iam::496744632741:role/tp-team6-ecs-execution",
      ])
      if statement.Sid == "PassOwnApplicationRolesToEcsTasks"
    ])
    error_message = "PassRole は自チームのアプリ実行、新規デプロイ、ロールバックに必要なロールだけに限定してください。"
  }
  assert {
    condition = one([
      for statement in jsondecode(aws_iam_role_policy.execution.policy).Statement :
      toset(statement.Resource) == var.task_secret_arns
      if statement.Sid == "ReadReferencedTaskSecrets"
    ])
    error_message = "実行ロールが取得するシークレットは現行タスク定義が参照するものだけにしてください。"
  }
}

run "rehearsal_pause" {
  command = plan

  variables {
    pause_rehearsal_deploys = true
  }

  assert {
    condition = alltrue([
      for statements in [
        jsondecode(aws_iam_role.deploy.assume_role_policy).Statement,
        jsondecode(aws_iam_role_policy.deploy.policy).Statement,
        ] : one([
          for s in statements :
          s.Effect == "Deny" &&
          s.Condition.DateGreaterThanEquals["aws:CurrentTime"] == "2026-12-13T23:45:00+09:00" &&
          s.Condition.DateLessThan["aws:CurrentTime"] == "2026-12-14T08:30:00+09:00"
          if try(s.Sid, null) == "DenyAllDuringRehearsal"
      ])
    ])
    error_message = "予行停止は新規の GitHub OIDC と発行済みセッションの両方に適用してください。"
  }
}

run "disabled_trust" {
  command = plan

  variables {
    enable_deploy_trust = false
  }

  assert {
    condition     = alltrue([for s in jsondecode(aws_iam_role.deploy.assume_role_policy).Statement : s.Effect == "Deny"])
    error_message = "無効化したロールから新規 GitHub セッションが発行されないようにしてください。"
  }
}

run "mismatched_oidc_subject" {
  command = plan

  variables {
    github_oidc_subject = "repo:mother-computer@215455873/techcon-2026-MothCom-Travel-team01@1491942229:environment:team6-deploy"
  }

  expect_failures = [var.github_oidc_subject]
}

run "team6_requires_existing_deploy_role" {
  command = plan

  variables {
    reuse_legacy_deploy_role = false
  }

  expect_failures = [var.reuse_legacy_deploy_role]
}

run "other_team_reuses_existing_provider" {
  command = plan

  variables {
    team                     = "team1"
    account_id               = "800946753883"
    aws_profile              = "tp-team1"
    github_repository        = "example-org/example-team1"
    github_oidc_subject      = "repo:example-org@42/example-team1@84:environment:team1-deploy"
    manage_oidc_provider     = false
    reuse_legacy_deploy_role = false
    task_secret_arns         = []
    application_log_group_arns = {
      api    = "arn:aws:logs:ap-northeast-1:800946753883:log-group:/tp-team1/api"
      web    = "arn:aws:logs:ap-northeast-1:800946753883:log-group:/tp-team1/web"
      worker = "arn:aws:logs:ap-northeast-1:800946753883:log-group:/tp-team1/worker"
    }
  }

  override_data {
    target = data.aws_iam_openid_connect_provider.github[0]
    values = {
      client_id_list = ["sts.amazonaws.com"]
    }
  }

  assert {
    condition = (
      length(aws_iam_openid_connect_provider.github) == 0 &&
      aws_iam_role.deploy.name == "participant-team1-deploy" &&
      aws_iam_role.execution.name == "participant-team1-execution" &&
      !contains([for statement in jsondecode(aws_iam_role_policy.deploy.policy).Statement : statement.Sid], "VerifyLegacyWorkerStartup")
    )
    error_message = "既存プロバイダーの再利用と他チーム用の権限を確認してください。"
  }
  assert {
    condition = one([
      for statement in jsondecode(aws_iam_role.deploy.assume_role_policy).Statement :
      statement.Effect == "Allow" &&
      statement.Principal.Federated == "arn:aws:iam::${var.account_id}:oidc-provider/token.actions.githubusercontent.com" &&
      statement.Condition.StringEquals["token.actions.githubusercontent.com:sub"] == var.github_oidc_subject &&
      statement.Condition.DateGreaterThanEquals["aws:CurrentTime"] == output.deploy_start &&
      statement.Condition.DateLessThan["aws:CurrentTime"] == output.contest_end_utc
      if statement.Effect == "Allow"
    ])
    error_message = "新規デプロイロールの信頼は自チームとデプロイ時間に限定してください。"
  }
  assert {
    condition = alltrue([
      one([
        for statement in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
        statement.Effect == "Deny" && statement.Action == ["*"] && statement.Resource == ["*"] &&
        statement.Condition == { DateLessThan = { "aws:CurrentTime" = output.deploy_start } }
        if statement.Sid == "DenyAllBeforeContestStart"
      ]),
      one([
        for statement in jsondecode(aws_iam_role_policy.deploy.policy).Statement :
        statement.Effect == "Deny" && statement.Action == ["*"] && statement.Resource == ["*"] &&
        statement.Condition == { DateGreaterThanEquals = { "aws:CurrentTime" = output.contest_end_utc } }
        if statement.Sid == "DenyAllAfterContestEnd"
      ]),
    ])
    error_message = "新規デプロイロールも発行済みセッションのデプロイ時間外の操作を拒否してください。"
  }
}
