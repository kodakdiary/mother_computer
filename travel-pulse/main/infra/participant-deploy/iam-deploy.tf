locals {
  # Team06 の旧ワークフローには Target Health と worker の起動ログを読む手順がある。
  # 同じロールで切り替える場合に限り、切り替え前のワークフローが使う権限を維持する。
  legacy_read_statements = [for statement in [
    {
      Sid       = "ReadTokyoTargetHealth"
      Effect    = "Allow"
      Action    = ["elasticloadbalancing:DescribeTargetHealth"]
      Resource  = ["*"]
      Condition = { StringEquals = { "aws:RequestedRegion" = local.region } }
    },
    {
      Sid      = "VerifyLegacyWorkerStartup"
      Effect   = "Allow"
      Action   = ["logs:GetLogEvents"]
      Resource = ["${var.application_log_group_arns["worker"]}:log-stream:worker/worker/*"]
    },
  ] : statement if var.reuse_legacy_deploy_role]

  deploy_actions = concat(local.push_actions, [
    "ecr:GetAuthorizationToken", "ecs:DescribeServices", "ecs:DescribeTasks",
    "ecs:ListTasks", "ecs:DescribeTaskDefinition", "ecs:ListTagsForResource",
    "ecs:RegisterTaskDefinition", "ecs:TagResource", "ecs:UpdateService",
    "iam:PassRole", "sts:GetCallerIdentity",
  ], var.reuse_legacy_deploy_role ? ["elasticloadbalancing:DescribeTargetHealth", "logs:GetLogEvents"] : [])

  deploy_statements = concat([
    {
      Sid       = "DenyUnrelatedApis"
      Effect    = "Deny"
      NotAction = local.deploy_actions
      Resource  = ["*"]
    },
    {
      Sid       = "LoginTokyoRegistry"
      Effect    = "Allow"
      Action    = ["ecr:GetAuthorizationToken"]
      Resource  = ["*"]
      Condition = { StringEquals = { "aws:RequestedRegion" = local.region } }
    },
    {
      Sid      = "PublishOwnImages"
      Effect   = "Allow"
      Action   = local.push_actions
      Resource = local.repository_arns
    },
    {
      Sid         = "DenyOtherImageRepositories"
      Effect      = "Deny"
      Action      = local.push_actions
      NotResource = local.repository_arns
    },
    {
      Sid       = "ReadOwnServices"
      Effect    = "Allow"
      Action    = ["ecs:DescribeServices"]
      Resource  = values(local.service_arns)
      Condition = { ArnEquals = { "ecs:cluster" = local.cluster_arn } }
    },
    {
      Sid       = "ReadOwnTasks"
      Effect    = "Allow"
      Action    = ["ecs:DescribeTasks"]
      Resource  = [local.running_tasks]
      Condition = { ArnEquals = { "ecs:cluster" = local.cluster_arn } }
    },
    {
      Sid       = "ListOwnClusterTasks"
      Effect    = "Allow"
      Action    = ["ecs:ListTasks"]
      Resource  = ["*"]
      Condition = { ArnEquals = { "ecs:cluster" = local.cluster_arn } }
    },
    {
      # DescribeTaskDefinition には IAM のリソース型がない。
      Sid       = "ReadTokyoTaskDefinitions"
      Effect    = "Allow"
      Action    = ["ecs:DescribeTaskDefinition"]
      Resource  = ["*"]
      Condition = { StringEquals = { "aws:RequestedRegion" = local.region } }
    },
    {
      Sid      = "ReadOwnTaskDefinitionTags"
      Effect   = "Allow"
      Action   = ["ecs:ListTagsForResource"]
      Resource = values(local.task_definitions)
    },
    {
      Sid      = "RegisterOwnFargateTaskDefinitions"
      Effect   = "Allow"
      Action   = ["ecs:RegisterTaskDefinition"]
      Resource = values(local.task_definitions)
      Condition = {
        NumericLessThanEquals = {
          "ecs:task-cpu"    = var.task_cpu_limit
          "ecs:task-memory" = var.task_memory_limit
        }
        "ForAllValues:StringEquals" = { "ecs:compute-compatibility" = ["FARGATE"] }
        Null                        = { "ecs:compute-compatibility" = "false" }
        StringEqualsIfExists        = { "ecs:privileged" = "false" }
      }
    },
    {
      Sid       = "CarryExistingTagsOnRegistration"
      Effect    = "Allow"
      Action    = ["ecs:TagResource"]
      Resource  = values(local.task_definitions)
      Condition = { StringEquals = { "ecs:CreateAction" = "RegisterTaskDefinition" } }
    },
    {
      Sid       = "DenyEnablingEcsExec"
      Effect    = "Deny"
      Action    = ["ecs:UpdateService"]
      Resource  = values(local.service_arns)
      Condition = { StringEquals = { "ecs:enable-execute-command" = "true" } }
    },
    {
      # 通常の版更新ではネットワークを省略する。指定された構成は現在と同じでも拒否する。
      Sid       = "DenyServiceNetworkConfiguration"
      Effect    = "Deny"
      Action    = ["ecs:UpdateService"]
      Resource  = values(local.service_arns)
      Condition = { Null = { "ecs:subnet" = "false" } }
    },
    {
      # UpdateService の既存リビジョンへのロールバックも PassRole の確認を受ける。
      Sid       = "PassOwnApplicationRolesToEcsTasks"
      Effect    = "Allow"
      Action    = ["iam:PassRole"]
      Resource  = [local.task_role, local.execution_role, local.baseline_execution]
      Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
    },
    {
      # 信頼ポリシーの変更前に発行済みの AWS セッションにも適用する。
      Sid       = "DenyAllBeforeContestStart"
      Effect    = "Deny"
      Action    = ["*"]
      Resource  = ["*"]
      Condition = { DateLessThan = { "aws:CurrentTime" = local.cd_start } }
    },
    {
      Sid       = "DenyAllAfterContestEnd"
      Effect    = "Deny"
      Action    = ["*"]
      Resource  = ["*"]
      Condition = { DateGreaterThanEquals = { "aws:CurrentTime" = local.contest_end } }
    },
    ], [
    for service in local.services : {
      Sid      = "Update${title(service)}Definition"
      Effect   = "Allow"
      Action   = ["ecs:UpdateService"]
      Resource = [local.service_arns[service]]
      Condition = {
        ArnEquals = { "ecs:cluster" = local.cluster_arn }
        ArnLike   = { "ecs:task-definition" = local.task_definitions[service] }
      }
    }
    ], [
    for sid, condition in local.cd_pause_conditions : {
      Sid       = sid
      Effect    = "Deny"
      Action    = ["*"]
      Resource  = ["*"]
      Condition = condition
    }
  ], local.legacy_read_statements)
}
