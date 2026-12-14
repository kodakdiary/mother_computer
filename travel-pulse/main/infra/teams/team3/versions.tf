# チーム環境（6チーム分）。中身は infra/teams/ の6つのフォルダで同じ。違うのは下の backend の key の1行だけ
# （backend には変数が使えないため。揃っているかは infra/teams/check-same.sh を terraform-plan で検査する）
terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  backend "s3" {
    bucket       = "travel-pulse-tfstate-481116707014"
    key          = "teams/team3/terraform.tfstate"
    region       = "ap-northeast-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region              = "ap-northeast-1"
  allowed_account_ids = [var.account_id]                               # 既定 481116707014（main.tf）
  profile             = var.aws_profile == "" ? null : var.aws_profile # 空＝環境変数 AWS_PROFILE

  default_tags {
    tags = {
      Project   = "travel-pulse"
      Stack     = basename(abspath(path.module)) # team1〜team6（フォルダ名）
      ManagedBy = "terraform"
    }
  }
}
