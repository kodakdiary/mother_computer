# チーム環境。マスター（infra/master）と同じ部品 modules/app-env を呼ぶ。
# チームごとに別の state にしている：大会中に1チームだけ作り直しても、他チームが直した内容を巻き戻さない
# 立て方・消し方は docs/teams-runbook.md

# チーム名と番号はフォルダ名（team1〜team6）から決める。6フォルダの main.tf は1文字も違わない
# （以前は番号を手で書いていて、書き換え漏れで全チームが同じ VPC 範囲になっても気づけなかった＝敵対的レビュー）
# フォルダ名が team1〜team6 でなければ regex が失敗して plan が止まる
locals {
  team = basename(abspath(path.module))
  n    = tonumber(regex("^team([1-6])$", local.team)[0]) # VPC の範囲（10.1n.0.0/16）を決める。マスターは 10.0.0.0/16
}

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

variable "faults" {
  description = "課題の仕掛け（運営専用。docs/contest-register.md）。既定は全部 off。ops/teams.sh は TF_VAR_faults が無ければ今の設定（state の faults_json）を引き継ぐ"
  type        = any
  default     = {}
}

variable "fault_helper_tag" {
  description = "課題の仕掛けの同居コンテナの版（運営の版のタグ）。ops/teams.sh は TF_VAR_fault_helper_tag が無ければ今の設定を引き継ぐ"
  type        = string
  default     = ""
}

variable "watch" {
  description = "運営の見張り（docs/watch.md）。既定は off。ops/teams.sh は TF_VAR_watch が無ければ今の設定（state の watch_json）を引き継ぐ"
  type        = any
  default     = {}
}

variable "nat_mode" {
  description = "none / single（費用の判断は docs/kodaka-agenda.md の要決定を参照）"
  type        = string
  default     = "none"
}

# 配備先のアカウントと認証（チーム別アカウント案。docs/plan-accounts.md P2）
# ops/teams.sh が ops/envs.conf から渡す。既定は今の単一アカウント案と同じ（何も渡さなければ今までどおり）
variable "account_id" {
  description = "資源を作るアカウント。provider の allowed_account_ids になる（違うアカウントに入っていれば plan が止まる）"
  type        = string
  default     = "481116707014"
  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id は12桁の数字。"
  }
}

variable "aws_profile" {
  description = "資源を作る認証の SSO プロファイル。空なら環境変数 AWS_PROFILE（state と同じ認証＝今と同じ）。ops/teams.sh は毎回 -var で渡す"
  type        = string
  default     = ""
  validation {
    condition     = can(regex("^[A-Za-z0-9._-]*$", var.aws_profile))
    error_message = "aws_profile は英数字と . _ - だけ（空可）。"
  }
}

variable "registry_account_id" {
  description = "アプリの置き場（ECR）のアカウント。空なら配備先と同じ（今と同じ）。チーム別アカウント案では運営アカウント"
  type        = string
  default     = ""
  validation {
    condition     = var.registry_account_id == "" || can(regex("^[0-9]{12}$", var.registry_account_id))
    error_message = "registry_account_id は空か12桁の数字。"
  }
}

data "aws_caller_identity" "current" {}

locals {
  registry = "${var.registry_account_id != "" ? var.registry_account_id : data.aws_caller_identity.current.account_id}.dkr.ecr.ap-northeast-1.amazonaws.com"
}

module "env" {
  source = "../../modules/app-env"

  name          = "tp-${local.team}"
  vpc_cidr      = "10.${10 + local.n}.0.0/16"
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
  api_max_count               = 1 # 規定値：台数は1に固定・自動で増やさない（12/9 藤原さん。master は 4 のまま。check-same.sh が見る）
  booking_rate_limit_per_min  = 0
  feedback_rate_limit_per_min = 5
  partner_portal              = var.partner_portal
  edge_auth                   = var.edge_auth
  scenario_runner_cidr        = local.team == "team6" ? "10.16.20.0/28" : null # Team06の既設経路を維持。変数の渡し忘れで撤去しない。
  faults                      = var.faults
  fault_helper_tag            = var.fault_helper_tag
  watch                       = var.watch
  watch_ops_account           = var.registry_account_id != "" ? var.registry_account_id : data.aws_caller_identity.current.account_id
}

# AWS 上の変更の記録（AWS Config。運営専用。大会の後に ops/infra-timeline.sh で年表にする。12/12 小鷹さんの依頼）
# master には置かない（チームのアカウントだけ）。参加者に触らせない権限は DenyAuditAndBudgetChanges・DenyAuditLogStore
module "audit" {
  source = "../../modules/audit-log"
  name   = "tp-${local.team}"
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

output "faults_summary" {
  value = module.env.faults_summary
}

output "faults_json" {
  value = module.env.faults_json
}

output "fault_helper_tag" {
  value = module.env.fault_helper_tag
}

output "watch_summary" {
  value = module.env.watch_summary
}

output "watch_json" {
  value = module.env.watch_json
}
