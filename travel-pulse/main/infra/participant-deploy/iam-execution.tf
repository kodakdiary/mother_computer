resource "aws_iam_role" "execution" {
  name = "${local.prefix}-execution"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = var.account_id }
        ArnLike      = { "aws:SourceArn" = "${local.ecs_prefix}:*" }
      }
    }]
  })
}

resource "aws_iam_role_policy" "execution" {
  name = "participant-execution"
  role = aws_iam_role.execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid       = "LoginTokyoRegistry"
        Effect    = "Allow"
        Action    = ["ecr:GetAuthorizationToken"]
        Resource  = ["*"]
        Condition = { StringEquals = { "aws:RequestedRegion" = local.region } }
      },
      {
        Sid      = "PullAppAndVerifiedSidecars"
        Effect   = "Allow"
        Action   = local.pull_actions
        Resource = concat(local.repository_arns, sort(tolist(var.approved_sidecar_repository_arns)))
      },
      {
        Sid      = "WriteExistingAppLogStreams"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = [for service, arn in var.application_log_group_arns : "${arn}:log-stream:${service}/*"]
      },
      ], length(var.task_secret_arns) == 0 ? [] : [
      {
        Sid      = "ReadReferencedTaskSecrets"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = sort(tolist(var.task_secret_arns))
      },
      ], length(var.task_secret_kms_key_arns) == 0 ? [] : [
      {
        Sid       = "DecryptReferencedTaskSecrets"
        Effect    = "Allow"
        Action    = ["kms:Decrypt"]
        Resource  = sort(tolist(var.task_secret_kms_key_arns))
        Condition = { StringEquals = { "kms:ViaService" = "secretsmanager.${local.region}.amazonaws.com" } }
      },
    ])
  })
}
