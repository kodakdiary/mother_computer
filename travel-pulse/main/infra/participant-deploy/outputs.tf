output "deploy_role_arn" {
  value = aws_iam_role.deploy.arn
}

output "execution_role_arn" {
  value = aws_iam_role.execution.arn
}

output "repository_urls" {
  value = { for service, repository in aws_ecr_repository.this : service => repository.repository_url }
}

output "contest_start_utc" {
  value = local.contest_start
}

output "deploy_start" {
  value = local.cd_start
}

output "contest_end_utc" {
  value = local.contest_end
}

output "github_oidc_subject" {
  value = var.github_oidc_subject
}
