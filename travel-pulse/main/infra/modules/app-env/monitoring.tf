# 監視：異常に気づくための警報（通知先は未設定。CloudWatch の画面で赤くなる）
# 通知先（メール・Slack 等）と閾値は運営と決める（要決定）

locals {
  alb_dim = { LoadBalancer = aws_lb.this.arn_suffix }
}

resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  count               = local.f.no_watch ? 0 : 1 # faults.tf
  alarm_name          = "${var.name}-alb-5xx"
  alarm_description   = "アプリが 5xx を返している（1分に10件以上が2回続いた）"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = local.alb_dim
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 10
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "api_unhealthy" {
  count               = local.f.no_watch ? 0 : 1 # faults.tf
  alarm_name          = "${var.name}-api-unhealthy"
  alarm_description   = "ALB から見て不健康な API がいる"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "UnHealthyHostCount"
  dimensions          = merge(local.alb_dim, { TargetGroup = aws_lb_target_group.api.arn_suffix })
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "api_latency" {
  count               = local.f.no_watch ? 0 : 1 # faults.tf
  alarm_name          = "${var.name}-api-latency-p95"
  alarm_description   = "応答が遅い（p95 が1秒超えを3分続いた）"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  dimensions          = merge(local.alb_dim, { TargetGroup = aws_lb_target_group.api.arn_suffix })
  extended_statistic  = "p95"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "dlq" {
  count               = local.f.no_watch ? 0 : 1 # faults.tf
  alarm_name          = "${var.name}-events-dlq"
  alarm_description   = "処理できない予約イベントが退避先に溜まった（売上集計が欠ける）"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.dlq.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "queue_age" {
  count               = local.f.no_watch ? 0 : 1 # faults.tf
  alarm_name          = "${var.name}-events-age"
  alarm_description   = "売上集計が遅れている（一番古いイベントが2分以上待っている）"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = aws_sqs_queue.events.name }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 120
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "db_cpu" {
  count               = local.f.no_watch ? 0 : 1 # faults.tf
  alarm_name          = "${var.name}-db-cpu"
  alarm_description   = "DB の CPU が高い（80%超えを5分続いた）"
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.this.identifier }
  statistic           = "Average"
  period              = 60
  evaluation_periods  = 5
  threshold           = 80
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_metric_alarm" "db_storage" {
  count               = local.f.no_watch ? 0 : 1 # faults.tf
  alarm_name          = "${var.name}-db-storage"
  alarm_description   = "DB の空き容量が2GB未満"
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.this.identifier }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 2 * 1024 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "notBreaching"
}

# 課題の仕掛け（faults.tf の no_watch）で count を付けた。今ある警報は消さずに番号つきへ移す
moved {
  from = aws_cloudwatch_metric_alarm.alb_5xx
  to   = aws_cloudwatch_metric_alarm.alb_5xx[0]
}

moved {
  from = aws_cloudwatch_metric_alarm.api_unhealthy
  to   = aws_cloudwatch_metric_alarm.api_unhealthy[0]
}

moved {
  from = aws_cloudwatch_metric_alarm.api_latency
  to   = aws_cloudwatch_metric_alarm.api_latency[0]
}

moved {
  from = aws_cloudwatch_metric_alarm.dlq
  to   = aws_cloudwatch_metric_alarm.dlq[0]
}

moved {
  from = aws_cloudwatch_metric_alarm.queue_age
  to   = aws_cloudwatch_metric_alarm.queue_age[0]
}

moved {
  from = aws_cloudwatch_metric_alarm.db_cpu
  to   = aws_cloudwatch_metric_alarm.db_cpu[0]
}

moved {
  from = aws_cloudwatch_metric_alarm.db_storage
  to   = aws_cloudwatch_metric_alarm.db_storage[0]
}
