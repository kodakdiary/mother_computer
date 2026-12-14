# 運営の見張り（watch。docs/watch.md）の記録の置き場（S3）と通知（SNS）。運営アカウントに1つずつ。
# 各環境（master・team1〜6）の見張りのタスクの役割（tp-<環境>-ops-watch）だけが、自分の環境の場所（<環境>/）に置ける・読める。
# 参加者の役割・そのアカウントのほかの役割は置けない・読めない（相手はアカウントで書き、呼んだ役割を aws:PrincipalArn で絞る。
# 役割がまだ無いうちでも反映できるように。ECR の取り出しの許可 team_pull と同じ考え方）。
# 一覧は環境とアカウントの対応表 ops/envs.conf から作る（main.tf の envs_rows。表が1か所）。
# 置き場・通知そのものは見張りを off にしていても置いておく（保管料は月数円。消すと見張りの記録も消える）。

variable "watch_notify_emails" {
  description = "見張りの通知を受け取るメール（要決定。個人のアドレスはリポジトリに書かない：反映のときに -var で渡すか、AWS の画面で購読する）"
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for e in var.watch_notify_emails : can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", e))])
    error_message = "メールの形が違う"
  }
}

locals {
  watch_bucket = "travel-pulse-watch-${local.ops_account}"
  # 環境ごとの見張りの役割（運営アカウントの環境＝master や単一アカウント案の行も含む）
  watch_envs = [
    for r in local.envs_rows : { env = r[0], account = r[1] }
    if length(r) >= 2 && can(regex("^(master|team[1-6])$", r[0]))
  ]
}

resource "aws_s3_bucket" "watch" {
  bucket = local.watch_bucket
}

resource "aws_s3_bucket_public_access_block" "watch" {
  bucket                  = aws_s3_bucket.watch.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# 他のアカウントの役割が置いた物も、運営アカウントの物になる（運営が読める・消せる）
resource "aws_s3_bucket_ownership_controls" "watch" {
  bucket = aws_s3_bucket.watch.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "watch" {
  bucket = aws_s3_bucket.watch.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# 大会の後しばらく見返せるように90日で消す（費用は月数円）
resource "aws_s3_bucket_lifecycle_configuration" "watch" {
  bucket = aws_s3_bucket.watch.id
  rule {
    id     = "expire-90d"
    status = "Enabled"
    filter {}
    expiration {
      days = 90
    }
  }
}

resource "aws_s3_bucket_policy" "watch" {
  bucket     = aws_s3_bucket.watch.id
  depends_on = [aws_s3_bucket_public_access_block.watch]
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.watch.arn, "${aws_s3_bucket.watch.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      }],
      flatten([for w in local.watch_envs : [
        {
          Sid       = "WatchPutGet${w.env}"
          Effect    = "Allow"
          Principal = { AWS = "arn:aws:iam::${w.account}:root" }
          Action    = ["s3:PutObject", "s3:GetObject"]
          Resource  = "${aws_s3_bucket.watch.arn}/${w.env}/*"
          Condition = { ArnEquals = { "aws:PrincipalArn" = "arn:aws:iam::${w.account}:role/tp-${w.env}-ops-watch" } }
        },
        {
          Sid       = "WatchList${w.env}"
          Effect    = "Allow"
          Principal = { AWS = "arn:aws:iam::${w.account}:root" }
          Action    = "s3:ListBucket"
          Resource  = aws_s3_bucket.watch.arn
          Condition = { ArnEquals = { "aws:PrincipalArn" = "arn:aws:iam::${w.account}:role/tp-${w.env}-ops-watch" }, StringLike = { "s3:prefix" = ["${w.env}/*"] } }
        },
      ]]),
    )
  })
}

resource "aws_sns_topic" "watch" {
  name         = "tp-ops-watch"
  display_name = "TRAVEL-PULSE watch"
}

resource "aws_sns_topic_policy" "watch" {
  arn = aws_sns_topic.watch.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid       = "OpsAccountManage"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${local.ops_account}:root" }
        Action    = ["sns:GetTopicAttributes", "sns:SetTopicAttributes", "sns:Subscribe", "sns:ListSubscriptionsByTopic", "sns:Publish", "sns:DeleteTopic"]
        Resource  = aws_sns_topic.watch.arn
      },
      {
        Sid       = "WatchPublish"
        Effect    = "Allow"
        Principal = { AWS = sort(distinct([for w in local.watch_envs : "arn:aws:iam::${w.account}:root"])) }
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.watch.arn
        Condition = { ArnEquals = { "aws:PrincipalArn" = sort([for w in local.watch_envs : "arn:aws:iam::${w.account}:role/tp-${w.env}-ops-watch"]) } }
      },
      ],
      # Teams への中継の失敗の監視（watch-teams.tf）が知らせを置けるように。中継が off なら足さない（計画は今と同じ）
      [for _ in range(local.teams_relay_count) : {
        Sid       = "TeamsRelayAlarmPublish"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.watch.arn
        Condition = {
          StringEquals = { "aws:SourceAccount" = local.ops_account }
          ArnLike      = { "aws:SourceArn" = "arn:aws:cloudwatch:ap-northeast-1:${local.ops_account}:alarm:${local.teams_relay_name}-errors" }
        }
      }],
      # 開始・終了の合図の失敗の監視（contest-signals.tf）。合図が off なら足さない
      [for _ in range(local.cs_count) : {
        Sid       = "ContestSignalsAlarmPublish"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.watch.arn
        Condition = {
          StringEquals = { "aws:SourceAccount" = local.ops_account }
          ArnLike      = { "aws:SourceArn" = "arn:aws:cloudwatch:ap-northeast-1:${local.ops_account}:alarm:${local.cs_name}-errors" }
        }
      }],
      # 一覧表の失敗の監視（watch-digest.tf）。一覧表が off なら足さない
      [for _ in range(local.wd_count) : {
        Sid       = "WatchDigestAlarmPublish"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = "sns:Publish"
        Resource  = aws_sns_topic.watch.arn
        Condition = {
          StringEquals = { "aws:SourceAccount" = local.ops_account }
          ArnLike      = { "aws:SourceArn" = "arn:aws:cloudwatch:ap-northeast-1:${local.ops_account}:alarm:${local.wd_name}-errors" }
        }
      }],
    )
  })
}

resource "aws_sns_topic_subscription" "watch_email" {
  for_each  = toset(var.watch_notify_emails)
  topic_arn = aws_sns_topic.watch.arn
  protocol  = "email"
  endpoint  = each.value
}

output "watch_bucket" {
  value = aws_s3_bucket.watch.bucket
}

output "watch_topic_arn" {
  value = aws_sns_topic.watch.arn
}
