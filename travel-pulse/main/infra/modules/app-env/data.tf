# データ：PostgreSQL（RDS）・Valkey（ElastiCache）・SQS（本体と退避先）・秘密の置き場

# ---------- RDS ----------
resource "aws_db_subnet_group" "this" {
  name       = var.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_parameter_group" "this" {
  name   = "${var.name}-pg17"
  family = "postgres17"
  # 0.5秒以上かかった SQL をログに出す（遅い処理を見つける手がかり）
  parameter {
    name  = "log_min_duration_statement"
    value = "500"
  }
  # 課題の仕掛け（faults.tf）。静的なので、反映後に DB の再起動が要る（docs/contest-register.md）
  dynamic "parameter" {
    for_each = local.f.db_maxconn > 0 ? [local.f.db_maxconn] : []
    content {
      name         = "max_connections"
      value        = tostring(parameter.value)
      apply_method = "pending-reboot"
    }
  }
}

resource "aws_db_instance" "this" {
  identifier     = "${var.name}-db"
  engine         = "postgres"
  engine_version = "17"
  instance_class = var.db_instance_class

  allocated_storage = 20
  storage_type      = "gp3"
  storage_encrypted = true

  db_name  = "travelpulse"
  username = "travelpulse"
  # パスワードは RDS が作って Secrets Manager に置く（Terraform の state にもコードにも残らない）
  manage_master_user_password = true

  db_subnet_group_name   = aws_db_subnet_group.this.name
  parameter_group_name   = aws_db_parameter_group.this.name
  vpc_security_group_ids = [aws_security_group.data.id]
  publicly_accessible    = false
  multi_az               = false

  backup_retention_period    = 1
  auto_minor_version_upgrade = true
  apply_immediately          = true
  deletion_protection        = !var.ephemeral
  skip_final_snapshot        = var.ephemeral
  final_snapshot_identifier  = var.ephemeral ? null : "${var.name}-db-final"
  copy_tags_to_snapshot      = true # 最終スナップショットにも Stack タグを付ける（タグで探して消し忘れに気づけるように）
}

# ---------- Valkey（キャッシュ・回数制限） ----------
resource "aws_elasticache_subnet_group" "this" {
  name       = var.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_elasticache_replication_group" "this" {
  replication_group_id       = "${var.name}-cache"
  description                = "travel-pulse cache"
  engine                     = "valkey"
  engine_version             = "8.0"
  node_type                  = var.cache_node_type
  num_cache_clusters         = 1
  parameter_group_name       = "default.valkey8"
  port                       = 6379
  subnet_group_name          = aws_elasticache_subnet_group.this.name
  security_group_ids         = [aws_security_group.data.id]
  automatic_failover_enabled = false
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true
  apply_immediately          = true
}

# ---------- SQS（予約イベント → 売上集計） ----------
resource "aws_sqs_queue" "dlq" {
  name                      = "${var.name}-events-dlq"
  message_retention_seconds = 1209600 # 14日
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "events" {
  name                       = "${var.name}-events"
  visibility_timeout_seconds = local.f.queue_retry ? 5 : 30 # faults.tf
  message_retention_seconds  = 345600                       # 4日
  receive_wait_time_seconds  = 10
  sqs_managed_sse_enabled    = true
  # 5回処理に失敗したメッセージは退避先へ（ローカルの elasticmq.conf と同じ）
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = local.f.queue_retry ? 2 : 5 # faults.tf
  })
}
