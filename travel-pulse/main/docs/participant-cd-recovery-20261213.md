# 12月13日開催前の復旧計画と事前照合

運営内部用。実機照会は 2026-12-12 00:12:48–00:13:29 JST。Team01〜05 の15サービスで、CI/CD 先行試験直前の運営版が照会時点で最新の有効な運営版であることを確認した。当日のタグ・対象 ARN は実行前に再照合し、運営の承認を得る。運営版の復旧は12月13日昼の前提 (a) で行う。

## 事前照合

| チーム | 現在の ECS リビジョン（API / Web / Worker） | 復旧候補（API / Web / Worker） | 候補確認 |
| --- | --- | --- | --- |
| Team01 | `4 / 3 / 4` | `3 / 2 / 3` | 3/3 照合済み |
| Team02 | `8 / 5 / 8` | `7 / 4 / 7` | 3/3 照合済み |
| Team03 | `4 / 3 / 4` | `3 / 2 / 3` | 3/3 照合済み |
| Team04 | `4 / 3 / 4` | `3 / 2 / 3` | 3/3 照合済み |
| Team05 | `4 / 3 / 4` | `3 / 2 / 3` | 3/3 照合済み |

- `ops/envs.conf` と `ops/acct-confirmed.conf` の対象について、`tp-teamN` の STS アカウント ID とアカウント名を照合した。`ap-northeast-1` の `tp-teamN` で対象サービスを照会した。現在の15サービスは要求1・稼働1・保留0で、現在の ARN に `PRIMARY`／`COMPLETED` のデプロイが1件。照会の前後で差分なし。
- 各サービス系列の新しい `ACTIVE` リビジョンを確認した。運営版は共有 ECR を参照し、`ManagedBy=terraform`、`Stack=teamN` が付く。候補より新しい `ACTIVE` 定義は参加者デプロイであり、運営本線 `babad60` の `STATUS.md`／`docs/final-check-1213.md` の基準タグ `86922bb` とも一致した。
- 共有 ECR の `travel-pulse/api:86922bb`（API・Worker）は `sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b`。`travel-pulse/web:86922bb`（Web）は `sha256:43224d839fad72140af4316355635aa01fde19c17c50e1d0c32c687ef3799acc`。共有アカウントから `BatchGetImage` で両マニフェストを取得した。
- 全チームの運営実行ロールは存在し、ECS タスクへの信頼、ECR 取得・ログの AWS 管理ポリシー、API・Worker が参照するシークレットへの許可を確認した。共有の API・Web リポジトリポリシーはアカウントの root プリンシパルと `aws:PrincipalArn` の組で対象の運営実行ロールに pull 権限を許可していた。API・Worker のアプリ用タスクロールの SQS リソースも参照先と一致し、Web は設計どおりタスクロールなし。復旧版を実際に起動しての pull・シークレット注入は開催前の安定確認に残る。 [ECS タスク実行ロール](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html) [ECR のリポジトリポリシー](https://docs.aws.amazon.com/AmazonECR/latest/userguide/repository-policy-examples.html)
- 15候補とも Linux/X86_64・Fargate・`awsvpc`、256 CPU／512 MiB。現行の参加者版との差分はアプリのイメージと実行ロールのみ。タスクロール、環境変数とシークレットの参照先、同居コンテナ構成を照合した。競技用の障害設定による変更は12月13日の復旧後に実施する。

## 復旧候補の完全 ARN

| チーム | サービス | 候補 ARN |
| --- | --- | --- |
| Team01 | api | `arn:aws:ecs:ap-northeast-1:800946753883:task-definition/tp-team1-api:3` |
| Team01 | web | `arn:aws:ecs:ap-northeast-1:800946753883:task-definition/tp-team1-web:2` |
| Team01 | worker | `arn:aws:ecs:ap-northeast-1:800946753883:task-definition/tp-team1-worker:3` |
| Team02 | api | `arn:aws:ecs:ap-northeast-1:591542268389:task-definition/tp-team2-api:7` |
| Team02 | web | `arn:aws:ecs:ap-northeast-1:591542268389:task-definition/tp-team2-web:4` |
| Team02 | worker | `arn:aws:ecs:ap-northeast-1:591542268389:task-definition/tp-team2-worker:7` |
| Team03 | api | `arn:aws:ecs:ap-northeast-1:496365232094:task-definition/tp-team3-api:3` |
| Team03 | web | `arn:aws:ecs:ap-northeast-1:496365232094:task-definition/tp-team3-web:2` |
| Team03 | worker | `arn:aws:ecs:ap-northeast-1:496365232094:task-definition/tp-team3-worker:3` |
| Team04 | api | `arn:aws:ecs:ap-northeast-1:754361433276:task-definition/tp-team4-api:3` |
| Team04 | web | `arn:aws:ecs:ap-northeast-1:754361433276:task-definition/tp-team4-web:2` |
| Team04 | worker | `arn:aws:ecs:ap-northeast-1:754361433276:task-definition/tp-team4-worker:3` |
| Team05 | api | `arn:aws:ecs:ap-northeast-1:248778160121:task-definition/tp-team5-api:3` |
| Team05 | web | `arn:aws:ecs:ap-northeast-1:248778160121:task-definition/tp-team5-web:2` |
| Team05 | worker | `arn:aws:ecs:ap-northeast-1:248778160121:task-definition/tp-team5-worker:3` |

## 12月13日 昼の復旧手順

[最終確認の前提 (a)](final-check-1213.md) に従い、昼にワークフローの停止・ECS の安定確認・運営版の復旧と検証を済ませる。承認時にチーム・停止するリポジトリ・現在の3サービスの ARN・変更先の完全 ARN・対象時刻を記録する。

1. 対象チームの更新を止め、運営の反映作業とも調整する。各リポジトリで `main` の SHA、`deploy.yml` の停止前の状態、実行中・待機中の run を記録する。承認後に `gh workflow disable deploy.yml --repo "$REPO"` とし、`gh api "repos/$REPO/actions/workflows/deploy.yml" --jq '.state'` で `disabled_manually` を確認する。停止済みワークフローも含めて `gh run list --repo "$REPO" --workflow deploy.yml --all --limit 100 --json databaseId,status,conclusion,headSha,url` を確認し、未完了の run は完了を待つ。停止は既存の run の取り消しを伴わない。停止に失敗したチームは復旧操作に進めない。 [GitHub のワークフロー停止と再開](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)
2. 各チームで `ops/envs.conf` と `ops/acct-confirmed.conf`、STS、アカウント名、`ap-northeast-1`、`tp-teamN` を照合する。3サービスの現 ARN・要求数・稼働数・保留数と最新 ECS デプロイを再取得する。進行中の更新が終わり、現在の ARN などが承認時と一致してから、復旧候補が `ACTIVE` で、台帳のタグ、ECR Digest、ロールと LINUX/X86_64 の Fargate 構成が一致することを再確認する。新規の運営変更や想定外の差分があれば対象チームだけ止め、現状態と差分を運営に提示する。
3. すでに承認済み運営版に一致するサービスは現 ARN を記録する。変更が必要なサービスは、人の承認後に下のコマンドで対応する完全 ARN へ戻し、各応答の ARN を記録する。3サービスを確認して安定を待つ。 [AWS CLI `update-service`](https://docs.aws.amazon.com/cli/latest/reference/ecs/update-service.html)

   ```bash
   aws ecs update-service --profile "$PROFILE" --region ap-northeast-1 \
     --cluster "$CLUSTER" --service "$SERVICE" --task-definition "$APPROVED_ARN" \
     --query 'service.{service:serviceName,task:taskDefinition}'
   aws ecs wait services-stable --profile "$PROFILE" --region ap-northeast-1 \
     --cluster "$CLUSTER" --services api web worker
   aws ecs describe-services --profile "$PROFILE" --region ap-northeast-1 \
     --cluster "$CLUSTER" --services api web worker \
     --query '{failures:failures,services:services[].{name:serviceName,status:status,task:taskDefinition,desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].{task:taskDefinition,status:status,state:rolloutState}}}'
   ```

4. 待機成功後、3サービスとも `ACTIVE`、対象 ARN と稼働タスクの ARN が一致、要求数＝稼働数、保留0、デプロイ1件で `COMPLETED`、アプリコンテナの Digest が承認済み ECR Digest と一致することを確認する。認証済み画面と API の応答も確認する。途中失敗・タイムアウト・ARN の不一致があれば3サービスを再取得し、差分と失敗時刻を記録する。現場の運営担当が、承認済み運営版への残操作か、保存した更新前 ARN への復帰のどちらかを判断する。対象チームの安定が確認できるまで初期化を保留する。 [AWS CLI `services-stable`](https://docs.aws.amazon.com/cli/latest/reference/ecs/wait/services-stable.html)
5. 運営担当が手順4（初期化）、手順4b（競技用の障害設定）、手順4c（設定・稼働版・応答の検査）を実施する。手順4b で新しいリビジョンが作られた場合は、その ARN と Digest を新しい開始時の基準として保存する。手順4b の AWS 反映承認は復旧の承認と別に運営担当が行う。
6. 夜の初期化・障害設定・動作確認・SSO の割り当てを終え、本番の IAM 時刻条件とチーム別 GitHub 実効権限を確認したら、最終確認の手順9bに従って運営の承認後に再開する。`gh workflow enable deploy.yml --repo "$REPO"` の後に `state=active` を確認する。停止時と再開時の `main`、保留中の run、ECS の競技開始用 ARN を記録する。停止中に push があった場合は対象 SHA と競技環境への影響を運営が確認する。古い run や停止中の push を一括で起動しない。 [GitHub のワークフロー停止と再開](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)

12/12 の読み取り照会時点では、データ初期化、競技用の障害設定、GitHub Actions の停止・再開、ECS の復旧更新は未実施。
