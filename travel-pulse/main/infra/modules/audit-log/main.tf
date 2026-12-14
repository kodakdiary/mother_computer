# AWS 上の変更の記録（運営専用。大会の後に「どのチームが何を作った・消した・変えた」をたどる。12/12 小鷹さんの依頼）
# チームのアカウントに AWS Config の記録を置き、構成の変化（変更の前後）を残す。誰が操作したかは CloudTrail の Event history（90日・管理イベント）で見る。
#   年表を作る道具：ops/infra-timeline.sh（docs/scoring-runbook.md）
#   参加者に触らせない：ops/policy/participant-permset.json の DenyAuditAndBudgetChanges（記録の停止・削除・変更）と
#   DenyAuditLogStore（配送先 S3 の読み書き・削除）。docs/contest-register.md「運営の仕組み」の audit_config・audit_store
# 記録しないもの：AWS::EC2::NetworkInterface（見張りが5分ごとに起動するタスクの ENI が1日約300回作られて消える＝費用の大半が
#   ENI になる。ENI を作る・消す操作は CloudTrail に残る）。リージョンは東京だけ（IAM などのグローバル資源もここで1回だけ記録する）

variable "name" {
  description = "環境名（例 tp-team6）。記録の名前と配送先 S3 の名前の頭に付く"
  type        = string
  validation {
    condition     = can(regex("^tp-team[1-6]$", var.name))
    error_message = "tp-team1〜tp-team6 だけ（master・運営アカウントには置かない）"
  }
}

variable "create_service_linked_role" {
  description = "Config のサービスにつながった役割（AWSServiceRoleForConfig）を作る。アカウントに既にあれば false"
  type        = bool
  default     = true
}

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  account = data.aws_caller_identity.current.account_id
  bucket  = "${var.name}-audit-${local.account}" # 名前の形は ops/policy/participant-permset.json の DenyAuditLogStore（tp-*-audit-*）と同じ
  slr_arn = "arn:${data.aws_partition.current.partition}:iam::${local.account}:role/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig"
}

resource "aws_iam_service_linked_role" "config" {
  count            = var.create_service_linked_role ? 1 : 0
  aws_service_name = "config.amazonaws.com"
}

# 配送先（チームのアカウントの S3。参加者は DenyAuditLogStore で読むのも消すのもできない）。
# Config の履歴そのものは S3 とは別に Config の中に残る（既定の保存期間 7 年）ので、S3 は控え
resource "aws_s3_bucket" "audit" {
  bucket        = local.bucket
  force_destroy = true # 大会の後にチームの環境を消すとき一緒に消す（消す前に ops/infra-timeline.sh を流して ops/.out に残す）
}

resource "aws_s3_bucket_public_access_block" "audit" {
  bucket                  = aws_s3_bucket.audit.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "audit" {
  bucket = aws_s3_bucket.audit.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_policy" "audit" {
  bucket = aws_s3_bucket.audit.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "ConfigCheckAcl"
        Effect    = "Allow"
        Principal = { Service = "config.amazonaws.com" }
        Action    = ["s3:GetBucketAcl", "s3:ListBucket"]
        Resource  = aws_s3_bucket.audit.arn
        Condition = { StringEquals = { "AWS:SourceAccount" = local.account } }
      },
      {
        Sid       = "ConfigWrite"
        Effect    = "Allow"
        Principal = { Service = "config.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.audit.arn}/AWSLogs/${local.account}/Config/*"
        Condition = { StringEquals = { "s3:x-amz-acl" = "bucket-owner-full-control", "AWS:SourceAccount" = local.account } }
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.audit.arn, "${aws_s3_bucket.audit.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.audit]
}

resource "aws_config_configuration_recorder" "audit" {
  name     = "${var.name}-audit"
  role_arn = var.create_service_linked_role ? aws_iam_service_linked_role.config[0].arn : local.slr_arn

  recording_group {
    all_supported = false
    exclusion_by_resource_types {
      resource_types = ["AWS::EC2::NetworkInterface"]
    }
    recording_strategy {
      use_only = "EXCLUSION_BY_RESOURCE_TYPES"
    }
  }

  recording_mode {
    recording_frequency = "CONTINUOUS"
  }
}

resource "aws_config_delivery_channel" "audit" {
  name           = "${var.name}-audit"
  s3_bucket_name = aws_s3_bucket.audit.bucket
  depends_on     = [aws_config_configuration_recorder.audit, aws_s3_bucket_policy.audit]
}

resource "aws_config_configuration_recorder_status" "audit" {
  name       = aws_config_configuration_recorder.audit.name
  is_enabled = true
  depends_on = [aws_config_delivery_channel.audit]
}

output "recorder_name" {
  value = aws_config_configuration_recorder.audit.name
}

output "bucket" {
  value = aws_s3_bucket.audit.bucket
}
