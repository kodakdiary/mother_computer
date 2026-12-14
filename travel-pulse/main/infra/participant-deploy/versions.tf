terraform {
  required_version = ">= 1.10.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  backend "s3" {
    bucket       = "travel-pulse-tfstate-481116707014"
    region       = "ap-northeast-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region              = local.region
  allowed_account_ids = [var.account_id]
  profile             = var.aws_profile

  default_tags {
    tags = {
      Project   = "travel-pulse"
      Stack     = "participant-deploy-${var.team}"
      ManagedBy = "terraform"
    }
  }
}
