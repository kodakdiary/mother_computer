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
    key          = "master/terraform.tfstate"
    region       = "ap-northeast-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region              = "ap-northeast-1"
  allowed_account_ids = ["481116707014"]

  default_tags {
    tags = {
      Project   = "travel-pulse"
      Stack     = "master"
      ManagedBy = "terraform"
    }
  }
}
