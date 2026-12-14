# チーム別アカウントの ECR 取得権限を計画で確認する。AWS には触らない。
mock_provider "aws" {}
mock_provider "archive" {}

run "team_execution_roles_pull_only" {
  command = plan

  # 競技名簿を変更しても ECR の取得権限は広げない。既存の許可対象と正本の差は計画の試験で検出する。
  assert {
    condition = (
      toset([for t in jsondecode(file("../../ops/contest/schedule.json")).teamRoster : t.id if t.executionEnabled]) == toset([for t in local.team_pull : t.env]) &&
      toset(local.envs_names) == setunion(toset(["ops", "master"]), local.participant_sidecar_teams) &&
      local.participant_sidecar_teams == toset([for t in local.team_pull : t.env]) &&
      alltrue([for t in local.team_pull : contains(local.confirmed_pairs, "${t.env} ${t.account}")])
    )
    error_message = "本番実行名簿・環境対応表・確認済みアカウント・ECR の許可対象を照合してください。"
  }

  assert {
    condition = (
      length(local.team_pull) == 6 &&
      toset(keys(aws_ecr_repository_policy.team_pull)) == toset(["api", "web", "watch"]) &&
      alltrue([
        for key, repository in aws_ecr_repository_policy.team_pull : one([
          for statement in jsondecode(repository.policy).Statement :
          statement.Effect == "Allow" &&
          toset(statement.Action) == toset(["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]) &&
          toset(statement.Principal.AWS) == toset([for team in local.team_pull : "arn:aws:iam::${team.account}:root"]) &&
          toset(statement.Condition.ArnEquals["aws:PrincipalArn"]) == toset(concat(
            [for team in local.team_pull : "arn:aws:iam::${team.account}:role/tp-${team.env}-ecs-execution"],
            key == "api" ? [for team in local.team_pull : "arn:aws:iam::${team.account}:role/participant-${team.env}-execution"] : []
          ))
        ])
      ])
    )
    error_message = "6チームに共有 ECR の取得権限を維持し、参加者配備用の実行ロールは共有 API に限定してください。"
  }
}
