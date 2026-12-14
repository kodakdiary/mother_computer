# 変更の記録（AWS Config）の組み立ての試験（偽物の AWS＝mock_provider。AWS に触らない・0円）。
#   cd infra/modules/audit-log && terraform init -backend=false && terraform test
# 名前の形が参加者の拒否（ops/policy/participant-permset.json の DenyAuditLogStore＝tp-*-audit-*）と合うこと、
# 記録が ENI 以外の全資源・連続であること、配送先が公開されず Config だけが書けること、team1〜6 以外には置けないことを確かめる。

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "496744632741" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_resource "aws_iam_service_linked_role" {
    defaults = { arn = "arn:aws:iam::496744632741:role/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::tp-team6-audit-496744632741" }
  }
}

run "team6" {
  command = apply
  variables {
    name = "tp-team6"
  }
  assert {
    condition     = aws_s3_bucket.audit.bucket == "tp-team6-audit-496744632741" && can(regex("^tp-.*-audit-.*$", aws_s3_bucket.audit.bucket))
    error_message = "配送先の名前が DenyAuditLogStore の形（tp-*-audit-*）と違う"
  }
  assert {
    condition     = aws_config_configuration_recorder.audit.name == "tp-team6-audit" && aws_config_configuration_recorder_status.audit.is_enabled
    error_message = "記録が有効でない"
  }
  assert {
    condition = (
      aws_config_configuration_recorder.audit.recording_group[0].all_supported == false &&
      aws_config_configuration_recorder.audit.recording_group[0].recording_strategy[0].use_only == "EXCLUSION_BY_RESOURCE_TYPES" &&
      toset(aws_config_configuration_recorder.audit.recording_group[0].exclusion_by_resource_types[0].resource_types) == toset(["AWS::EC2::NetworkInterface"]) &&
      aws_config_configuration_recorder.audit.recording_mode[0].recording_frequency == "CONTINUOUS"
    )
    error_message = "記録の範囲が「ENI 以外の全資源・連続」でない"
  }
  assert {
    condition     = aws_config_configuration_recorder.audit.role_arn == "arn:aws:iam::496744632741:role/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig"
    error_message = "記録の役割がサービスにつながった役割でない"
  }
  assert {
    condition = (
      aws_s3_bucket_public_access_block.audit.block_public_acls && aws_s3_bucket_public_access_block.audit.block_public_policy &&
      aws_s3_bucket_public_access_block.audit.ignore_public_acls && aws_s3_bucket_public_access_block.audit.restrict_public_buckets
    )
    error_message = "配送先が公開を止めていない"
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_s3_bucket_policy.audit.policy).Statement :
      s.Effect == "Deny" || (s.Principal == { Service = "config.amazonaws.com" } && s.Condition.StringEquals["AWS:SourceAccount"] == "496744632741")
    ])
    error_message = "配送先の許可が Config（自分のアカウントから）のほかに開いている"
  }
  assert {
    condition     = aws_config_delivery_channel.audit.s3_bucket_name == aws_s3_bucket.audit.bucket
    error_message = "配送先が記録の S3 でない"
  }
}

run "existing_service_linked_role" {
  command = plan
  variables {
    name                       = "tp-team1"
    create_service_linked_role = false
  }
  assert {
    condition     = length(aws_iam_service_linked_role.config) == 0
    error_message = "既にある役割を作ろうとしている"
  }
}

run "not_master" {
  command = plan
  variables {
    name = "tp-master"
  }
  expect_failures = [var.name]
}
