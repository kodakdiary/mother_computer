variable "team" {
  type = string

  validation {
    condition     = can(regex("^team[1-6]$", var.team))
    error_message = "team1〜team6 のいずれかを指定してください。"
  }
}

variable "account_id" {
  type = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "AWS アカウント ID は12桁で指定してください。"
  }
}

variable "aws_profile" {
  description = "チーム用 SSO プロファイル。backend には運営用 AWS_PROFILE を使用する。"
  type        = string

  validation {
    condition     = var.aws_profile == "tp-${var.team}"
    error_message = "チームに対応する tp-teamN プロファイルを指定してください。"
  }
}

variable "github_repository" {
  description = "実在と管理権限を確認済みの参加者用リポジトリの owner/name。"
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "参加者用 GitHub リポジトリを owner/name で指定してください。"
  }
}

variable "github_oidc_subject" {
  description = "該当リポジトリの Environment で実発行された JWT の sub。"
  type        = string

  validation {
    condition = (
      replace(var.github_oidc_subject, "/@[0-9]+/", "") == "repo:${var.github_repository}:environment:${var.team}-deploy" &&
      (!strcontains(var.github_oidc_subject, "@") || can(regex("^repo:[^@/:]+@[1-9][0-9]*/[^@/:]+@[1-9][0-9]*:environment:", var.github_oidc_subject)))
    )
    error_message = "リポジトリとチームの Environment に一致する完全な OIDC subject を指定してください。"
  }
}

variable "manage_oidc_provider" {
  description = "この state で GitHub OIDC provider を管理する場合に true。別スタックが管理していれば false。"
  type        = bool
}

variable "reuse_legacy_deploy_role" {
  description = "既存の team06-github-deploy を引き継ぐ Team06 だけ true。"
  type        = bool
  default     = false

  validation {
    condition     = var.reuse_legacy_deploy_role == (var.team == "team6")
    error_message = "Team06 は既存の team06-github-deploy を引き継ぎ、ほかのチームは自チームの共通仕様のロールを使用してください。"
  }
}

variable "enable_deploy_trust" {
  description = "GitHub Environment の main 限定を照合し、承認済み計画で有効化する。"
  type        = bool
  default     = false
}

variable "pause_rehearsal_deploys" {
  description = "予行開始15分前から初期化期限までデプロイを止める場合に限り有効化する。"
  type        = bool
  default     = false
}

variable "task_secret_arns" {
  description = "現行タスク定義の secrets が参照する Secrets Manager シークレットの完全な ARN。JSON キー等の接尾辞を除く。"
  type        = set(string)

  validation {
    condition = alltrue([
      for arn in var.task_secret_arns :
      startswith(arn, "arn:aws:secretsmanager:ap-northeast-1:${var.account_id}:secret:") &&
      can(regex(":secret:[A-Za-z0-9/_+=.@!-]+-[A-Za-z0-9]{6}$", arn))
    ])
    error_message = "現行タスク定義が参照する同一チーム・東京リージョンの完全なシークレット ARN を指定してください。"
  }
}

variable "task_secret_kms_key_arns" {
  description = "現行の Secrets Manager がカスタマー管理キーを利用する場合のキー ARN。"
  type        = set(string)
  default     = []

  validation {
    condition = alltrue([
      for arn in var.task_secret_kms_key_arns :
      can(regex("^arn:aws:kms:ap-northeast-1:${var.account_id}:key/[0-9a-f-]{36}$", arn))
    ])
    error_message = "同一チーム・東京リージョンの KMS キー ARN を指定してください。"
  }
}

variable "approved_sidecar_repository_arns" {
  description = "現行タスクのサイドカーが利用する ECR の完全なリポジトリ ARN。"
  type        = set(string)
  default     = []

  validation {
    condition = alltrue([
      for arn in var.approved_sidecar_repository_arns :
      can(regex("^arn:aws:ecr:ap-northeast-1:(${var.account_id}|481116707014):repository/[a-z0-9._/-]+$", arn))
    ])
    error_message = "承認済みのチームまたは運営アカウント内の東京リージョン ECR を指定してください。"
  }
}

variable "application_log_group_arns" {
  description = "現行タスク定義の api、web、worker のロググループ ARN。"
  type        = map(string)

  validation {
    condition = (
      toset(keys(var.application_log_group_arns)) == toset(["api", "web", "worker"]) &&
      alltrue([for service, arn in var.application_log_group_arns : arn == "arn:aws:logs:ap-northeast-1:${var.account_id}:log-group:/tp-${var.team}/${service}"])
    )
    error_message = "現行 api、web、worker 各サービスのロググループ ARN を指定してください。"
  }
}

variable "task_cpu_limit" {
  description = "現行3サービスに必要な最大 Fargate CPU 単位。"
  type        = number

  validation {
    condition     = contains([256, 512, 1024, 2048, 4096, 8192, 16384], var.task_cpu_limit)
    error_message = "Fargate のタスク CPU 単位を指定してください。"
  }
}

variable "task_memory_limit" {
  description = "現行3サービスに必要な最大 Fargate メモリ MiB。"
  type        = number

  validation {
    condition     = var.task_memory_limit >= 512 && var.task_memory_limit <= 122880 && var.task_memory_limit % 512 == 0
    error_message = "Fargate のタスクメモリを MiB の整数で指定してください。"
  }
}
