# 管理画面のログイン：Cognito ユーザープール
# - 利用者が自分で登録はできない（運営が CLI でユーザーを作る。手順は docs/master-runbook.md）
# - 管理画面に入れるのは staff グループの人だけ（API がトークンのグループを確かめる）
# - ログインは画面から Cognito へ直接（USER_PASSWORD_AUTH）。Hosted UI は戻り先に HTTPS が必須のため未使用（HTTPS 化は要決定）
# - 料金：Lite 層は月1万 MAU まで無料。管理者は数名なので 0 円の見込み

resource "aws_cognito_user_pool" "this" {
  name                = var.name
  user_pool_tier      = "LITE"
  deletion_protection = var.ephemeral ? "INACTIVE" : "ACTIVE"
  mfa_configuration   = "OFF" # MFA を付けるかは要決定（付けると初回ログインに認証アプリの登録が要る）

  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  password_policy {
    minimum_length                   = 10 # 12/9 藤原さん：指定のパスワードの形を通す（ops/lib/pwrule.sh と同じ）
    require_lowercase                = true
    require_uppercase                = true
    require_numbers                  = true
    require_symbols                  = false
    temporary_password_validity_days = 3
  }

  username_configuration {
    case_sensitive = false
  }

  # パスワードを忘れたら運営が再設定する（メール送信の設定を持たない）
  account_recovery_setting {
    recovery_mechanism {
      name     = "admin_only"
      priority = 1
    }
  }
}

resource "aws_cognito_user_group" "staff" {
  name         = "staff" # app/api/src/auth.ts の ADMIN_GROUP と同じ名前
  user_pool_id = aws_cognito_user_pool.this.id
  description  = "Hotel staff who can use the admin screens"
}

# 画面（ブラウザ）用のクライアント。ブラウザには秘密を置けないので client secret なし
resource "aws_cognito_user_pool_client" "web" {
  name            = "${var.name}-web"
  user_pool_id    = aws_cognito_user_pool.this.id
  generate_secret = false

  explicit_auth_flows = ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]

  # 盗まれたトークンが使える時間を短くする。10分（12/10。docs/watch.md 13.）：締め切りにログインを止めても、API はトークンの署名と期限だけを見る
  # （aws-jwt-verify。取り消しは見ない）ので、止める前に出たトークンはこの長さだけ使える。画面は期限の1分前と 401 のときに
  # 更新のトークンで取り直す（app/web/src/api.ts）。止めた・全端末でサインアウトしたユーザーの取り直しは Cognito が断る
  access_token_validity  = 10
  id_token_validity      = 10
  refresh_token_validity = 1
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }

  prevent_user_existence_errors = "ENABLED" # 「そのユーザーはいない」を返さない（ユーザー名の探り当てを防ぐ）
  enable_token_revocation       = true
}

# 運営の道具（採点の判定 ops/judge）用のクライアント。画面には出さない（/api/auth-config は web だけを返す）。
# 秘密つき（SECRET_HASH が要る）：クライアント ID はタスク定義から見えても、秘密が無ければログインに使えない。
# 秘密を読む操作（DescribeUserPoolClient）は参加者の許可セットで拒否（ops/policy/participant-permset.json の DenyAppClientSecretRead）。
# トークンは60分（判定の1回・集計待ちの間 同じトークンを使うため。止めるユーザーは判定のユーザーではない）
resource "aws_cognito_user_pool_client" "ops" {
  name            = "${var.name}-ops"
  user_pool_id    = aws_cognito_user_pool.this.id
  generate_secret = true

  explicit_auth_flows = ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]

  access_token_validity  = 60
  id_token_validity      = 60
  refresh_token_validity = 1
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }

  prevent_user_existence_errors = "ENABLED"
  enable_token_revocation       = true
}
