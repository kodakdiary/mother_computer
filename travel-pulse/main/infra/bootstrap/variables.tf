variable "aws_account_id" {
  description = "大会用 AWS アカウント（mc-techcon-2026）"
  type        = string
  default     = "481116707014"
}

variable "github_sub_prefix" {
  description = <<-EOT
    GitHub OIDC トークンの sub の先頭部分。
    このリポジトリは immutable subject（ID 入り）が有効なので
    `gh api repos/fujiken-mc/travel-pulse/actions/oidc/customization/sub` の sub_claim_prefix と一致させる。
    リポジトリを別の Owner へ移したらここを書き換えて apply し直す。
  EOT
  type        = string
  default     = "repo:fujiken-mc@247503713/travel-pulse@1472550866"
}

variable "state_bucket_name" {
  description = "Terraform の状態ファイルを置く S3 バケット"
  type        = string
  default     = "travel-pulse-tfstate-481116707014"
}
