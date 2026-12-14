# マスター環境（正常稼働する見本）。6チーム分は同じ部品（modules/app-env）で infra/teams にある

variable "allowed_cidrs" {
  description = "画面に入れる送信元 IP（例 [\"203.0.113.10/32\"]）。既定は空＝誰も入れない。apply 時に -var で渡す"
  type        = list(string)
  default     = []
}

variable "image_tag" {
  description = "動かすイメージのタグ（infra/shared の ECR に push 済みのもの）。空のあいだアプリは0台"
  type        = string
  default     = ""
}

variable "partner_portal" {
  description = "ホテル事業者別の管理画面（既定 false＝本部の管理画面だけ）。ops/teams.sh は渡さない。on で計画するときだけ TF_VAR_partner_portal=true"
  type        = bool
  default     = false
}

variable "edge_auth" {
  description = "入口のパスワード（CloudFront＋チームごとの Basic 認証。既定 false＝今と同じ）。ops/teams.sh は渡さない。on で計画するときだけ TF_VAR_edge_auth=true（docs/edge-auth.md）"
  type        = bool
  default     = false
}

variable "watch" {
  description = "運営の見張り（docs/watch.md）。既定は off。ops/teams.sh は TF_VAR_watch が無ければ今の設定（state の watch_json）を引き継ぐ"
  type        = any
  default     = {}
}

variable "nat_mode" {
  description = "none / single（費用の判断は STATUS.md の要決定を参照）"
  type        = string
  default     = "none"
}

data "aws_caller_identity" "current" {}

locals {
  registry = "${data.aws_caller_identity.current.account_id}.dkr.ecr.ap-northeast-1.amazonaws.com"
}

module "env" {
  source = "../modules/app-env"

  name          = "tp-master"
  vpc_cidr      = "10.0.0.0/16"
  nat_mode      = var.nat_mode
  allowed_cidrs = var.allowed_cidrs
  image_tag     = var.image_tag
  image_repos = {
    api   = "${local.registry}/travel-pulse/api"
    web   = "${local.registry}/travel-pulse/web"
    watch = "${local.registry}/travel-pulse/watch"
  }
  # 12/10 までは立てて消すを繰り返す。常時起動に切り替えるときに false（削除保護・最終スナップショット）
  ephemeral = true

  # 大会前に決める値（master と team1 を同じ値に。team1 を直したら sync.sh）
  seed_on_start               = true
  api_count                   = 1
  api_max_count               = 4
  booking_rate_limit_per_min  = 0
  feedback_rate_limit_per_min = 5
  partner_portal              = var.partner_portal
  edge_auth                   = var.edge_auth
  watch                       = var.watch
  watch_ops_account           = data.aws_caller_identity.current.account_id
}

output "url" {
  value = module.env.url
}

output "user_pool_id" {
  value = module.env.user_pool_id
}

output "cluster_name" {
  value = module.env.cluster_name
}

output "edge_url" {
  value = module.env.edge_url
}

output "edge_kvs_arn" {
  value = module.env.edge_kvs_arn
}

output "watch_summary" {
  value = module.env.watch_summary
}

output "watch_json" {
  value = module.env.watch_json
}
