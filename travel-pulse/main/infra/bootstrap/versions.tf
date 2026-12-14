terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = "ap-northeast-1"

  # 大会用アカウント以外（本番など）で誤って実行したら止める
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project   = "travel-pulse"
      Stack     = "bootstrap"
      ManagedBy = "terraform"
    }
  }
}
