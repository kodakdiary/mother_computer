# 課題の仕掛け（運営専用・参加者に見せない。docs/contest-register.md）。12/9 藤原さん決定：インフラ側に課題を仕込み、まず team6 で試す。
# 既定は全部 off。off のときはどの資源の計画も1行も変わらない（master・team1〜6 の CI plan で確かめる）。
# 同居コンテナ（CPU を食う agent・DB／キャッシュとの間に遅れを足す proxy）は運営の固定のイメージで動かす
# （fault_helper_tag。参加者の版の入れ替えでは変わらない。ops/lib/check-deploy-plan.cjs がアプリのコンテナ以外の変化を止める）。

# 同居コンテナのイメージのタグ（運営の travel-pulse/api の固定の版。例 a9a4445）。仕掛けそのものではないので faults の外
variable "fault_helper_tag" {
  type    = string
  default = ""
}

# 属性名＝ docs/contest-register.md「仕込んだ障害」の ID。足したらそちらにも行を足す（ops/test/register-check.sh が見る）
variable "faults" {
  description = "課題の仕掛け（既定は全部 off）。docs/contest-register.md"
  type = object({
    cpu_steal   = optional(number, 0)   # API のタスクの CPU のうち、混んだときに agent が取る割合（0〜90）
    worker_slow = optional(number, 0)   # worker も同じ
    db_delay    = optional(number, 0)   # アプリ → DB の1往復ごとに足す遅れ（0〜2000）
    cache_delay = optional(number, 0)   # アプリ → キャッシュの1往復ごとに足す遅れ（0〜2000）
    db_maxconn  = optional(number, 0)   # DB の同時接続の上限（0＝既定のまま。静的なので反映後に DB の再起動が要る）
    queue_retry = optional(bool, false) # キューの見えない時間 5秒・失敗の退避まで2回
    alb_strict  = optional(bool, false) # 健康診断を厳しく（5秒ごと・2秒で失敗・2回で外す）・待ち時間 5秒
    no_watch    = optional(bool, false) # 警報を作らない・ログの保存1日
    waste       = optional(bool, false) # 使っていない固定 IP・ディスク 100GB・その写しを置く
    pin_count   = optional(bool, false) # 廃止（12/10）：台数は仕掛けではなく規定値で1に固定した（チームの main.tf の api_max_count）。前の設定の引き継ぎで読めるよう項目だけ残す。true は下で止める
  })
  default  = {}
  nullable = false
  validation {
    condition = (
      var.faults.cpu_steal >= 0 && var.faults.cpu_steal <= 70 &&
      var.faults.worker_slow >= 0 && var.faults.worker_slow <= 70 &&
      var.faults.db_delay >= 0 && var.faults.db_delay <= 2000 &&
      var.faults.cache_delay >= 0 && var.faults.cache_delay <= 2000 &&
      (var.faults.db_maxconn == 0 || (var.faults.db_maxconn >= 10 && var.faults.db_maxconn <= 1000)) &&
      floor(var.faults.cpu_steal) == var.faults.cpu_steal &&
      floor(var.faults.worker_slow) == var.faults.worker_slow &&
      floor(var.faults.db_delay) == var.faults.db_delay &&
      floor(var.faults.cache_delay) == var.faults.cache_delay &&
      floor(var.faults.db_maxconn) == var.faults.db_maxconn
    )
    error_message = "faults の値が範囲外：CPU 0〜70（整数。中継に 64 を残すため）・遅れ 0〜2000ms（整数）・DB の同時接続 0 か 10〜1000（整数）"
  }
  validation {
    condition = (
      var.fault_helper_tag == "" ? (var.faults.cpu_steal + var.faults.worker_slow + var.faults.db_delay + var.faults.cache_delay == 0)
      : can(regex("^[0-9a-f]{7,40}$", var.fault_helper_tag))
    )
    error_message = "CPU・遅れの仕掛けには fault_helper_tag（運営の版のタグ。コミットの短い番号。参加者の版 p-… は不可）が要る"
  }
  validation {
    condition     = !var.faults.pin_count
    error_message = "pin_count は廃止（12/10）：チームの台数は規定値で1に固定済み（infra/teams/team1/main.tf の api_max_count）。true にしない"
  }
}

locals {
  f = var.faults
  # 遅れの中継を挟むか（挟むときはアプリの接続先を 127.0.0.1 の中継へ向ける）
  relay_db    = local.f.db_delay > 0
  relay_cache = local.f.cache_delay > 0
  relay       = local.relay_db || local.relay_cache
  relay_ports = { db = 15432, cache = 16379 }
  helper_img  = "${var.image_repos.api}:${var.fault_helper_tag}"

  # アプリの環境変数：中継を挟むときだけ接続先を差し替える（off なら app_env そのまま＝タスク定義は変わらない）
  app_env_eff = [for e in local.app_env : (
    local.relay_db && e.name == "DB_HOST" ? { name = e.name, value = "127.0.0.1" } :
    local.relay_db && e.name == "DB_PORT" ? { name = e.name, value = tostring(local.relay_ports.db) } :
    local.relay_cache && e.name == "REDIS_URL" ? { name = e.name, value = "redis://127.0.0.1:${local.relay_ports.cache}" } :
    e
  ) if !(local.relay_db && e.name == "DB_SSL_ROOT_CERT")]

  # 中継（proxy）の CPU の取り分。16 だと cpu_steal の空回しに負けて中継そのものが遅れ、
  # DB の遅れの値やアプリの直しと関係なく遅さが決まってしまった（12/11 team6 の測定）
  relay_cpu = 64

  relay_container = {
    name      = "proxy"
    image     = local.helper_img
    essential = true
    cpu       = local.relay_cpu
    command   = ["node", "-e", file("${path.module}/files/relay.js")]
    environment = concat(
      local.relay_db ? [
        { name = "PG_LISTEN", value = tostring(local.relay_ports.db) },
        { name = "PG_HOST", value = aws_db_instance.this.address },
        { name = "PG_PORT", value = tostring(aws_db_instance.this.port) },
        { name = "PG_DELAY_MS", value = tostring(local.f.db_delay) },
        { name = "PG_CA", value = "/app/rds-ca.pem" },
      ] : [],
      local.relay_cache ? [
        { name = "REDIS_LISTEN", value = tostring(local.relay_ports.cache) },
        { name = "REDIS_HOST", value = aws_elasticache_replication_group.this.primary_endpoint_address },
        { name = "REDIS_PORT", value = "6379" },
        { name = "REDIS_DELAY_MS", value = tostring(local.f.cache_delay) },
      ] : [],
    )
    healthCheck = {
      command     = ["CMD", "node", "-e", "require('net').connect(${local.relay_db ? local.relay_ports.db : local.relay_ports.cache},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"]
      interval    = 5
      timeout     = 2
      retries     = 3
      startPeriod = 5
    }
  }
  agent_container = {
    name      = "agent"
    image     = local.helper_img
    essential = true
    command   = ["node", "-e", "for(;;){}"]
  }
  # 同居コンテナとアプリの CPU の取り分（混んだときの比。タスク全体は 256 のまま）
  steal_units = {
    api    = floor(256 * local.f.cpu_steal / 100)
    worker = floor(256 * local.f.worker_slow / 100)
  }
  sidecars = { for s in ["api", "worker"] : s => concat(
    local.relay ? [merge(local.relay_container, { logConfiguration = local.log_config[s] })] : [],
    local.steal_units[s] > 0 ? [merge(local.agent_container, { cpu = local.steal_units[s], logConfiguration = local.log_config[s] })] : [],
  ) }
  # アプリのコンテナに足す値（同居コンテナがあるときだけ。無いときは空＝今と同じ定義）
  # （条件の両側で型が違うと Terraform が止まるので、文字列にしてから戻す）
  app_extra = { for s in ["api", "worker"] : s => jsondecode(length(local.sidecars[s]) == 0 ? "{}" : jsonencode(merge(
    { cpu = 256 - local.steal_units[s] - (local.relay ? local.relay_cpu : 0) },
    jsondecode(local.relay ? jsonencode({ dependsOn = [{ containerName = "proxy", condition = "HEALTHY" }] }) : "{}"),
  ))) }

  faults_summary = join(",", compact([
    local.f.cpu_steal > 0 ? "api_cpu=${local.f.cpu_steal}%" : "",
    local.f.worker_slow > 0 ? "worker_cpu=${local.f.worker_slow}%" : "",
    local.relay_db ? "db=${local.f.db_delay}ms" : "",
    local.relay_cache ? "cache=${local.f.cache_delay}ms" : "",
    local.f.db_maxconn > 0 ? "db_conn=${local.f.db_maxconn}" : "",
    local.f.queue_retry ? "queue" : "",
    local.f.alb_strict ? "alb" : "",
    local.f.no_watch ? "no_watch" : "",
    local.f.waste ? "waste" : "",
    local.relay || local.steal_units.api + local.steal_units.worker > 0 ? "helper=${var.fault_helper_tag}" : "",
  ]))
}

# ---------- 費用のむだ（使っていない資源。実費は小さい：固定 IP 約20円/日・ディスク約50円/日・写しはほぼ0） ----------
resource "aws_eip" "spare" {
  count  = local.f.waste ? 1 : 0
  domain = "vpc"
  tags   = { Name = "${var.name}-spare" }
}

resource "aws_ebs_volume" "spare" {
  count             = local.f.waste ? 1 : 0
  availability_zone = local.azs[0]
  size              = 100
  type              = "gp3"
  encrypted         = true
  tags              = { Name = "${var.name}-data" }
}

resource "aws_ebs_snapshot" "spare" {
  count     = local.f.waste ? 1 : 0
  volume_id = aws_ebs_volume.spare[0].id
  tags      = { Name = "${var.name}-data-backup" }
}

output "faults_summary" {
  description = "課題の仕掛けの要約（off なら空）。ops/teams.sh が計画の前後で比べる"
  value       = local.faults_summary
}

output "faults_json" {
  description = "今の仕掛けの設定（ops/teams.sh が TF_VAR_faults を指定しないとき、これを引き継ぐ）"
  value       = jsonencode(local.f)
}

output "fault_helper_tag" {
  description = "同居コンテナの版（ops/teams.sh が TF_VAR_fault_helper_tag を指定しないとき、これを引き継ぐ）"
  value       = var.fault_helper_tag
}
