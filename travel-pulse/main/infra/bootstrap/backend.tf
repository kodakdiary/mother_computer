# 初回はローカル state で作成し、その後このバケットへ移した（terraform init -migrate-state）
terraform {
  backend "s3" {
    bucket       = "travel-pulse-tfstate-481116707014"
    key          = "bootstrap/terraform.tfstate"
    region       = "ap-northeast-1"
    encrypt      = true
    use_lockfile = true
  }
}
