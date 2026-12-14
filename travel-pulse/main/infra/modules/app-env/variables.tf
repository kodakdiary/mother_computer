# 1つの環境（マスター or 各チーム）を作る部品。マスターで完成させ、チーム分は同じ部品を呼ぶ

variable "name" {
  description = "環境名（リソース名の頭に付く）。例: tp-master"
  type        = string
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,19}[a-z0-9]$", var.name)) && !strcontains(var.name, "--")
    error_message = "英小文字・数字・ハイフン3〜21文字（末尾ハイフン・連続ハイフン不可）"
  }
}

variable "vpc_cidr" {
  type    = string
  default = "10.0.0.0/16"
}

variable "nat_mode" {
  description = "none＝NAT なし（アプリを公開サブネットに置き、入口は ALB だけ許可）／single＝NAT 1台（アプリを非公開サブネットへ。月約7千円増）"
  type        = string
  default     = "none"
  validation {
    condition     = contains(["none", "single"], var.nat_mode)
    error_message = "none か single"
  }
}

variable "allowed_cidrs" {
  description = "画面（ALB）に入れる送信元。開発中は運営の IP だけにする。空なら誰も入れない"
  type        = list(string)
}

variable "image_repos" {
  description = "コンテナイメージの置き場（infra/shared の ECR）。watch は運営の見張り（watch.tf。off なら使わない）"
  type        = object({ api = string, web = string, watch = optional(string, "") })
}

variable "image_tag" {
  description = "動かすイメージのタグ。空のあいだはアプリを0台にする（イメージを置く前に apply できるように）"
  type        = string
  default     = ""
}

variable "api_count" {
  description = "API の最小台数（混雑時は api_max_count まで自動で増える）"
  type        = number
  default     = 1
  validation {
    condition     = var.api_count >= 1 && floor(var.api_count) == var.api_count
    error_message = "1以上の整数にしてください。"
  }
}

variable "api_max_count" {
  description = "API の自動増減の上限（api_count 以上。この大小は infra/teams/check-same.sh が見る）"
  type        = number
  default     = 4
  validation {
    condition     = var.api_max_count >= 1 && floor(var.api_max_count) == var.api_max_count
    error_message = "1以上の整数にしてください。"
  }
}

variable "web_count" {
  type    = number
  default = 1
}

variable "worker_count" {
  type    = number
  default = 1
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.micro"
}

variable "cache_node_type" {
  type    = string
  default = "cache.t4g.micro"
}

variable "ephemeral" {
  description = "true＝短時間だけ立てて消す前提（DB の最終スナップショットを取らない・削除保護なし）"
  type        = bool
  default     = true
}

variable "log_retention_days" {
  type    = number
  default = 14
}

variable "seed_on_start" {
  description = "起動のたびに、見本データ（ホテル・在庫・セール）のうち無いものだけを入れる"
  type        = bool
  default     = true
}

variable "booking_rate_limit_per_min" {
  description = "予約の回数制限（送信元ごと・1分。0＝制限なし）"
  type        = number
  default     = 0
  validation {
    condition     = var.booking_rate_limit_per_min >= 0 && floor(var.booking_rate_limit_per_min) == var.booking_rate_limit_per_min
    error_message = "0以上の整数にしてください。"
  }
}

variable "partner_portal" {
  description = "ホテル事業者別の管理画面（12/4 A 案）。false（既定）のときはタスク定義に何も足さない＝今と同じ"
  type        = bool
  default     = false
}

variable "feedback_rate_limit_per_min" {
  description = "口コミ投稿・お問い合わせの回数制限（送信元ごと・1分。それぞれ別の枠）"
  type        = number
  default     = 5
  validation {
    condition     = var.feedback_rate_limit_per_min >= 1 && floor(var.feedback_rate_limit_per_min) == var.feedback_rate_limit_per_min
    error_message = "1以上の整数にしてください。"
  }
}

variable "edge_auth" {
  description = "入口のパスワード（CloudFront＋チームごとの Basic 認証。docs/edge-auth.md）。false（既定）のときは何も作らない＝今と同じ"
  type        = bool
  default     = false
  validation {
    # ALB の規則に運営の IP を4つずつ書く。規則の番号 3〜8 に収まるのは12個まで（10 は既存の /api/*）
    condition     = !var.edge_auth || length(var.allowed_cidrs) <= 12
    error_message = "edge_auth のときの allowed_cidrs は12個まで。"
  }
}
