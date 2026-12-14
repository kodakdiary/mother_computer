# アプリ：ECS（Fargate）で API・画面・worker を動かす
data "aws_region" "current" {}

locals {
  region  = data.aws_region.current.region
  running = var.image_tag != ""
  tag     = local.running ? var.image_tag : "none"
  log_groups = {
    api    = "/${var.name}/api"
    web    = "/${var.name}/web"
    worker = "/${var.name}/worker"
  }
  # ロググループを参照して依存関係を作る（作る前にタスクが起動しない・消すときは後に消える）
  log_config = { for k, v in local.log_groups : k => {
    logDriver = "awslogs"
    options = {
      awslogs-group         = aws_cloudwatch_log_group.this[k].name
      awslogs-region        = local.region
      awslogs-stream-prefix = k
    }
  } }
  # API と worker の共通設定（秘密以外）
  app_env = concat([
    { name = "NODE_ENV", value = "production" }, # production では開発用の固定トークンでは起動できない
    { name = "DB_HOST", value = aws_db_instance.this.address },
    { name = "DB_PORT", value = tostring(aws_db_instance.this.port) },
    { name = "DB_NAME", value = aws_db_instance.this.db_name },
    { name = "DB_USER", value = aws_db_instance.this.username },
    { name = "DB_SSL_ROOT_CERT", value = "/app/rds-ca.pem" },
    { name = "REDIS_URL", value = "rediss://${aws_elasticache_replication_group.this.primary_endpoint_address}:6379" },
    { name = "SQS_QUEUE_URL", value = aws_sqs_queue.events.url },
    { name = "AWS_REGION", value = local.region },
    { name = "AUTH_MODE", value = "cognito" },
    { name = "COGNITO_USER_POOL_ID", value = aws_cognito_user_pool.this.id },
    { name = "COGNITO_CLIENT_ID", value = aws_cognito_user_pool_client.web.id },
    { name = "COGNITO_EXTRA_CLIENT_IDS", value = aws_cognito_user_pool_client.ops.id },
    { name = "TRUST_PROXY_HOPS", value = "1" }, # ALB の1段だけ信用
    ],
    # 回数制限は、アプリの既定と同じ値なら渡さない（タスク定義を変えない）
    var.booking_rate_limit_per_min == 0 ? [] : [{ name = "BOOKING_RATE_LIMIT_PER_MIN", value = tostring(var.booking_rate_limit_per_min) }],
    var.feedback_rate_limit_per_min == 5 ? [] : [{ name = "FEEDBACK_RATE_LIMIT_PER_MIN", value = tostring(var.feedback_rate_limit_per_min) }],
    # 事業者別の管理画面は on のときだけ渡す（off のときはタスク定義を変えない）
    var.partner_portal ? [{ name = "PARTNER_PORTAL", value = "on" }] : [],
  )
  # 秘密は Secrets Manager から起動時に注入（タスク定義には ARN だけ）
  app_secrets = [
    { name = "DB_PASSWORD", valueFrom = "${aws_db_instance.this.master_user_secret[0].secret_arn}:password::" },
  ]
  runtime = {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
}

resource "aws_cloudwatch_log_group" "this" {
  for_each          = local.log_groups
  name              = each.value
  retention_in_days = local.f.no_watch ? 1 : var.log_retention_days # faults.tf
}

resource "aws_ecs_cluster" "this" {
  name = var.name
  setting {
    name  = "containerInsights"
    value = "disabled" # 有料のため既定は無効。障害調査で要るなら enhanced に
  }
}

# ---------- 権限 ----------
data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# 起動用（イメージ取得・ログ・秘密の読み出し）
resource "aws_iam_role" "execution" {
  name               = "${var.name}-ecs-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secrets" {
  name = "read-app-secrets"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue"]
      Resource = [aws_db_instance.this.master_user_secret[0].secret_arn]
    }]
  })
}

# アプリ本体用（SQS だけ）
resource "aws_iam_role" "task" {
  name               = "${var.name}-ecs-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy" "task_sqs" {
  name = "events-queue"
  role = aws_iam_role.task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
      Resource = aws_sqs_queue.events.arn
    }]
  })
}

# ---------- タスク定義 ----------
resource "aws_ecs_task_definition" "api" {
  family                   = "${var.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  runtime_platform {
    operating_system_family = local.runtime.operating_system_family
    cpu_architecture        = local.runtime.cpu_architecture
  }
  # アプリのコンテナは必ず先頭（ops の道具は containerDefinitions[0] を見る）。同居コンテナは faults.tf（off なら無い）
  container_definitions = jsonencode(concat([merge({
    name         = "api"
    image        = "${var.image_repos.api}:${local.tag}"
    essential    = true
    portMappings = [{ containerPort = 3000, protocol = "tcp" }]
    environment = concat(local.app_env_eff, [
      { name = "PORT", value = "3000" },
      { name = "MIGRATE_ON_START", value = "true" },
      { name = "SEED_ON_START", value = tostring(var.seed_on_start) },
    ])
    secrets          = local.app_secrets
    logConfiguration = local.log_config.api
  }, local.app_extra.api)], local.sidecars.api))
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${var.name}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  runtime_platform {
    operating_system_family = local.runtime.operating_system_family
    cpu_architecture        = local.runtime.cpu_architecture
  }
  container_definitions = jsonencode(concat([merge({
    name             = "worker"
    image            = "${var.image_repos.api}:${local.tag}"
    essential        = true
    command          = ["node", "src/worker.ts"]
    environment      = local.app_env_eff
    secrets          = local.app_secrets
    logConfiguration = local.log_config.worker
  }, local.app_extra.worker)], local.sidecars.worker))
}

resource "aws_ecs_task_definition" "web" {
  family                   = "${var.name}-web"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn
  runtime_platform {
    operating_system_family = local.runtime.operating_system_family
    cpu_architecture        = local.runtime.cpu_architecture
  }
  container_definitions = jsonencode([{
    name         = "web"
    image        = "${var.image_repos.web}:${local.tag}"
    essential    = true
    portMappings = [{ containerPort = 8080, protocol = "tcp" }]
    # AWS では ALB が /api を API へ直接送るので nginx の中継先は使われない（起動時の名前解決で落ちない値）
    environment      = [{ name = "API_UPSTREAM", value = "http://127.0.0.1:3000" }]
    logConfiguration = local.log_config.web
  }])
}

# ---------- サービス ----------
# 注意：apply すると台数が api_count に戻る（自動で増えた分が減る）。負荷試験の最中に apply しない
resource "aws_ecs_service" "api" {
  name                              = "api"
  cluster                           = aws_ecs_cluster.this.id
  task_definition                   = aws_ecs_task_definition.api.arn
  launch_type                       = "FARGATE"
  desired_count                     = local.running ? var.api_count : 0
  health_check_grace_period_seconds = 60
  network_configuration {
    subnets          = local.app_subnets
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = local.app_public_ip
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 3000
  }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  depends_on = [aws_lb_listener_rule.api]
}

resource "aws_ecs_service" "web" {
  name            = "web"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.web.arn
  launch_type     = "FARGATE"
  desired_count   = local.running ? var.web_count : 0
  network_configuration {
    subnets          = local.app_subnets
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = local.app_public_ip
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.web.arn
    container_name   = "web"
    container_port   = 8080
  }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  depends_on = [aws_lb_listener.http]
}

resource "aws_ecs_service" "worker" {
  name            = "worker"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.worker.arn
  launch_type     = "FARGATE"
  desired_count   = local.running ? var.worker_count : 0
  network_configuration {
    subnets          = local.app_subnets
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = local.app_public_ip
  }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
}

# ---------- API の自動増減（CPU 60% を目安に api_count〜api_max_count 台） ----------
resource "aws_appautoscaling_target" "api" {
  count              = local.running ? 1 : 0
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.this.name}/${aws_ecs_service.api.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.api_count
  max_capacity       = var.api_max_count # チームは規定値で api_count と同じ 1（台数を増やさない。docs/contest-register.md の fixed_api_max_count）
}

resource "aws_appautoscaling_policy" "api_cpu" {
  count              = local.running ? 1 : 0
  name               = "${var.name}-api-cpu"
  service_namespace  = aws_appautoscaling_target.api[0].service_namespace
  resource_id        = aws_appautoscaling_target.api[0].resource_id
  scalable_dimension = aws_appautoscaling_target.api[0].scalable_dimension
  policy_type        = "TargetTrackingScaling"
  target_tracking_scaling_policy_configuration {
    target_value       = 60
    scale_in_cooldown  = 120
    scale_out_cooldown = 30
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
