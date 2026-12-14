# 参加者向けデプロイ基盤の計画と反映

`infra/participant-deploy` は6チーム共通の Terraform ルート。運営の既存 S3 バケットにチームごとに `participant-deploy/teamN/terraform.tfstate` を置く。Team06 は既存キーと既存の ECR、OIDC provider、デプロイロール、インラインポリシーのリソースアドレスを維持する。ECS、RDS、ALB、CloudFront は `infra/teams` の別 state を使う。

### Team06 の引き継ぎ

Team06 で変わるのは Terraform のルートディレクトリ。運営アカウントの既存 S3 backend、東京リージョン、`participant-deploy/team6/terraform.tfstate` を指定する。既存の ECR 2件、OIDC provider、`team06-github-deploy`、付属の `deploy-only-tp-team6`、参加者用実行ロールとそのポリシーの対応を照合する。リソースアドレスは同じなので、確認済みの既存 state を使う場合は `state mv` や import は不要。既存のアドレスが欠ける、または既存リソースの再作成・削除・置換が出る計画は、state と変数を再確認するまで保留する。運営の開始前予行は [既存の Team06 手動配備手順](../../docs/participant-deploy.md#運営による手動配備team06-の開始前予行復旧) を使う。

## チームの計画

1. `ops/envs.conf` のチーム対応表と、運営・チームの SSO アカウントを照合する。同じチームについて GitHub リポジトリ、main のみに制限した Environment `teamN-deploy`、Required reviewers が設定されていないことを確認する。
2. 本番用のチームの Environment から発行された OIDC の `sub` と `aud` を確認する。JWT 本体はログや成果物に残さない。取得した `sub` を `github_oidc_subject` にそのまま設定する。
3. 専用 tfvars に `team`、`account_id`、`aws_profile`、`github_repository`、`github_oidc_subject`、`manage_oidc_provider`、ECS の現行最大 CPU・メモリ、3サービスのロググループ、参照中の Secrets Manager・任意の KMS・サイドカー ECR の ARN を記入する。Team06 の既存 state が管理する provider には `manage_oidc_provider = true`、既存デプロイロールには `reuse_legacy_deploy_role = true` を維持する。他のスタックが provider を管理しているチームは `manage_oidc_provider = false` で再利用する。
4. 運営が再開を承認したチームの計画に `enable_deploy_trust = true` を設定する。Team06 の既存ロールとその権限の範囲を保持する。全6チームで公開前に OIDC の subject・audience・デプロイ可能時刻、開始前と終了以降の明示的拒否、クラスター・サービス・タスク定義・PassRole の範囲、既存版への復旧を確認する。予行中の停止も承認された場合に限り `pause_rehearsal_deploys = true` の保存計画を使用する。
5. `infra/shared/main.tf` の `participant_sidecar_teams` を確認する。運営 ECR の API リポジトリには、サイドカーを取得するチームの新しい ECS 実行ロール ARN を完全一致で許可する。この変更は運営アカウントで別の計画として審査し、参加者ワークフローが新しい実行ロールを使う前に反映する。

`$team` は対象チーム、`$planDir` は実行ごとに用意した同期されない Git 管理外のローカル絶対パスとする。Windows では保管用の ACL を適用して検証してから、承認済みの専用 tfvars をその中へ配置する。`$tfvars` にはその絶対パスを設定する。Team06 にも同じ形式で既存 backend key が指定される。次のコマンドはリポジトリルートで実行する。

```powershell
if ((git -C $planDir rev-parse --is-inside-work-tree 2>$null) -eq 'true') { throw 'Git checkout 内を保存先に指定できません' }
& .\ops\lib\secure-plan-dir.ps1 $planDir
if (!$?) { throw '保存先の ACL を確認できません' }
$env:TF_DATA_DIR = Join-Path $planDir 'terraform'
$plan = Join-Path $planDir 'participant-deploy.tfplan'
$planLog = Join-Path $planDir 'plan.log'
$planJson = "$plan.json"
$env:AWS_PROFILE = 'techcon'
terraform -chdir=infra/participant-deploy init -input=false "-backend-config=key=participant-deploy/$team/terraform.tfstate"
if ($LASTEXITCODE -ne 0) { throw 'Terraform init に失敗しました' }
terraform -chdir=infra/participant-deploy fmt -check -recursive
if ($LASTEXITCODE -ne 0) { throw 'Terraform fmt の検査に失敗しました' }
terraform -chdir=infra/participant-deploy validate
if ($LASTEXITCODE -ne 0) { throw 'Terraform validate に失敗しました' }
terraform -chdir=infra/participant-deploy plan -input=false -lock=false "-var-file=$tfvars" "-out=$plan" > $planLog 2>&1
if ($LASTEXITCODE -ne 0) { throw 'Terraform plan に失敗しました。ローカルの計画ログを確認してください' }
Remove-Item -LiteralPath $planJson -ErrorAction SilentlyContinue
terraform -chdir=infra/participant-deploy show -json -no-color $plan 2>> $planLog | Set-Content -LiteralPath $planJson -Encoding utf8
if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $planJson -ErrorAction SilentlyContinue; throw "Terraform show failed" }
node ops/lib/check-participant-cd-plan.cjs $planJson $plan
if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $planJson -ErrorAction SilentlyContinue; throw "Plan check failed" }
```

保存済みの計画では、自チームの api・web・worker の3サービスすべてについて、ネットワークを指定した更新を拒否する `DenyServiceNetworkConfiguration` を照合する。判定の単体試験はリポジトリ直下で `node --test ops/test/participant-cd-plan.test.cjs` を実行する。

計画を出すときはロックを書き込まない。`-lock=false` は計画専用。運営は保存済み plan の変更対象、費用、SHA-256 を確認してから backend のロックが有効な状態で承認済み plan を適用する。Plan JSON には state 由来の機密情報が含まれうる。全文を共有せず、承認には要約を使う。再計画前と承認期間後には古い検査 JSON を削除する。想定外のリソース変更、削除や置き換えが計画に出た場合は実行を保留する。

PR のコードレビューと CI の結果、各環境の AWS 反映は別々に記録する。PR の `participant-deploy-config` はモックであり、実際の state と権限は本番変数を使う Plan で確認する。反映前に対象チームの専用スタックと `infra/shared` を計画し、アプリ側のスタックに影響するときは `ops/teams.sh plan` で稼働版の保全を確認する。対象チーム、コミット、変更件数、共有 ECR の取得許可、承認済み Plan の SHA-256、承認者を記録する。

Team06 のデプロイロールは既存の `team06-github-deploy` を再利用する。ほかのチームは `participant-teamN-deploy` を使用する。ロール ARN と実発行確認済み subject は `deploy_role_arn`、`execution_role_arn`、`github_oidc_subject` の各 output で取得する。ECR のタグは immutable。競技中に稼働版と復旧用イメージを保持する。

参加者用 CD 作業中のアプリ基盤 apply は、`ops/teams.sh plan` で ECS のタスク定義をチームの稼働版から戻す差分がないか点検する。復旧で元のタスク定義を指定する際も、運営の更新との重複を避ける。

## 緊急停止と競技終了

デプロイロールの trust を無効にすると、新規の GitHub OIDC セッションの発行が止まる。`enable_deploy_trust = false` を使う。発行済みセッションも緊急停止する場合は運営が当該ロールに全操作を拒否する一時的なインラインポリシーを追加する。稼働中の ECS タスクの実行ロールや参加者の Web アクセスは別に管理する。

`ops/policy/participant-permset.json` と `ops/contest/schedule.json` の正式日程を照合し、参加者 SSO の開始 2026-12-14 09:00:00 JST と終了 2026-12-18 00:00:00 JST を `contest_start_utc` と `contest_end_utc` に出力する。GitHub Actions の開始は `deployStart`（2026-12-13 20:02:36 JST）から取得し、`deploy_start` に出力する。この項目を省略した場合は参加者の開始時刻を使う。

新規引き受けと発行済みセッションの両方で、デプロイ開始前、12/15〜17 各 00:00 以上 03:00 未満、12/18 00:00 以降の操作を拒否する。予行停止を選ぶと `DenyAllDuringRehearsal` で 12/13 23:45 以上 12/14 08:30 未満も両方を停止する。範囲は日程表の予行開始15分前から初期化期限まで。デプロイ途中で停止した場合は運営が各サービスの稼働・タスク定義を照合し、必要に応じて以前のリビジョンを指定する。参加者用 ECS 実行ロールは競技終了後の稼働と運営の復旧に使う。

反映前は保存済み Plan の信頼ポリシーとインラインポリシーを確認する。IAM Policy Simulator で新しいインラインポリシーを評価し、開始1秒前、開始ちょうど、終了1秒前、終了ちょうどの `ecr:PutImage` が順に `explicitDeny`、`allowed`、`allowed`、`explicitDeny` になることを確認する。反映後はチームの実ロールでも同じ境界を照合する。Simulator はインラインポリシーの判定を確認するために使い、OIDC の信頼は Plan と実設定で別途照合する。[IAM Policy Simulator](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_testing-policies.html)

増分の主な利用料は、チーム ECR に保持するイメージの容量と転送。ECS のローリング更新は既存の ECS 設定に従う。[Amazon ECR の料金](https://aws.amazon.com/ecr/pricing/)
