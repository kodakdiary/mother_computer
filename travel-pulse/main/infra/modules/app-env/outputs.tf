output "url" {
  description = "画面の URL（allowed_cidrs からのみ開ける）"
  value       = "http://${aws_lb.this.dns_name}"
}

output "cluster_name" {
  value = aws_ecs_cluster.this.name
}

output "user_pool_id" {
  description = "管理画面ログインの Cognito ユーザープール（運営がここにユーザーを作る）"
  value       = aws_cognito_user_pool.this.id
}

output "user_pool_client_id" {
  value = aws_cognito_user_pool_client.web.id
}

output "db_endpoint" {
  value = aws_db_instance.this.address
}

output "events_queue_url" {
  value = aws_sqs_queue.events.url
}

output "edge_url" {
  description = "入口のパスワード（edge_auth）のときの参加者向け URL。off なら空"
  value       = var.edge_auth ? "https://${aws_cloudfront_distribution.edge[0].domain_name}" : ""
}

output "edge_kvs_arn" {
  description = "入口のパスワードの正解（sha256）を置く KeyValueStore。ops/edge-pass.sh が使う。off なら空"
  value       = var.edge_auth ? aws_cloudfront_key_value_store.edge[0].arn : ""
}
