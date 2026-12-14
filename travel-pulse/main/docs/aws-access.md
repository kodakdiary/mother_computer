# AWS への入り方と反映の流れ

## 人（藤原・小鷹）
1. `aws sso login --profile techcon`（ブラウザで許可。8時間有効）
2. `aws sts get-caller-identity --profile techcon` で Account が `481116707014` か確認

`~/.aws/config` の例（鍵は含まない）:
```
[sso-session techcon]
sso_start_url = https://d-95679deabe.awsapps.com/start
sso_region = ap-northeast-1
sso_registration_scopes = sso:account:access

[profile techcon]
sso_session = techcon
sso_account_id = 481116707014
sso_role_name = AdministratorAccess
region = ap-northeast-1
```

## GitHub Actions（鍵なし / OIDC）
| ロール | 使える場面 | 権限 |
|---|---|---|
| `github-terraform-plan` | PR・main | 読み取り専用＋state ロック |
| `github-terraform-apply` | main のみ | 管理者＋事故防止の拒否（IAM ユーザー作成・土台の変更・state バケット削除） |

- リポジトリ変数 `TF_PLAN_ROLE_ARN` / `TF_APPLY_ROLE_ARN` にロール ARN を入れてある（秘密ではない）。
- 反映: main にマージ → Actions → terraform-apply → Run workflow（stack を選び confirm に `apply`）。

## リポジトリを別の Owner（会社の Organization 等）へ移したら
GitHub の OIDC の sub が変わるので、`infra/bootstrap/variables.tf` の `github_sub_prefix` を
`gh api repos/<owner>/travel-pulse/actions/oidc/customization/sub` の値に直し、人がローカルで apply する。

## 制限（岩田さん側の SCP・上限）
- リージョンは東京と us-east-1 のみ。GPU・8xlarge 以上は不可。
- VPC 上限 5（既定 VPC が1つ使用中）・Elastic IP 上限 5。引き上げ申請中（VPC 10・EIP 15）。
- 予算通知は $625 / $750 / $875 / 予測 $940。止まりはしない。
