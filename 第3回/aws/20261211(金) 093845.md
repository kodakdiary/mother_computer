# AWS 設定棚卸し — mc-techcon-2026 / TRAVEL-PULSE

| 項目 | 内容 |
| --- | --- |
| 取得日 | 2026-12-11（日本時間。章ごとに照会時刻を記載） |
| 対象 | 第3回 AIハッカソンの7アカウント。運営・デモ用の `mc-techcon-2026`（`ops`／`master`）と独立したチーム用アカウント `team1`〜`team6` |
| 認証 | IAM Identity Center の `techcon` セッションと `AdministratorAccess`。チーム別のプロファイルは `tp-team1`〜`tp-team6` |
| 確認範囲 | 管理アカウントは東京の詳細、グローバル設定、全有効リージョンの主要リソース。チームアカウントは東京、グローバル設定、東京以外の有効リージョンのタグ情報と主要サービスを照会 |
| 取得方法 | AWS CLI v2.43.5 の読み取り API。各アカウントは `sts get-caller-identity` でプロジェクトの対応表と照合 |
| 前回資料 | `第3回/aws-configuration-inventory-2026-12-09.md` |
| 運営側の参照資料 | `第3回 AIハッカソン 競技企画・運営方針 v0.3.md`、`travel-pulse/ops/envs.conf`、`travel-pulse/STATUS.md`、`travel-pulse/docs/aws-access.md`、`travel-pulse/infra/{master,shared,teams,modules/app-env}`。調査終了時の資料は `kodaka_work/ハッカソン/ハッカソン` 配下 |

- [管理アカウントの詳細](#master-inventory)
- [チームアカウントの詳細](#team-inventory)
- [取得方法と記載の見方](#collection-notes)

## 構成の概要

### 管理アカウントの東京環境

| 構成 | 取得結果 |
| --- | --- |
| アプリケーション | ECS Fargate `tp-master`。`web`、`api`、`worker` が各1タスク。サービスが参照するタスク定義は各 `:13`、稼働イメージのタグは `a9a4445` |
| 入口 | インターネット向け ALB `tp-master` から `web` と `api` のターゲットグループへ転送 |
| ネットワーク | 非デフォルト VPC `tp-master`（`10.0.0.0/16`）と2 AZのパブリック・プライベートサブネット |
| データベースとキャッシュ | RDS PostgreSQL 17.9 `tp-master-db`（非公開、暗号化、Single-AZ）、ElastiCache for Valkey `tp-master-cache` |
| キューと認証 | `tp-master-events` とDLQ、Cognito `tp-master` と `tp-master-web` |
| 共有リソース | ECR `travel-pulse/web`、`travel-pulse/api`、`travel-pulse/watch`。S3のTerraform状態管理バケットと監視用バケット。SNS `tp-ops-watch` |
| 監視 | CloudWatch Logs 3グループ、メトリクスアラーム9件、複合アラーム0件 |

~~~mermaid
flowchart LR
    ALB["ALB tp-master · HTTP 80"] -->|"既定ルール"| WEB["tp-master-web → ECS web:8080"]
    ALB -->|"/api/*"| API["tp-master-api → ECS api:3000"]
    W["ECS worker"]
~~~

### チームアカウントの稼働状況

- `team1`〜`team6` はそれぞれ `web`、`api`、`worker` の3サービスが各1タスク稼働。6環境のアプリケーションイメージはタグ `86922bb` で、同用途のイメージはダイジェストまで一致しました。
- 6環境とも CloudFront が有効で、ALB に接続しています。各ALBの web / api ターゲットグループには正常なターゲットがそれぞれ1件ありました。各環境でRDS PostgreSQLインスタンス1台も確認しました。
- `team1`〜`team5` の各ECSサービスのプライマリーデプロイは12月11日 07:37:40〜07:37:44 JSTに作成され、すべて `COMPLETED` でした。現在のECSサービスとRDSインスタンスの作成日は、`team2` が12月6日、他の4チームが12月8日です。`team6` の現行デプロイは12月10日夜に開始しました。
- `team6` の追加ECSクラスター `tp-team6-ops-watch` と、そのタスク定義を5分間隔で起動する設定の EventBridge Scheduler（`ENABLED`）を確認しました。

### 12月9日版からの主な変更・追加確認

| 項目 | 2026-12-09 | 2026-12-11 |
| --- | --- | --- |
| ECS `tp-master` | 3サービス・3稼働タスク。各タスク定義は `:13` | 各サービスが1タスク稼働。タスク定義・イメージ・稼働タスクIDは前回と同じ |
| ECR | 2リポジトリ。web / api はそれぞれ29イメージ（タグ付き10） | 3リポジトリ。web / api はそれぞれ43イメージ（タグ付き15）。`travel-pulse/watch` は15イメージ（タグ付き5） |
| S3 | Terraform状態管理用1バケット | 2バケット。監視用 `travel-pulse-watch-<アカウントID>` を追加。既定暗号化 SSE-S3、パブリックアクセスブロック、90日で期限切れとなるライフサイクルルールを確認 |
| SNS（東京） | 0トピック | `tp-ops-watch` 1トピック。サブスクリプション0件 |
| 東京のタグ API 応答 | 201件 | 204件。ECR・S3・SNS の監視用リソース3件と、RDS 自動スナップショット2件が新規応答。前回応答の自動スナップショット2件が今回の応答範囲から外れた |
| Cognito パスワードポリシー | 最小12文字、記号必須 | 最小10文字、記号は任意。大文字・小文字・数字は引き続き必須 |
| AWS Organizations | `describe-account` は権限拒否 | 対象アカウント `mc-techcon-2026` が `ACTIVE`。親OUのSCPで東京・バージニア北部以外を制限する条件を確認 |
| IAM Identity Center | 組織インスタンスの許可セットを未取得 | 対象アカウントにプロビジョニングされた `AdministratorAccess` の `SessionDuration=PT1H`、グループ割り当て2件。この値は許可セットに基づくAWSアカウントアクセスの期間 |
| チームの独立アカウント | 前回の調査は管理アカウントが対象 | `team1`〜`team6` の6アカウントをAWS CLIで照会 |

<a id="master-inventory"></a>

## コンテナ・アプリケーション基盤（東京）

### Amazon ECS と Fargate

| クラスタ | 状態 | サービス | 実行 / 保留 | EC2 コンテナインスタンス | キャパシティープロバイダー | 設定 | タグキー |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `tp-master` | `ACTIVE` | `3` | `3 / 0` | `0` | — | `{"name":"containerInsights","value":"disabled"}` | `ManagedBy`、`Project`、`Stack` |

| 項目 | 取得値 |
| --- | --- |
| `tp-master の既定キャパシティー戦略` | — |
| `tp-master の直近 STOPPED タスク（一覧 API の保持範囲）` | `0 件` |

| サービス | 状態 | 稼働タスク定義 | 希望 / 実行 / 保留 | 起動 / プラットフォーム | AZ 再分散 | ELB 登録 | ELB ヘルスチェック猶予（秒） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `web` | `ACTIVE` | `tp-master-web:13` | `1 / 1 / 0` | `FARGATE`、`LATEST` | `ENABLED` | `tp-master-web → web:8080` | `0` |
| `worker` | `ACTIVE` | `tp-master-worker:13` | `1 / 1 / 0` | `FARGATE`、`LATEST` | `ENABLED` | — | `0` |
| `api` | `ACTIVE` | `tp-master-api:13` | `1 / 1 / 0` | `FARGATE`、`LATEST` | `ENABLED` | `tp-master-api → api:3000` | `60` |

#### web のサービス設定

| 項目 | 取得値 |
| --- | --- |
| `ネットワーク` | `{"subnets":["subnet-0c614548a15731b24","subnet-059ec53adbaa159f9"],"securityGroups":["sg-08bdd629705112c2b"],"assignPublicIp":"ENABLED"}` |
| `スケジューリング / デプロイコントローラー` | `REPLICA`、`ECS` |
| `デプロイ設定` | `{"strategy":"ROLLING","maximumPercent":200,"minimumHealthyPercent":100,"deploymentCircuitBreaker":{"enable":true,"rollback":true,"resetOnHealthyTask":true,"thresholdConfiguration":{"type":"BOUNDED_PERCENT","value":50}},"bakeTimeInMinutes":0}` |
| `デプロイ` | `{"status":"PRIMARY","rollout":"COMPLETED","定義":"tp-master-web:13","希望 / 実行 / 保留":"1 / 1 / 0","最終更新":"2026-12-07 18:00:18 JST"}` |
| `ECS Exec` | `false` |
| `キャパシティー戦略` | — |
| `ECS 管理タグ / 伝播` | `false`、`NONE` |
| `サービスレジストリ` | — |
| `Service Connect` | — |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

#### worker のサービス設定

| 項目 | 取得値 |
| --- | --- |
| `ネットワーク` | `{"subnets":["subnet-0c614548a15731b24","subnet-059ec53adbaa159f9"],"securityGroups":["sg-08bdd629705112c2b"],"assignPublicIp":"ENABLED"}` |
| `スケジューリング / デプロイコントローラー` | `REPLICA`、`ECS` |
| `デプロイ設定` | `{"strategy":"ROLLING","maximumPercent":200,"minimumHealthyPercent":100,"deploymentCircuitBreaker":{"enable":true,"rollback":true,"resetOnHealthyTask":true,"thresholdConfiguration":{"type":"BOUNDED_PERCENT","value":50}},"bakeTimeInMinutes":0}` |
| `デプロイ` | `{"status":"PRIMARY","rollout":"COMPLETED","定義":"tp-master-worker:13","希望 / 実行 / 保留":"1 / 1 / 0","最終更新":"2026-12-07 18:01:45 JST"}` |
| `ECS Exec` | `false` |
| `キャパシティー戦略` | — |
| `ECS 管理タグ / 伝播` | `false`、`NONE` |
| `サービスレジストリ` | — |
| `Service Connect` | — |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

#### api のサービス設定

| 項目 | 取得値 |
| --- | --- |
| `ネットワーク` | `{"subnets":["subnet-0c614548a15731b24","subnet-059ec53adbaa159f9"],"securityGroups":["sg-08bdd629705112c2b"],"assignPublicIp":"ENABLED"}` |
| `スケジューリング / デプロイコントローラー` | `REPLICA`、`ECS` |
| `デプロイ設定` | `{"strategy":"ROLLING","maximumPercent":200,"minimumHealthyPercent":100,"deploymentCircuitBreaker":{"enable":true,"rollback":true,"resetOnHealthyTask":true,"thresholdConfiguration":{"type":"BOUNDED_PERCENT","value":50}},"bakeTimeInMinutes":0}` |
| `デプロイ` | `{"status":"PRIMARY","rollout":"COMPLETED","定義":"tp-master-api:13","希望 / 実行 / 保留":"1 / 1 / 0","最終更新":"2026-12-07 18:00:13 JST"}` |
| `ECS Exec` | `false` |
| `キャパシティー戦略` | — |
| `ECS 管理タグ / 伝播` | `false`、`NONE` |
| `サービスレジストリ` | — |
| `Service Connect` | — |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

#### 稼働タスク

| サービス | タスク ID | タスク定義 | 状態 / ヘルス | 起動 / プラットフォーム | AZ | IPv4 / ENI | 開始 | 保護 | 一時領域（GiB） | イメージ / ダイジェスト |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `worker` | `124ff9635d084c2ba8f8cf2d9e8639b8` | `tp-master-worker:13` | `RUNNING`、`UNKNOWN` | `FARGATE`、`1.4.0` | `ap-northeast-1a` | `eni-012e4dedd3e7f2536`、`10.0.0.180` | `2026-12-07 17:58:07 JST` | `false` | `20` | `<アカウントID>.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api:a9a4445`、`sha256:8571c84035c9ab66a55800970fc9c5d62f89ede5eda67af37aa507cca328101c` |
| `api` | `712ff18f4bee4ec1ad636bed128ef75e` | `tp-master-api:13` | `RUNNING`、`UNKNOWN` | `FARGATE`、`1.4.0` | `ap-northeast-1a` | `eni-03adc4be3823a02fd`、`10.0.0.35` | `2026-12-07 17:58:30 JST` | `false` | `20` | `<アカウントID>.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api:a9a4445`、`sha256:8571c84035c9ab66a55800970fc9c5d62f89ede5eda67af37aa507cca328101c` |
| `web` | `87980a94addc42d898660278fa378a64` | `tp-master-web:13` | `RUNNING`、`UNKNOWN` | `FARGATE`、`1.4.0` | `ap-northeast-1c` | `eni-0717080efe3a2e959`、`10.0.1.99` | `2026-12-07 17:58:27 JST` | `false` | `20` | `<アカウントID>.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/web:a9a4445`、`sha256:38377179c5e5768dcf9f4d29ae22b6d924ff4f66a262593d4651461d68001875` |

タスク定義は `ACTIVE` 3 リビジョン、`INACTIVE` 108 リビジョン。INACTIVE の系列別件数は `tp-master` 36 件、`tp-team1` 39 件、`tp-team2` 12 件、`tp-team3` 6 件、`tp-team4` 6 件、`tp-team5` 6 件、`tp-team6` 3 件。

#### tp-master-api:13

| 項目 | 取得値 |
| --- | --- |
| `状態 / 互換性` | `ACTIVE`、`FARGATE` |
| `ネットワークモード` | `awsvpc` |
| `OS / CPU アーキテクチャ` | `{"cpuArchitecture":"X86_64","operatingSystemFamily":"LINUX"}` |
| `CPU ユニット / メモリ MiB` | `256`、`512` |
| `タスク / 実行ロール` | `tp-master-ecs-task`、`tp-master-ecs-execution` |
| `エフェメラルストレージ（GiB、タスク定義で上書き）` | — |
| `ボリューム` | — |
| `IPC / PID モード` | —、— |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

| コンテナ | 必須 | イメージ | 公開ポート | ログ | 環境変数名 | シークレット名 | マウント / コンテナ HC / 環境ファイル件数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `api` | `true` | `<アカウントID>.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api:a9a4445` | `{"containerPort":3000,"hostPort":3000,"protocol":"tcp"}` | `{"logDriver":"awslogs","options":{"awslogs-group":"/tp-master/api","awslogs-region":"ap-northeast-1","awslogs-stream-prefix":"api"}}` | `SQS_QUEUE_URL`、`AWS_REGION`、`PORT`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`MIGRATE_ON_START`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`DB_SSL_ROOT_CERT`、`SEED_ON_START`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` | `DB_PASSWORD` | `0 / 0 / 0` |

#### tp-master-web:13

| 項目 | 取得値 |
| --- | --- |
| `状態 / 互換性` | `ACTIVE`、`FARGATE` |
| `ネットワークモード` | `awsvpc` |
| `OS / CPU アーキテクチャ` | `{"cpuArchitecture":"X86_64","operatingSystemFamily":"LINUX"}` |
| `CPU ユニット / メモリ MiB` | `256`、`512` |
| `タスク / 実行ロール` | —、`tp-master-ecs-execution` |
| `エフェメラルストレージ（GiB、タスク定義で上書き）` | — |
| `ボリューム` | — |
| `IPC / PID モード` | —、— |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

| コンテナ | 必須 | イメージ | 公開ポート | ログ | 環境変数名 | シークレット名 | マウント / コンテナ HC / 環境ファイル件数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `web` | `true` | `<アカウントID>.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/web:a9a4445` | `{"containerPort":8080,"hostPort":8080,"protocol":"tcp"}` | `{"logDriver":"awslogs","options":{"awslogs-group":"/tp-master/web","awslogs-region":"ap-northeast-1","awslogs-stream-prefix":"web"}}` | `API_UPSTREAM` | — | `0 / 0 / 0` |

#### tp-master-worker:13

| 項目 | 取得値 |
| --- | --- |
| `状態 / 互換性` | `ACTIVE`、`FARGATE` |
| `ネットワークモード` | `awsvpc` |
| `OS / CPU アーキテクチャ` | `{"cpuArchitecture":"X86_64","operatingSystemFamily":"LINUX"}` |
| `CPU ユニット / メモリ MiB` | `256`、`512` |
| `タスク / 実行ロール` | `tp-master-ecs-task`、`tp-master-ecs-execution` |
| `エフェメラルストレージ（GiB、タスク定義で上書き）` | — |
| `ボリューム` | — |
| `IPC / PID モード` | —、— |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

| コンテナ | 必須 | イメージ | 公開ポート | ログ | 環境変数名 | シークレット名 | マウント / コンテナ HC / 環境ファイル件数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `worker` | `true` | `<アカウントID>.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api:a9a4445` | — | `{"logDriver":"awslogs","options":{"awslogs-group":"/tp-master/worker","awslogs-region":"ap-northeast-1","awslogs-stream-prefix":"worker"}}` | `SQS_QUEUE_URL`、`AWS_REGION`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`DB_SSL_ROOT_CERT`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` | `DB_PASSWORD` | `0 / 0 / 0` |

| アカウント設定 | 実効値 | 種別 |
| --- | --- | --- |
| `awsvpcTrunking` | `disabled` | `user` |
| `containerInsights` | `disabled` | `user` |
| `containerInstanceLongArnFormat` | `enabled` | `user` |
| `containerLongArnFormat` | `enabled` | `user` |
| `defaultLogDriverMode` | `non-blocking` | `user` |
| `dualStackIPv6` | `enabled` | `user` |
| `fargateEventWindows` | `disabled` | `user` |
| `fargateTaskRetirementWaitPeriod` | `7` | `user` |
| `fargateVCPULimit` | `enabled` | `user` |
| `fargateVCPULimit` | `enabled` | `user` |
| `guardDutyActivate` | `disabled` | `aws_managed` |
| `serviceLongArnFormat` | `enabled` | `user` |
| `tagResourceAuthorization` | `on` | `user` |
| `taskLongArnFormat` | `enabled` | `user` |

ECS が列挙したキャパシティープロバイダーは `FARGATE (ACTIVE)`、`FARGATE_SPOT (ACTIVE)`。取得元は `ecs list-clusters`、`list-services`、`list-tasks`、`describe-*`、`get-task-protection`、`list-task-definitions`、`list-account-settings`。

### Application Auto Scaling

| リソース | ディメンション | 最小 | 最大 | 停止設定 |
| --- | --- | --- | --- | --- |
| `service/tp-master/api` | `ecs:service:DesiredCount` | `1` | `4` | `{"DynamicScalingInSuspended":false,"DynamicScalingOutSuspended":false,"ScheduledScalingSuspended":false}` |

| リソース | ポリシー | 方式 | ターゲット追跡 | 段階調整 |
| --- | --- | --- | --- | --- |
| `service/tp-master/api` | `tp-master-api-cpu` | `TargetTrackingScaling` | `{"TargetValue":60.0,"PredefinedMetricSpecification":{"PredefinedMetricType":"ECSServiceAverageCPUUtilization"},"ScaleOutCooldown":30,"ScaleInCooldown":120,"DisableScaleIn":false}` | — |

スケジュールアクションは 0 件。API が返した履歴範囲のスケーリングアクティビティは 22 件。取得元は `application-autoscaling describe-* --service-namespace ecs`。

### Amazon ECR（プライベート）

| リポジトリ | タグ設定 | プッシュ時スキャン | 暗号化 | イメージ項目 / タグ付き項目 | 作成 | タグキー |
| --- | --- | --- | --- | --- | --- | --- |
| `travel-pulse/web` | `IMMUTABLE` | `true` | `AES256` | `43 / 15` | `2026-11-27 11:29:09 JST` | `ManagedBy`、`Project`、`Stack` |
| `travel-pulse/api` | `IMMUTABLE` | `true` | `AES256` | `43 / 15` | `2026-11-27 11:29:09 JST` | `ManagedBy`、`Project`、`Stack` |
| `travel-pulse/watch` | `IMMUTABLE` | `true` | `AES256` | `15 / 5` | `2026-12-10 09:36:45 JST` | `ManagedBy`、`Project`、`Stack` |

| 項目 | 取得値 |
| --- | --- |
| `レジストリスキャン` | `{"scanType":"BASIC","rules":[]}` |
| `レプリケーションのルール` | — |
| `プルスルーキャッシュ` | `0 件` |
| `リポジトリ作成テンプレート` | `0 件` |
| `レジストリポリシー` | `RegistryPolicyNotFoundException` |

#### travel-pulse/web

ライフサイクルルール。`{"rulePriority":1,"selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":200},"action":{"type":"expire"}}`。

| ポリシー文 | 効果 | AWS プリンシパル指定数 | 操作 | 対象ロール等の条件 |
| --- | --- | --- | --- | --- |
| `TeamExecutionRolesPullOnly` | `Allow` | `6` | `ecr:BatchGetImage`、`ecr:GetDownloadUrlForLayer`、`ecr:BatchCheckLayerAvailability` | `{"ArnEquals":{"aws:PrincipalArn":["arn:aws:iam::<アカウントID>:role/tp-team5-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team3-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team6-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team2-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team4-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team1-ecs-execution"]}}` |

| タグ | プッシュ | サイズ（MiB） | ダイジェスト |
| --- | --- | --- | --- |
| `86922bb` | `2026-12-10 23:16:07 JST` | `46.7` | `sha256:43224d839fad72140af4316355635aa01fde19c17c50e1d0c32c687ef3799acc` |
| `f6ec70e` | `2026-12-10 18:07:16 JST` | `46.7` | `sha256:98b529d59945294d67144360f1f3b6dec80f78644c639a68c2794c17a6e96a94` |
| `5b29018` | `2026-12-10 16:04:09 JST` | `46.7` | `sha256:81fb89bf5ebaf232216cd2ae82b76a9b285c7b316dd2e48487fc1f573eb78c80` |
| `5753a6e` | `2026-12-10 09:33:30 JST` | `46.7` | `sha256:aca47b4737ebfc4d98ed4296ff79aa43f2141a0d82bb65623a7e8f69abe41dc6` |
| `181aa76` | `2026-12-10 08:20:24 JST` | `46.7` | `sha256:46d7f1c7fe9648a98594b3086e2f5dd93d98781182e008788fd4d3f9e233ddea` |
| `p-team6-29e9fef` | `2026-12-09 00:46:08 JST` | `46.7` | `sha256:6e85efd22af004d6257e1aced298ca0aaa928bda11cb5d6ff7949d069fb42110` |
| `a9a4445` | `2026-12-07 15:11:02 JST` | `46.7` | `sha256:38377179c5e5768dcf9f4d29ae22b6d924ff4f66a262593d4651461d68001875` |
| `712e0e1` | `2026-12-07 13:54:29 JST` | `46.7` | `sha256:8c11f4472e92b86444a6edcab9eff432ba2555853effbb2781406493e51126ec` |
| `ff61131` | `2026-12-04 18:28:48 JST` | `46.7` | `sha256:0fbbc87126259ff9c118c4d56a5333deb3889d453babfc83dadc67c8926ec0e3` |
| `7d9ea3c` | `2026-12-04 15:12:21 JST` | `46.7` | `sha256:b5ad9d7e1f021cdf593c9c0a276740ff12c50ac2a3280f341579b406f9468001` |
| `a182317` | `2026-11-30 17:03:18 JST` | `46.7` | `sha256:3d01afebbda8d1e77a4120d4d2c147cb3cefeda594b469964fe73ab9f9572471` |
| `4dc1725` | `2026-11-30 16:00:45 JST` | `46.7` | `sha256:450206782d991d0cf04a3b0433463745e4ea1b606400071cee9578b380a9413b` |
| `06a6f2f` | `2026-11-27 14:09:33 JST` | `22.1` | `sha256:0e6b4161d8e31691607bb84d177e6a526e4805fca4e7d2ae022e4caae02bc863` |
| `679962d` | `2026-11-27 11:55:25 JST` | `22.1` | `sha256:4de6c5d884cb7676f9b872888428d4d50a746edb9c69af334641e51a92e8896d` |
| `f7f83bc` | `2026-11-27 11:30:00 JST` | `22.1` | `sha256:46310856c91b24178296a71fd796761a71132128f48aae977516c773471137d0` |

#### travel-pulse/api

ライフサイクルルール。`{"rulePriority":1,"selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":200},"action":{"type":"expire"}}`。

| ポリシー文 | 効果 | AWS プリンシパル指定数 | 操作 | 対象ロール等の条件 |
| --- | --- | --- | --- | --- |
| `TeamExecutionRolesPullOnly` | `Allow` | `6` | `ecr:BatchGetImage`、`ecr:GetDownloadUrlForLayer`、`ecr:BatchCheckLayerAvailability` | `{"ArnEquals":{"aws:PrincipalArn":["arn:aws:iam::<アカウントID>:role/tp-team5-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team3-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team6-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team2-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team4-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team1-ecs-execution"]}}` |

| タグ | プッシュ | サイズ（MiB） | ダイジェスト |
| --- | --- | --- | --- |
| `86922bb` | `2026-12-10 23:15:59 JST` | `81.4` | `sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |
| `f6ec70e` | `2026-12-10 18:07:07 JST` | `81.4` | `sha256:ad1779714a76872617663f157032661baab22d7ab4f11ee01331488e72298fda` |
| `5b29018` | `2026-12-10 16:03:59 JST` | `81.4` | `sha256:717fae685092cf932bea837dd68cb23043b4d91bd8b02251e3ad57af0268ddfa` |
| `5753a6e` | `2026-12-10 09:33:13 JST` | `81.4` | `sha256:76c6a0a0654d750f584c8b223d78f18ea3766cab749cc9f46136a24da163016a` |
| `181aa76` | `2026-12-10 08:20:20 JST` | `81.3` | `sha256:7016f669ab6651a9806de933de942de03d9cb3bc7348d0d7aa72cbaf95abf059` |
| `p-team6-29e9fef` | `2026-12-09 00:46:02 JST` | `81.2` | `sha256:eb266a9f82d6ecc8576e2946354d8c111f4916a764962fb98e7f3c4c1fa21795` |
| `a9a4445` | `2026-12-07 15:10:52 JST` | `81.2` | `sha256:8571c84035c9ab66a55800970fc9c5d62f89ede5eda67af37aa507cca328101c` |
| `712e0e1` | `2026-12-07 13:54:19 JST` | `81.2` | `sha256:f4105e9f602acc5a99e2503cdbb360e6012f904f20b412676c2e28953596f851` |
| `ff61131` | `2026-12-04 18:28:42 JST` | `81.2` | `sha256:6b4c31b81a46ab82b50491e18ebfc289d85dd4997cfd68543fd14179e0c6a950` |
| `7d9ea3c` | `2026-12-04 15:12:13 JST` | `81.2` | `sha256:55a6569b7a102b91aecaa5fd44262cfdfadf12ae06d1b454e2ed738dfa0c317d` |
| `a182317` | `2026-11-30 17:03:08 JST` | `81.0` | `sha256:c8eb45073d4f85286839845e6294a2da97bbbe6161487444dccc171cfa7f79b5` |
| `4dc1725` | `2026-11-30 16:00:30 JST` | `81.0` | `sha256:885e61a1409cfb1fa24ff00b9f50944defa30e819d141910ff120ccff51328e3` |
| `06a6f2f` | `2026-11-27 14:09:29 JST` | `81.0` | `sha256:e5b366090ca274f167e28f48352348998134e8c6e5f78e1aa5a566977b1e9c0b` |
| `679962d` | `2026-11-27 11:55:21 JST` | `80.9` | `sha256:1e1d6dc03edad530fbb15f7d46355ec47f972818757b922e82534a8ac19202c1` |
| `f7f83bc` | `2026-11-27 11:29:57 JST` | `80.9` | `sha256:34d121e4ebceeb92e100e8eda5f0b2bf048f2c92e1ace32681def21f64c1468d` |

#### travel-pulse/watch

ライフサイクルルール。`{"rulePriority":1,"selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":200},"action":{"type":"expire"}}`。

| ポリシー文 | 効果 | AWS プリンシパル指定数 | 操作 | 対象ロール等の条件 |
| --- | --- | --- | --- | --- |
| `TeamExecutionRolesPullOnly` | `Allow` | `6` | `ecr:BatchGetImage`、`ecr:GetDownloadUrlForLayer`、`ecr:BatchCheckLayerAvailability` | `{"ArnEquals":{"aws:PrincipalArn":["arn:aws:iam::<アカウントID>:role/tp-team5-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team3-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team6-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team2-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team4-ecs-execution","arn:aws:iam::<アカウントID>:role/tp-team1-ecs-execution"]}}` |

| タグ | プッシュ | サイズ（MiB） | ダイジェスト |
| --- | --- | --- | --- |
| `86922bb` | `2026-12-10 23:16:15 JST` | `328.5` | `sha256:7cb59f7846d483d7dfa4226466340d9c044aac8357b77c4076a971cd465b886f` |
| `f6ec70e` | `2026-12-10 18:07:55 JST` | `328.5` | `sha256:893e7da8b2e6446594e476d3b692cb25de8ad12a597ebac8ca5c5eb0c44921b4` |
| `0c512c8` | `2026-12-10 16:58:17 JST` | `328.1` | `sha256:5bf7b19c39df8afca58057d3aea3199a92307d4c5913ac4679f6d91733238e55` |
| `5b29018` | `2026-12-10 16:04:12 JST` | `327.9` | `sha256:3e23957e0b21b94ac94d61897e460e763ebdde2d5da35159fe6154f8e510a6be` |
| `5753a6e` | `2026-12-10 09:39:11 JST` | `327.8` | `sha256:3775f0ec931a45c8c37ff945bc96ce8d0dea2f77468446e05f1869c1d0e86048` |

取得元は `ecr describe-repositories`、`describe-images`、`describe-registry`、`get-registry-*`、`get-repository-policy`、`get-lifecycle-policy`、`list-tags-for-resource`。

CLI の補足。`get-registry-policy` → `RegistryPolicyNotFoundException`。


## ネットワークとロードバランサー（東京）

### VPC

| VPC | デフォルト | IPv4 CIDR |
| --- | --- | --- |
| `vpc-066e8ecfd11e1488d` | いいえ | `10.0.0.0/16` |
| `vpc-0c4a460451fa1f48d` | はい | `172.31.0.0/16` |

### Application Load Balancer

`tp-master` が 1 件。状態は `active`、スキームは `internet-facing`、対象は `vpc-066e8ecfd11e1488d`。HTTP 80 のリスナーが 1 件。優先度 10 の `/api/*` ルールと既定ルールはいずれも `forward`。

| ターゲットグループ | ポート | 種類 | ヘルスチェックパス | 登録先 | 状態 |
| --- | --- | --- | --- | --- | --- |
| `tp-master-api` | `HTTP 3000` | `ip` | `/api/health` | `10.0.0.35:3000` | `healthy` |
| `tp-master-web` | `HTTP 8080` | `ip` | `/healthz` | `10.0.1.99:8080` | `healthy` |

取得元は `ec2 describe-vpcs` と `elbv2 describe-load-balancers`、`describe-listeners`、`describe-rules`、`describe-target-groups`、`describe-target-health`。

### サブネットとネットワーク属性

| サブネット | 名前 | VPC | AZ | IPv4 CIDR | 空き IPv4 | パブリック IPv4 自動割り当て |
| --- | --- | --- | --- | --- | --- | --- |
| `subnet-059ec53adbaa159f9` | `tp-master-public-0` | `vpc-066e8ecfd11e1488d` | `ap-northeast-1a` | `10.0.0.0/24` | 248 | `false` |
| `subnet-0b28faaa6efacf11a` | `tp-master-private-0` | `vpc-066e8ecfd11e1488d` | `ap-northeast-1a` | `10.0.10.0/24` | 250 | `false` |
| `subnet-0c614548a15731b24` | `tp-master-public-1` | `vpc-066e8ecfd11e1488d` | `ap-northeast-1c` | `10.0.1.0/24` | 249 | `false` |
| `subnet-095ae236b976fbaf8` | `tp-master-private-1` | `vpc-066e8ecfd11e1488d` | `ap-northeast-1c` | `10.0.11.0/24` | 250 | `false` |
| `subnet-03cf1e3b30b463c21` | — | `vpc-0c4a460451fa1f48d` | `ap-northeast-1a` | `172.31.32.0/20` | 4091 | `true` |
| `subnet-04b5c48d1ce8b82a5` | — | `vpc-0c4a460451fa1f48d` | `ap-northeast-1c` | `172.31.0.0/20` | 4091 | `true` |
| `subnet-06d6e4686928d58cf` | — | `vpc-0c4a460451fa1f48d` | `ap-northeast-1d` | `172.31.16.0/20` | 4091 | `true` |

非デフォルト VPC の属性。

| 属性 | 取得値 |
| --- | --- |
| `enableDnsSupport` | `true` |
| `enableDnsHostnames` | `true` |
| `enableNetworkAddressUsageMetrics` | `false` |

### ルート・ゲートウェイ・DHCP

| ルートテーブル | 名前 | VPC | メイン / 明示関連サブネット | 宛先 → ルート先（状態） |
| --- | --- | --- | --- | --- |
| `rtb-0070f134abb7063bf` | `tp-master-private` | `vpc-066e8ecfd11e1488d` | 通常 / `subnet-095ae236b976fbaf8`、`subnet-0b28faaa6efacf11a` | `10.0.0.0/16` → `local`（`active`） |
| `rtb-0190e4e05863297e7` | — | `vpc-066e8ecfd11e1488d` | メイン / — | `10.0.0.0/16` → `local`（`active`） |
| `rtb-0798cb1036416cea9` | `tp-master-public` | `vpc-066e8ecfd11e1488d` | 通常 / `subnet-059ec53adbaa159f9`、`subnet-0c614548a15731b24` | `10.0.0.0/16` → `local`（`active`）、`0.0.0.0/0` → `igw-098ed81ab79d5ad04`（`active`） |
| `rtb-0e8f801bd46d5ea46` | — | `vpc-0c4a460451fa1f48d` | メイン / — | `172.31.0.0/16` → `local`（`active`）、`0.0.0.0/0` → `igw-0118afe388a113eaf`（`active`） |

| インターネットゲートウェイ | 名前 | 接続 VPC / 状態 |
| --- | --- | --- |
| `igw-0118afe388a113eaf` | — | `vpc-0c4a460451fa1f48d` / `available` |
| `igw-098ed81ab79d5ad04` | `tp-master` | `vpc-066e8ecfd11e1488d` / `available` |

| DHCP オプション | タグ名 | 構成 |
| --- | --- | --- |
| `dopt-0d18582ac5aa75a48` | — | `domain-name`=`ap-northeast-1.compute.internal`、`domain-name-servers`=`AmazonProvidedDNS` |

### セキュリティグループとネットワーク ACL

| SG | グループ名 | VPC | インバウンド / アウトバウンドのルール数 |
| --- | --- | --- | --- |
| `sg-07678d7ae0e823bb3` | `default` | `vpc-066e8ecfd11e1488d` | 1 / 1 |
| `sg-0fc1a3037096277bb` | `tp-master-alb` | `vpc-066e8ecfd11e1488d` | 6 / 1 |
| `sg-08bdd629705112c2b` | `tp-master-app` | `vpc-066e8ecfd11e1488d` | 2 / 2 |
| `sg-0ec93a738ba66d22f` | `tp-master-data` | `vpc-066e8ecfd11e1488d` | 2 / 0 |
| `sg-0e7faa27df2e7fef8` | `default` | `vpc-0c4a460451fa1f48d` | 1 / 1 |

| SG | 方向 | プロトコル | ポート | 送信元または送信先 | ルール ID |
| --- | --- | --- | --- | --- | --- |
| `default` | インバウンド | `-1` | `-1` | `sg-07678d7ae0e823bb3` | `sgr-0263381974b06d9ce` |
| `default` | アウトバウンド | `-1` | `-1` | `0.0.0.0/0` | `sgr-015414bc47ed8b44d` |
| `tp-master-app` | インバウンド | `tcp` | `3000` | `sg-0fc1a3037096277bb` | `sgr-0384339abcf52d07a` |
| `tp-master-app` | インバウンド | `tcp` | `8080` | `sg-0fc1a3037096277bb` | `sgr-09a2d71039afa9cbb` |
| `tp-master-app` | アウトバウンド | `-1` | `-1` | `10.0.0.0/16` | `sgr-0b85906d5c794454d` |
| `tp-master-app` | アウトバウンド | `tcp` | `443` | `0.0.0.0/0` | `sgr-0bf50f857145e423e` |
| `default` | インバウンド | `-1` | `-1` | `sg-0e7faa27df2e7fef8` | `sgr-0f8a717146a6fd2f6` |
| `default` | アウトバウンド | `-1` | `-1` | `0.0.0.0/0` | `sgr-0a2c7cc1f8fa0ee07` |
| `tp-master-data` | インバウンド | `tcp` | `6379` | `sg-08bdd629705112c2b` | `sgr-0023fbe28e623d54d` |
| `tp-master-data` | インバウンド | `tcp` | `5432` | `sg-08bdd629705112c2b` | `sgr-01a495d6b28a6929a` |
| `tp-master-alb` | インバウンド | `tcp` | `80` | `202.32.215.122/32` | `sgr-05329d2b23bb299e0` |
| `tp-master-alb` | インバウンド | `tcp` | `80` | `217.178.133.165/32` | `sgr-0719c90d50dfb1ab6` |
| `tp-master-alb` | インバウンド | `tcp` | `80` | `153.240.45.22/32` | `sgr-0879a18b94c537bd5` |
| `tp-master-alb` | インバウンド | `tcp` | `80` | `210.170.180.101/32` | `sgr-0bd52ef1119f20a44` |
| `tp-master-alb` | インバウンド | `tcp` | `80` | `217.178.162.127/32` | `sgr-0c741806a0f4c51fa` |
| `tp-master-alb` | インバウンド | `tcp` | `80` | `133.130.171.25/32` | `sgr-0c75f3659379b12e1` |
| `tp-master-alb` | アウトバウンド | `-1` | `-1` | `10.0.0.0/16` | `sgr-0c559ba44da004b9b` |

| ACL | VPC | デフォルト | 関連サブネット | 関連ルール |
| --- | --- | --- | --- | --- |
| `acl-06519dad90ae17d99` | `vpc-0c4a460451fa1f48d` | `true` | `subnet-06d6e4686928d58cf`、`subnet-03cf1e3b30b463c21`、`subnet-04b5c48d1ce8b82a5` | 出 100 `allow` `0.0.0.0/0` proto=`-1`、出 32767 `deny` `0.0.0.0/0` proto=`-1`、入 100 `allow` `0.0.0.0/0` proto=`-1`、入 32767 `deny` `0.0.0.0/0` proto=`-1` |
| `acl-004c8a0dff4d8668e` | `vpc-066e8ecfd11e1488d` | `true` | `subnet-0b28faaa6efacf11a`、`subnet-059ec53adbaa159f9`、`subnet-0c614548a15731b24`、`subnet-095ae236b976fbaf8` | 出 100 `allow` `0.0.0.0/0` proto=`-1`、出 32767 `deny` `0.0.0.0/0` proto=`-1`、入 100 `allow` `0.0.0.0/0` proto=`-1`、入 32767 `deny` `0.0.0.0/0` proto=`-1` |

### ENI と Elastic IP

| ENI | 種類 / 状態 | サブネット / AZ | プライベート IPv4 | パブリック IPv4 | SG |
| --- | --- | --- | --- | --- | --- |
| `eni-012e4dedd3e7f2536` | `interface` / `in-use` | `subnet-059ec53adbaa159f9` / `ap-northeast-1a` | `10.0.0.180` | `18.183.134.147` | `sg-08bdd629705112c2b` |
| `eni-03adc4be3823a02fd` | `interface` / `in-use` | `subnet-059ec53adbaa159f9` / `ap-northeast-1a` | `10.0.0.35` | `52.194.205.172` | `sg-08bdd629705112c2b` |
| `eni-0ae948e83eb6ba38d` | `interface` / `in-use` | `subnet-059ec53adbaa159f9` / `ap-northeast-1a` | `10.0.0.79` | `57.182.123.87` | `sg-0fc1a3037096277bb` |
| `eni-0ed9045e4bfdafbed` | `interface` / `in-use` | `subnet-095ae236b976fbaf8` / `ap-northeast-1c` | `10.0.11.4` | — | `sg-0ec93a738ba66d22f` |
| `eni-0a574a49c5d3e4e08` | `interface` / `in-use` | `subnet-0b28faaa6efacf11a` / `ap-northeast-1a` | `10.0.10.242` | — | `sg-0ec93a738ba66d22f` |
| `eni-0717080efe3a2e959` | `interface` / `in-use` | `subnet-0c614548a15731b24` / `ap-northeast-1c` | `10.0.1.99` | `54.238.239.82` | `sg-08bdd629705112c2b` |
| `eni-0cb53497928c7758d` | `interface` / `in-use` | `subnet-0c614548a15731b24` / `ap-northeast-1c` | `10.0.1.233` | `13.159.109.168` | `sg-0fc1a3037096277bb` |

| Elastic IP | 割当 ID | 関連付け ID | インターフェイス ID |
| --- | --- | --- | --- |
| `13.159.109.168` | `eipalloc-0af612df6926174e8` | `eipassoc-03ada78399ab24560` | `eni-0cb53497928c7758d` |
| `57.182.123.87` | `eipalloc-07136c3aae2d91f52` | `eipassoc-03b09078683588f33` | `eni-0ae948e83eb6ba38d` |

### ALB・ターゲットグループの設定

| ALB | DNS 名 | AZ / サブネット | SG | アドレスタイプ |
| --- | --- | --- | --- | --- |
| `tp-master` | `tp-master-1448342499.ap-northeast-1.elb.amazonaws.com` | `ap-northeast-1a` / `subnet-059ec53adbaa159f9`、`ap-northeast-1c` / `subnet-0c614548a15731b24` | `sg-0fc1a3037096277bb` | `ipv4` |

| ターゲットグループ | ヘルスチェック | 正常 / 異常しきい値 | 間隔 / タイムアウト（秒） | 正常コード |
| --- | --- | --- | --- | --- |
| `tp-master-api` | `HTTP` / `traffic-port` / `/api/health` | 2 / 3 | 10 / 5 | `200` |
| `tp-master-web` | `HTTP` / `traffic-port` / `/healthz` | 2 / 3 | 10 / 5 | `200` |

| 対象 | 属性 | 値 |
| --- | --- | --- |
| `ALB 属性 tp-master` | `access_logs.s3.enabled` | `false` |
| `ALB 属性 tp-master` | `access_logs.s3.bucket` | — |
| `ALB 属性 tp-master` | `access_logs.s3.prefix` | — |
| `ALB 属性 tp-master` | `health_check_logs.s3.enabled` | `false` |
| `ALB 属性 tp-master` | `health_check_logs.s3.bucket` | — |
| `ALB 属性 tp-master` | `health_check_logs.s3.prefix` | — |
| `ALB 属性 tp-master` | `idle_timeout.timeout_seconds` | `60` |
| `ALB 属性 tp-master` | `deletion_protection.enabled` | `false` |
| `ALB 属性 tp-master` | `routing.http2.enabled` | `true` |
| `ALB 属性 tp-master` | `routing.http.drop_invalid_header_fields.enabled` | `true` |
| `ALB 属性 tp-master` | `routing.http.xff_client_port.enabled` | `false` |
| `ALB 属性 tp-master` | `routing.http.preserve_host_header.enabled` | `false` |
| `ALB 属性 tp-master` | `routing.http.xff_header_processing.mode` | `append` |
| `ALB 属性 tp-master` | `load_balancing.cross_zone.enabled` | `true` |
| `ALB 属性 tp-master` | `routing.http.desync_mitigation_mode` | `defensive` |
| `ALB 属性 tp-master` | `client_keep_alive.seconds` | `3600` |
| `ALB 属性 tp-master` | `waf.fail_open.enabled` | `false` |
| `ALB 属性 tp-master` | `routing.http.x_amzn_tls_version_and_cipher_suite.enabled` | `false` |
| `ALB 属性 tp-master` | `routing.http.x_amzn_tls_kx.enabled` | `false` |
| `ALB 属性 tp-master` | `zonal_shift.config.enabled` | `false` |
| `ALB 属性 tp-master` | `connection_logs.s3.enabled` | `false` |
| `ALB 属性 tp-master` | `connection_logs.s3.bucket` | — |
| `ALB 属性 tp-master` | `connection_logs.s3.prefix` | — |
| `TG 属性 tp-master-api` | `target_group_health.unhealthy_state_routing.minimum_healthy_targets.percentage` | `off` |
| `TG 属性 tp-master-api` | `deregistration_delay.timeout_seconds` | `10` |
| `TG 属性 tp-master-api` | `stickiness.type` | `lb_cookie` |
| `TG 属性 tp-master-api` | `stickiness.lb_cookie.duration_seconds` | `86400` |
| `TG 属性 tp-master-api` | `slow_start.duration_seconds` | `0` |
| `TG 属性 tp-master-api` | `stickiness.app_cookie.duration_seconds` | `86400` |
| `TG 属性 tp-master-api` | `load_balancing.algorithm.type` | `round_robin` |
| `TG 属性 tp-master-api` | `load_balancing.cross_zone.enabled` | `use_load_balancer_configuration` |
| `TG 属性 tp-master-api` | `target_group_health.dns_failover.minimum_healthy_targets.percentage` | `off` |
| `TG 属性 tp-master-api` | `target_group_health.unhealthy_state_routing.minimum_healthy_targets.count` | `1` |
| `TG 属性 tp-master-api` | `stickiness.enabled` | `false` |
| `TG 属性 tp-master-api` | `target_group_health.dns_failover.minimum_healthy_targets.count` | `1` |
| `TG 属性 tp-master-api` | `stickiness.app_cookie.cookie_name` | — |
| `TG 属性 tp-master-api` | `load_balancing.algorithm.anomaly_mitigation` | `off` |
| `TG 属性 tp-master-web` | `target_group_health.unhealthy_state_routing.minimum_healthy_targets.percentage` | `off` |
| `TG 属性 tp-master-web` | `deregistration_delay.timeout_seconds` | `10` |
| `TG 属性 tp-master-web` | `stickiness.type` | `lb_cookie` |
| `TG 属性 tp-master-web` | `stickiness.lb_cookie.duration_seconds` | `86400` |
| `TG 属性 tp-master-web` | `slow_start.duration_seconds` | `0` |
| `TG 属性 tp-master-web` | `stickiness.app_cookie.duration_seconds` | `86400` |
| `TG 属性 tp-master-web` | `load_balancing.algorithm.type` | `round_robin` |
| `TG 属性 tp-master-web` | `load_balancing.cross_zone.enabled` | `use_load_balancer_configuration` |
| `TG 属性 tp-master-web` | `target_group_health.dns_failover.minimum_healthy_targets.percentage` | `off` |
| `TG 属性 tp-master-web` | `target_group_health.unhealthy_state_routing.minimum_healthy_targets.count` | `1` |
| `TG 属性 tp-master-web` | `stickiness.enabled` | `false` |
| `TG 属性 tp-master-web` | `target_group_health.dns_failover.minimum_healthy_targets.count` | `1` |
| `TG 属性 tp-master-web` | `stickiness.app_cookie.cookie_name` | — |
| `TG 属性 tp-master-web` | `load_balancing.algorithm.anomaly_mitigation` | `off` |

### ネットワーク関連リソースと EC2・EBS の件数

| 確認項目 | 結果 | 取得元 |
| --- | --- | --- |
| サブネット | 7 件 | `ec2 describe-subnets` |
| セキュリティグループ | 5 件 | `ec2 describe-security-groups` |
| セキュリティグループルール | 17 件 | `ec2 describe-security-group-rules` |
| ネットワークインターフェイス | 7 件 | `ec2 describe-network-interfaces` |
| ルートテーブル | 4 件 | `ec2 describe-route-tables` |
| インターネットゲートウェイ | 2 件 | `ec2 describe-internet-gateways` |
| DHCP オプション | 1 件 | `ec2 describe-dhcp-options` |
| Elastic IP | 2 件 | `ec2 describe-addresses` |
| NAT ゲートウェイ | 0 件 | `ec2 describe-nat-gateways` |
| ネットワーク ACL | 2 件 | `ec2 describe-network-acls` |
| VPC エンドポイント | 0 件 | `ec2 describe-vpc-endpoints` |
| VPC ピアリング | 0 件 | `ec2 describe-vpc-peering-connections` |
| Transit Gateway | 0 件 | `ec2 describe-transit-gateways` |
| Transit Gateway アタッチメント | 0 件 | `ec2 describe-transit-gateway-attachments` |
| VPN ゲートウェイ | 0 件 | `ec2 describe-vpn-gateways` |
| VPN 接続 | 0 件 | `ec2 describe-vpn-connections` |
| カスタマーゲートウェイ | 0 件 | `ec2 describe-customer-gateways` |
| VPC Flow Logs | 0 件 | `ec2 describe-flow-logs` |
| EC2 インスタンス | 0 件 | `ec2 describe-instances` |
| EBS ボリューム | 0 件 | `ec2 describe-volumes` |
| 自己所有 EBS スナップショット | 0 件 | `ec2 describe-snapshots --owner-ids self` |
| 自己所有 AMI | 0 件 | `ec2 describe-images --owners self` |
| 起動テンプレート | 0 件 | `ec2 describe-launch-templates` |
| EC2 Auto Scaling グループ | 0 件 | `autoscaling describe-auto-scaling-groups` |
| Classic Load Balancer | 0 件 | `elb describe-load-balancers` |
| EBS デフォルト暗号化 | `EbsEncryptionByDefault`=`false` | `ec2 get-ebs-encryption-by-default` |
| EBS デフォルト KMS キー | `KmsKeyId`=`alias/aws/ebs` | `ec2 get-ebs-default-kms-key-id` |
| ALB 情報 | 1 件 | `elbv2 describe-load-balancers` |
| ターゲットグループ情報 | 2 件 | `elbv2 describe-target-groups` |

上表の CLI 開始時刻は 2026-12-11T09:51:34+09:00 ～ 2026-12-11T09:51:44+09:00。AWS CLI の通常のページ取得を使用。

### ネットワークと EC2 の追加照会（東京）

いずれも 2026-12-11 09:51:05〜09:51:24 JST の照会で正常応答を取得しました。

| 項目 | 件数 | AWS CLI |
| --- | --- | --- |
| VPC IP Address Manager のプール | 0 | `ec2 describe-ipam-pools` |
| AWS Network Firewall ファイアウォール | 0 | `network-firewall list-firewalls` |
| Route 53 Resolver エンドポイント | 0 | `route53resolver list-resolver-endpoints` |
| EC2 キーペア | 0 | `ec2 describe-key-pairs` |

## Amazon S3

| 対象 | 取得結果 |
| --- | --- |
| `アカウントの汎用バケット` | `2 件` |
| `東京のアクセスポイント` | `0 件` |
| `マルチリージョンアクセスポイント` | `AccessDenied` |
| `東京のディレクトリバケット` | `0 件` |
| `東京の S3 Tables` | `0 件` |
| `東京の S3 Vectors` | `0 件` |
| `東京のストレージレンズ設定` | `0 件` |

アカウントのパブリックアクセスブロック。`NoSuchPublicAccessBlockConfiguration`。

### travel-pulse-tfstate-<アカウントID>

| 項目 | 取得値 |
| --- | --- |
| `リージョン / 作成日時` | `ap-northeast-1`、`2026-11-26 18:33:33 JST` |
| `バージョニング` | `{"Status":"Enabled"}` |
| `暗号化` | `{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"},"BucketKeyEnabled":false,"BlockedEncryptionTypes":{"EncryptionType":["SSE-C"]}}]}` |
| `所有権 / ACL` | `{"Rules":[{"ObjectOwnership":"BucketOwnerEnforced"}]}`、`{"Permission":"FULL_CONTROL","GranteeType":"CanonicalUser","BucketOwner":true}` |
| `バケットのパブリックアクセスブロック` | `{"BlockPublicAcls":true,"IgnorePublicAcls":true,"BlockPublicPolicy":true,"RestrictPublicBuckets":true}` |
| `バケットポリシー公開判定` | `{"IsPublic":false}` |
| `バケットポリシー文の件数` | `1` |
| `アクセスログ` | — |
| `イベント通知` | — |
| `ライフサイクル` | — |
| `レプリケーション` | — |
| `ウェブサイト` | — |
| `CORS` | — |
| `Object Lock` | — |
| `Transfer Acceleration` | — |
| `ABAC` | `Disabled` |
| `Requester Pays` | `BucketOwner` |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |
| `Analytics / Inventory / Metrics / Intelligent-Tiering` | `0 件`、`0 件`、`0 件`、`0 件` |

| ポリシー文 | 効果 | プリンシパル | 操作 | 対象 | 条件 |
| --- | --- | --- | --- | --- | --- |
| `DenyInsecureTransport` | `Deny` | `*` | `s3:*` | `arn:aws:s3:::travel-pulse-tfstate-<アカウントID>`、`arn:aws:s3:::travel-pulse-tfstate-<アカウントID>/*` | `{"Bool":{"aws:SecureTransport":"false"}}` |

CLI の補足。`get-bucket-website` → `NoSuchWebsiteConfiguration`、`get-bucket-cors` → `NoSuchCORSConfiguration`、`get-bucket-replication` → `ReplicationConfigurationNotFoundError`、`get-bucket-lifecycle-configuration` → `NoSuchLifecycleConfiguration`、`get-object-lock-configuration` → `ObjectLockConfigurationNotFoundError`。

### travel-pulse-watch-<アカウントID>

| 項目 | 取得値 |
| --- | --- |
| `リージョン / 作成日時` | `ap-northeast-1`、`2026-12-10 09:36:48 JST` |
| `バージョニング` | — |
| `暗号化` | `{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"},"BucketKeyEnabled":false,"BlockedEncryptionTypes":{"EncryptionType":["SSE-C"]}}]}` |
| `所有権 / ACL` | `{"Rules":[{"ObjectOwnership":"BucketOwnerEnforced"}]}`、`{"Permission":"FULL_CONTROL","GranteeType":"CanonicalUser","BucketOwner":true}` |
| `バケットのパブリックアクセスブロック` | `{"BlockPublicAcls":true,"IgnorePublicAcls":true,"BlockPublicPolicy":true,"RestrictPublicBuckets":true}` |
| `バケットポリシー公開判定` | `{"IsPublic":false}` |
| `バケットポリシー文の件数` | `15` |
| `アクセスログ` | — |
| `イベント通知` | — |
| `ライフサイクル` | `{"Expiration":{"Days":90},"ID":"expire-90d","Filter":{"Prefix":""},"Status":"Enabled"}` |
| `レプリケーション` | — |
| `ウェブサイト` | — |
| `CORS` | — |
| `Object Lock` | — |
| `Transfer Acceleration` | — |
| `ABAC` | `Disabled` |
| `Requester Pays` | `BucketOwner` |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |
| `Analytics / Inventory / Metrics / Intelligent-Tiering` | `0 件`、`0 件`、`0 件`、`0 件` |

| ポリシー文 | 効果 | プリンシパル | 操作 | 対象 | 条件 |
| --- | --- | --- | --- | --- | --- |
| `DenyInsecureTransport` | `Deny` | `*` | `s3:*` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>`、`arn:aws:s3:::travel-pulse-watch-<アカウントID>/*` | `{"Bool":{"aws:SecureTransport":"false"}}` |
| `WatchPutGetmaster` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:PutObject`、`s3:GetObject` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>/master/*` | `{"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-master-ops-watch"}}` |
| `WatchListmaster` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:ListBucket` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>` | `{"StringLike":{"s3:prefix":"master/*"},"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-master-ops-watch"}}` |
| `WatchPutGetteam1` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:PutObject`、`s3:GetObject` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>/team1/*` | `{"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team1-ops-watch"}}` |
| `WatchListteam1` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:ListBucket` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>` | `{"StringLike":{"s3:prefix":"team1/*"},"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team1-ops-watch"}}` |
| `WatchPutGetteam2` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:PutObject`、`s3:GetObject` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>/team2/*` | `{"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team2-ops-watch"}}` |
| `WatchListteam2` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:ListBucket` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>` | `{"StringLike":{"s3:prefix":"team2/*"},"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team2-ops-watch"}}` |
| `WatchPutGetteam3` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:PutObject`、`s3:GetObject` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>/team3/*` | `{"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team3-ops-watch"}}` |
| `WatchListteam3` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:ListBucket` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>` | `{"StringLike":{"s3:prefix":"team3/*"},"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team3-ops-watch"}}` |
| `WatchPutGetteam4` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:PutObject`、`s3:GetObject` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>/team4/*` | `{"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team4-ops-watch"}}` |
| `WatchListteam4` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:ListBucket` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>` | `{"StringLike":{"s3:prefix":"team4/*"},"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team4-ops-watch"}}` |
| `WatchPutGetteam5` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:PutObject`、`s3:GetObject` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>/team5/*` | `{"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team5-ops-watch"}}` |
| `WatchListteam5` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:ListBucket` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>` | `{"StringLike":{"s3:prefix":"team5/*"},"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team5-ops-watch"}}` |
| `WatchPutGetteam6` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:PutObject`、`s3:GetObject` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>/team6/*` | `{"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team6-ops-watch"}}` |
| `WatchListteam6` | `Allow` | `{"AWS":"arn:aws:iam::<アカウントID>:root"}` | `s3:ListBucket` | `arn:aws:s3:::travel-pulse-watch-<アカウントID>` | `{"StringLike":{"s3:prefix":"team6/*"},"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::<アカウントID>:role/tp-team6-ops-watch"}}` |

CLI の補足。`get-bucket-replication` → `ReplicationConfigurationNotFoundError`、`get-bucket-website` → `NoSuchWebsiteConfiguration`、`get-bucket-cors` → `NoSuchCORSConfiguration`、`get-object-lock-configuration` → `ObjectLockConfigurationNotFoundError`。

取得元は `s3api list-buckets`、`get-bucket-*`、`get-object-lock-configuration`、`list-bucket-*`、`list-directory-buckets`、`s3control`、`s3tables list-table-buckets` と `s3vectors list-vector-buckets`。

CLI の補足。`list-multi-region-access-points` → `AccessDenied`、`get-public-access-block` → `NoSuchPublicAccessBlockConfiguration`。

## データベースとキャッシュ（東京）

### Amazon RDS

| 対象 | 取得結果 |
| --- | --- |
| `DB インスタンス` | `1 件` |
| `DB クラスタ` | `0 件` |
| `DB サブネットグループ` | `1 件` |
| `DB パラメータグループ` | `2 件` |
| `DB クラスタスナップショット` | `0 件` |
| `RDS Proxy` | `0 件` |
| `イベントサブスクリプション` | `0 件` |
| `リザーブド DB インスタンス` | `0 件` |
| `保留中のメンテナンス` | `1 件` |
| `グローバル DB クラスタ` | `0 件` |
| `統合` | `0 件` |

| RDS リソース | アクション | AWS の説明 | 適用日時 |
| --- | --- | --- | --- |
| `tp-master-db` | `system-update` | `New Operating System update is available` | `未設定（応答に日付なし）` |

#### tp-master-db

| 項目 | 取得値 |
| --- | --- |
| `状態 / 作成` | `available`、`2026-12-04 13:56:32 JST` |
| `エンジン / バージョン / クラス` | `postgres`、`17.9`、`db.t4g.micro` |
| `エンドポイント / ポート` | `{"Address":"tp-master-db.czay4s8gqoqi.ap-northeast-1.rds.amazonaws.com","Port":5432}` |
| `パブリックアクセス / IAM DB 認証` | `false`、`false` |
| `AZ / セカンダリ AZ / Multi-AZ` | `ap-northeast-1c`、—、`false` |
| `VPC / SG` | `vpc-066e8ecfd11e1488d`、`sg-0ec93a738ba66d22f` |
| `DB サブネットグループ / サブネット` | `tp-master`、`subnet-0b28faaa6efacf11a`、`subnet-095ae236b976fbaf8` |
| `ストレージ` | `{"StorageType":"gp3","AllocatedStorage":20,"Iops":3000,"StorageThroughput":125,"DedicatedLogVolume":false}` |
| `ストレージ暗号化 / KMS` | `true`、`{"KeyId":"42f4e6ec-b3ed-4057-9629-7710eea448b6","KeyManager":"AWS","KeyState":"Enabled","KeySpec":"SYMMETRIC_DEFAULT","Enabled":true}`、`alias/aws/rds` |
| `自動バックアップ（日） / バックアップウィンドウ（UTC）` | `1`、`17:26-17:56` |
| `ポイントインタイム復元範囲（取得時）` | `{"EarliestTime":"2026-12-10 09:32:23 JST","LatestTime":"2026-12-11 09:32:23 JST","状態":"active"}` |
| `メンテナンスウィンドウ（UTC） / マイナー自動更新` | `thu:16:42-thu:17:12`、`true` |
| `削除保護` | `false` |
| `DB パラメーターグループ` | `{"DBParameterGroupName":"tp-master-pg17","ParameterApplyStatus":"in-sync"}` |
| `DB 監視とログ` | `{"DatabaseInsightsMode":"standard","PerformanceInsightsEnabled":false,"MonitoringInterval":0}` |
| `CA / 証明書有効期限` | `rds-ca-rsa2048-g1`、`2027-12-04 13:54:42 JST` |
| `反映待ちの設定キー` | — |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

| DB パラメーター | 設定値 | 設定元 | 適用方式 |
| --- | --- | --- | --- |
| `log_min_duration_statement` | `500` | `user` | `immediate` |
| `rds.force_ssl` | `1` | `system` | `pending-reboot` |

DB スナップショットは 3 件。

| スナップショット | DB | 方式 | 状態 | 暗号化 | 作成 |
| --- | --- | --- | --- | --- | --- |
| `rds:tp-master-db-2026-12-08-17-38` | `tp-master-db` | `automated` | `available` | `true` | `2026-12-09 02:38:11 JST` |
| `rds:tp-master-db-2026-12-09-17-38` | `tp-master-db` | `automated` | `available` | `true` | `2026-12-10 02:38:09 JST` |
| `rds:tp-master-db-2026-12-10-17-38` | `tp-master-db` | `automated` | `available` | `true` | `2026-12-11 02:38:14 JST` |

取得元は `rds describe-db-*`、`describe-event-subscriptions`、`describe-global-clusters`、`describe-integrations`、`describe-pending-maintenance-actions`、`list-tags-for-resource`、`kms describe-key`、`kms list-aliases`。

### Amazon ElastiCache

| 対象 | 取得結果 |
| --- | --- |
| `レプリケーショングループ` | `1 件` |
| `キャッシュクラスタ` | `1 件` |
| `サーバーレスキャッシュ` | `0 件` |
| `スナップショット` | `0 件` |
| `グローバルレプリケーショングループ` | `0 件` |
| `ユーザーグループ` | `1 件` |
| `リザーブドキャッシュノード` | `0 件` |

#### tp-master-cache

| 項目 | 取得値 |
| --- | --- |
| `状態` | `available` |
| `作成` | `2026-12-04T04:52:32.599000+00:00` |
| `クラスターモード` | `false` |
| `クラスターモードの構成` | `disabled` |
| `自動フェイルオーバー` | `disabled` |
| `Multi-AZ` | `disabled` |
| `メンバークラスタ` | `tp-master-cache-001` |
| `保存時暗号化` | `true` |
| `転送時暗号化` | `true` |
| `転送時暗号化モード` | `required` |
| `AUTH トークン` | `false` |
| `ユーザーグループ` | — |
| `ネットワーク種別` | `ipv4` |
| `IP 検出` | `ipv4` |
| `自動スナップショット保持（日）` | `0` |
| `スナップショット時間帯（UTC）` | `15:30-16:30` |
| `ログ配信` | — |

| ノードグループ | 状態 | プライマリエンドポイント | リーダーエンドポイント | メンバー（AZ / 役割） |
| --- | --- | --- | --- | --- |
| `0001` | `available` | `{"Address":"master.tp-master-cache.rrcalw.apne1.cache.amazonaws.com","Port":6379}` | `{"Address":"replica.tp-master-cache.rrcalw.apne1.cache.amazonaws.com","Port":6379}` | `tp-master-cache-001:0001 ap-northeast-1a primary` |

#### tp-master-cache-001

| 項目 | 取得値 |
| --- | --- |
| `状態 / 作成` | `available`、`2026-12-04 13:57:05 JST` |
| `エンジン / バージョン / クラス` | `valkey`、`8.0.1`、`cache.t4g.micro` |
| `AZ / ノード数` | `ap-northeast-1a`、`1` |
| `VPC / SG` | `vpc-066e8ecfd11e1488d`、`sg-0ec93a738ba66d22f` |
| `サブネットグループ / サブネット` | `tp-master`、`subnet-0b28faaa6efacf11a`、`subnet-095ae236b976fbaf8` |
| `パラメーターグループ` | `{"CacheParameterGroupName":"default.valkey8","ParameterApplyStatus":"in-sync","CacheNodeIdsToReboot":[]}` |
| `ユーザー指定パラメーター名` | — |
| `メンテナンス時間帯（UTC） / マイナーバージョン自動更新` | `thu:13:00-thu:14:00`、`true` |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

取得元は `elasticache describe-cache-*`、`describe-replication-groups`、`describe-serverless-caches`、`describe-snapshots`、`describe-user-groups` と `list-tags-for-resource`。

## Amazon Cognito（東京）

ユーザープールは 1 件、ID プールは 0 件。

### tp-master

| 項目 | 取得値 |
| --- | --- |
| `ユーザープール ID / ティア` | `ap-northeast-1_L26Q3XmZC`、`LITE` |
| `作成 / 最終更新` | `2026-12-04 13:52:27 JST`、`2026-12-10 00:00:36 JST` |
| `ユーザー名 / 別名 / 自動検証の属性` | —、—、— |
| `ユーザー名設定` | `{"CaseSensitive":false}` |
| `サインインポリシー` | `{"AllowedFirstAuthFactors":["PASSWORD"]}` |
| `ユーザー作成 / 復旧` | `{"AllowAdminCreateUserOnly":true,"UnusedAccountValidityDays":3}`、`{"RecoveryMechanisms":[{"Priority":1,"Name":"admin_only"}]}` |
| `MFA` | `OFF` |
| `パスワードポリシー` | `{"MinimumLength":10,"RequireUppercase":true,"RequireLowercase":true,"RequireNumbers":true,"RequireSymbols":false,"TemporaryPasswordValidityDays":3}` |
| `削除保護` | `INACTIVE` |
| `メール送信方式` | `COGNITO_DEFAULT` |
| `推定ユーザー数` | `2` |
| `Cognito / カスタムドメイン` | —、— |
| `Lambda トリガー` | — |
| `外部 IdP` | `0 件` |
| `リソースサーバー` | `0 件` |
| `ログ配信設定` | `0` |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

| グループ | 優先順位 | IAM ロール |
| --- | --- | --- |
| `staff` | — | — |
| `op-VELTORIA` | — | — |
| `partner` | — | — |

#### tp-master-web

| 項目 | 取得値 |
| --- | --- |
| `クライアント ID` | `ree1v3e9nddvo58f796ssml6a` |
| `クライアントシークレットの設定` | `false` |
| `認証フロー` | `ALLOW_REFRESH_TOKEN_AUTH`、`ALLOW_USER_PASSWORD_AUTH` |
| `OAuth クライアント / フロー / スコープ` | `false`、—、— |
| `コールバック / ログアウト URL` | —、— |
| `利用可能な ID プロバイダー` | — |
| `トークン有効期間` | `{"AccessTokenValidity":60,"IdTokenValidity":60,"RefreshTokenValidity":1,"TokenValidityUnits":{"AccessToken":"minutes","IdToken":"minutes","RefreshToken":"days"}}` |
| `認証セッション（分）` | `3` |
| `トークン失効機能` | `true` |
| `ユーザー存在エラー` | `ENABLED` |
| `リフレッシュトークンのローテーション` | — |

取得元は `cognito-idp list-*`、`describe-user-pool`、`describe-user-pool-client`、`get-user-pool-mfa-config`、`get-log-delivery-configuration`、`cognito-identity list-identity-pools`。

## Amazon SQS（東京）

キューは 2 件。件数は SQS が返す取得時点の概数を掲載。

### tp-master-events

| 項目 | 取得値 |
| --- | --- |
| `種類` | `標準` |
| `作成 / 最終更新` | `2026-12-04 13:52:52 JST`、`2026-12-04 22:08:44 JST` |
| `保存時暗号化` | `{"SqsManagedSseEnabled":"true"}` |
| `可視性タイムアウト / メッセージ保持 / 受信待機 / 配信遅延（秒）` | `30`、`345600`、`10`、`0` |
| `最大メッセージサイズ（B）` | `262144` |
| `概数（可視 / 処理中 / 遅延）` | `0`、`0`、`0` |
| `デッドレターキュー / 最大受信回数` | `tp-master-events-dlq`、`5` |
| `リドライブ元` | — |
| `個別ポリシー / リドライブ許可ポリシーの属性` | `false`、`false` |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

### tp-master-events-dlq

| 項目 | 取得値 |
| --- | --- |
| `種類` | `標準` |
| `作成 / 最終更新` | `2026-12-04 13:52:26 JST`、`2026-12-04 22:08:46 JST` |
| `保存時暗号化` | `{"SqsManagedSseEnabled":"true"}` |
| `可視性タイムアウト / メッセージ保持 / 受信待機 / 配信遅延（秒）` | `30`、`1209600`、`0`、`0` |
| `最大メッセージサイズ（B）` | `262144` |
| `概数（可視 / 処理中 / 遅延）` | `0`、`0`、`0` |
| `デッドレターキュー / 最大受信回数` | —、— |
| `リドライブ元` | `tp-master-events` |
| `個別ポリシー / リドライブ許可ポリシーの属性` | `false`、`false` |
| `タグキー` | `ManagedBy`、`Project`、`Stack` |

取得元は `sqs list-queues`、`get-queue-attributes`、`list-dead-letter-source-queues`、`list-queue-tags`。

この範囲で採用した CLI 応答の実行開始は 2026-12-11T09:38:45+09:00～2026-12-11T09:46:15+09:00。採用した 139 件中 127 件が正常応答。リソースや設定の未作成を表す応答コードも各欄に記載。

## 監視・ログ（東京）

### CloudWatch Logs

`logs describe-log-groups` でロググループを 3 件確認しました。保存量は取得時の値です。

| ロググループ | クラス | 保持日数 | 保存量 | 削除保護 | KMS | ストリーム |
| --- | --- | --- | --- | --- | --- | --- |
| `/tp-master/api` | `STANDARD` | 14 | 27,287,817 B | `false` | — | 7 |
| `/tp-master/web` | `STANDARD` | 14 | 41,722 B | `false` | — | 3 |
| `/tp-master/worker` | `STANDARD` | 14 | 666 B | `false` | — | 4 |

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| /tp-master/api サブスクリプションフィルター | 0 件 | `logs describe-subscription-filters --log-group-name /tp-master/api` |
| /tp-master/api ストリーム一覧（設定・時刻） | 7 件 | `logs describe-log-streams --log-group-name /tp-master/api` |
| /tp-master/api データ保護ポリシー名 | API 応答に設定値なし | `logs get-data-protection-policy --log-group-identifier /tp-master/api` |
| /tp-master/web サブスクリプションフィルター | 0 件 | `logs describe-subscription-filters --log-group-name /tp-master/web` |
| /tp-master/web ストリーム一覧（設定・時刻） | 3 件 | `logs describe-log-streams --log-group-name /tp-master/web` |
| /tp-master/web データ保護ポリシー名 | API 応答に設定値なし | `logs get-data-protection-policy --log-group-identifier /tp-master/web` |
| /tp-master/worker サブスクリプションフィルター | 0 件 | `logs describe-subscription-filters --log-group-name /tp-master/worker` |
| /tp-master/worker ストリーム一覧（設定・時刻） | 4 件 | `logs describe-log-streams --log-group-name /tp-master/worker` |
| /tp-master/worker データ保護ポリシー名 | API 応答に設定値なし | `logs get-data-protection-policy --log-group-identifier /tp-master/worker` |
| アカウントインデックスポリシー | 0 件 | `logs describe-account-policies --policy-type FIELD_INDEX_POLICY` |
| アカウントデータ保護ポリシー | 0 件 | `logs describe-account-policies --policy-type DATA_PROTECTION_POLICY` |
| アカウント変換ポリシー | 0 件 | `logs describe-account-policies --policy-type TRANSFORMER_POLICY` |
| アカウント配信ポリシー | 0 件 | `logs describe-account-policies --policy-type SUBSCRIPTION_FILTER_POLICY` |
| メトリクスフィルター | 0 件 | `logs describe-metric-filters` |
| リソースポリシー | 0 件 | `logs describe-resource-policies` |
| ログ異常検出器 | 0 件 | `logs list-log-anomaly-detectors` |
| 保存済み Insights クエリ | 0 件 | `logs describe-query-definitions` |
| 転送先 | 0 件 | `logs describe-destinations` |
| 配信 | 0 件 | `logs describe-deliveries` |
| 配信ソース | 0 件 | `logs describe-delivery-sources` |
| 配信先 | 0 件 | `logs describe-delivery-destinations` |

### CloudWatch アラーム

`cloudwatch describe-alarms --alarm-types MetricAlarm CompositeAlarm` でメトリクスアラーム 9 件、複合アラーム 0 件を確認しました。

| アラーム | メトリクス・対象 | 統計 | 条件 | 期間 × 評価数（必要データ点） | 状態 | 欠損データ | アクション有効 / 数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `TargetTracking-service/tp-master/api-AlarmHigh-cf7c5d82-7900-4f5c-a505-f971437683ac` | `AWS/ECS / CPUUtilization`<BR>`ClusterName=tp-master`、`ServiceName=api` | `Average` | `> 60.0` | 60 秒 × 3（—） | `OK` | — | `true` / 1 件 |
| `TargetTracking-service/tp-master/api-AlarmLow-d50cdab2-414d-402f-9873-da85ef4636a7` | `AWS/ECS / CPUUtilization`<BR>`ClusterName=tp-master`、`ServiceName=api` | `Average` | `< 54.0` | 60 秒 × 15（—） | `ALARM` | — | `true` / 1 件 |
| `tp-master-alb-5xx` | `AWS/ApplicationELB / HTTPCode_Target_5XX_Count`<BR>`LoadBalancer=app/tp-master/c19532e269223007` | `Sum` | `>= 10.0` | 60 秒 × 2（—） | `OK` | `notBreaching` | `true` / 0 件 |
| `tp-master-api-latency-p95` | `AWS/ApplicationELB / TargetResponseTime`<BR>`LoadBalancer=app/tp-master/c19532e269223007`、`TargetGroup=targetgroup/tp-master-api/03b6400d5d79134c` | `p95` | `> 1.0` | 60 秒 × 3（—） | `OK` | `notBreaching` | `true` / 0 件 |
| `tp-master-api-unhealthy` | `AWS/ApplicationELB / UnHealthyHostCount`<BR>`TargetGroup=targetgroup/tp-master-api/03b6400d5d79134c`、`LoadBalancer=app/tp-master/c19532e269223007` | `Maximum` | `> 0.0` | 60 秒 × 2（—） | `OK` | `notBreaching` | `true` / 0 件 |
| `tp-master-db-cpu` | `AWS/RDS / CPUUtilization`<BR>`DBInstanceIdentifier=tp-master-db` | `Average` | `> 80.0` | 60 秒 × 5（—） | `OK` | `notBreaching` | `true` / 0 件 |
| `tp-master-db-storage` | `AWS/RDS / FreeStorageSpace`<BR>`DBInstanceIdentifier=tp-master-db` | `Minimum` | `< 2 GiB（2.14748e+09 B）` | 300 秒 × 1（—） | `OK` | `notBreaching` | `true` / 0 件 |
| `tp-master-events-age` | `AWS/SQS / ApproximateAgeOfOldestMessage`<BR>`QueueName=tp-master-events` | `Maximum` | `> 120.0` | 60 秒 × 2（—） | `OK` | `notBreaching` | `true` / 0 件 |
| `tp-master-events-dlq` | `AWS/SQS / ApproximateNumberOfMessagesVisible`<BR>`QueueName=tp-master-events-dlq` | `Maximum` | `> 0.0` | 60 秒 × 1（—） | `OK` | `notBreaching` | `true` / 0 件 |

- `TargetTracking-service/tp-master/api-AlarmHigh-cf7c5d82-7900-4f5c-a505-f971437683ac` の登録アクション。ALARM `arn:aws:autoscaling:ap-northeast-1:<アカウントID>:scalingPolicy:a72d4ac3-6794-4c9b-b0bb-522713836f39:resource/ecs/service/tp-master/api:policyName/tp-master-api-cpu:createdBy/1ee1b403-8357-4db3-9a5c-3d43c300e613`。
- `TargetTracking-service/tp-master/api-AlarmLow-d50cdab2-414d-402f-9873-da85ef4636a7` の登録アクション。ALARM `arn:aws:autoscaling:ap-northeast-1:<アカウントID>:scalingPolicy:a72d4ac3-6794-4c9b-b0bb-522713836f39:resource/ecs/service/tp-master/api:policyName/tp-master-api-cpu:createdBy/1ee1b403-8357-4db3-9a5c-3d43c300e613`。

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| Contributor Insights ルール | 0 件 | `cloudwatch describe-insight-rules` |
| OAM シンク | 0 件 | `oam list-sinks` |
| OAM リンク | 0 件 | `oam list-links` |
| RUM モニター | 0 件 | `rum list-app-monitors` |
| Synthetics Canary | 0 件 | `synthetics describe-canaries` |
| X-Ray グループ | 1 件。Name `Default`、Insights `{"InsightsEnabled": false, "NotificationsEnabled": false}` | `xray get-groups` |
| X-Ray サンプリングルール | 1 件。Name `Default`、Priority `10000`、FixedRate `0.05`、Reservoir `1`、ServiceType `*`、Version `1` | `xray get-sampling-rules` |
| ダッシュボード | 0 件 | `cloudwatch list-dashboards` |
| メトリクスストリーム | 0 件 | `cloudwatch list-metric-streams` |

## メッセージング・イベント処理（東京）

### EventBridge と Scheduler

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| API Destinations | 0 件 | `events list-api-destinations` |
| Pipes | 0 件 | `pipes list-pipes` |
| Scheduler グループ | 1 件。Name `default`、State `ACTIVE` | `scheduler list-schedule-groups` |
| Scheduler スケジュール | 0 件 | `scheduler list-schedules` |
| default バス設定 | Name `default`、PolicyPresent `false` | `events describe-event-bus --name default` |
| アーカイブ | 0 件 | `events list-archives` |
| イベントバス | 1 件。Name `default`、Arn `arn:aws:events:ap-northeast-1:<アカウントID>:event-bus/default` | `events list-event-buses` |
| イベントルール | 0 件 | `events list-rules` |
| グローバルエンドポイント | 0 件 | `events list-endpoints` |
| 接続 | 0 件 | `events list-connections` |

### その他の連携サービス

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| AWS AppConfig アプリケーション | 0 件 | `appconfig list-applications` |
| Amazon MQ ブローカー | 0 件 | `mq list-brokers` |
| Amazon MSK クラスター | 0 件 | `kafka list-clusters-v2` |
| Amazon SES ID | 0 件 | `sesv2 list-email-identities` |
| Amazon SES 設定セット | 0 件 | `sesv2 list-configuration-sets` |
| AppFlow フロー | 0 件 | `appflow list-flows` |
| Data Firehose | 0 件 | `firehose list-delivery-streams` |
| Kinesis Data Streams | 0 件 | `kinesis list-streams` |
| SNS サブスクリプション | 0 件 | `sns list-subscriptions` |
| SNS トピック | 1 件。`arn:aws:sns:ap-northeast-1:<アカウントID>:tp-ops-watch` | `sns list-topics` |
| Step Functions アクティビティ | 0 件 | `stepfunctions list-activities` |
| Step Functions ステートマシン | 0 件 | `stepfunctions list-state-machines` |
| tp-ops-watch タグキー | 3 件<BR>`Project`<BR>`ManagedBy`<BR>`Stack` | `sns list-tags-for-resource --resource-arn arn:aws:sns:ap-northeast-1:<アカウントID>:tp-ops-watch` |
| tp-ops-watch トピック別サブスクリプション | 0 件 | `sns list-subscriptions-by-topic --topic-arn arn:aws:sns:ap-northeast-1:<アカウントID>:tp-ops-watch` |
| tp-ops-watch トピック別設定 | DisplayName `TRAVEL-PULSE watch`、Confirmed `0`、Pending `0`、Deleted `0`、PolicyPresent `true`、DeliveryPolicyPresent `false` | `sns get-topic-attributes --topic-arn arn:aws:sns:ap-northeast-1:<アカウントID>:tp-ops-watch` |

## API Gateway・Lambda・Amplify・CloudFormation（東京）

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| API Gateway HTTP / WebSocket API | 0 件 | `apigatewayv2 get-apis` |
| API Gateway REST API | 0 件 | `apigateway get-rest-apis` |
| API Gateway REST API キー（メタデータ） | 0 件 | `apigateway get-api-keys --no-include-values` |
| API Gateway REST VPC リンク | 0 件 | `apigateway get-vpc-links` |
| API Gateway REST カスタムドメイン | 0 件 | `apigateway get-domain-names` |
| API Gateway REST 使用量プラン | 0 件 | `apigateway get-usage-plans` |
| API Gateway v2 VPC リンク | 0 件 | `apigatewayv2 get-vpc-links` |
| API Gateway v2 カスタムドメイン | 0 件 | `apigatewayv2 get-domain-names` |
| AWS Proton 環境 | 0 件 | `proton list-environments` |
| Amplify アプリ | 0 件 | `amplify list-apps` |
| CloudFormation StackSets（ACTIVE） | 0 件 | `cloudformation list-stack-sets --status ACTIVE` |
| CloudFormation エクスポート（名称のみ） | 0 件 | `cloudformation list-exports` |
| CloudFormation スタック（削除済み除外） | 0 件 | `cloudformation list-stacks` |
| CloudFormation レジストリ拡張（プライベート） | 0 件 | `cloudformation list-types --visibility PRIVATE` |
| Lambda イベントソースマッピング | 0 件 | `lambda list-event-source-mappings` |
| Lambda レイヤー | 0 件 | `lambda list-layers` |
| Lambda 関数 | 0 件 | `lambda list-functions` |
| Service Catalog ポートフォリオ | 0 件 | `servicecatalog list-portfolios` |

## WAF・証明書（東京）

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| ACM 証明書 | 0 件 | `acm list-certificates --includes keyTypes=RSA_1024,RSA_2048,RSA_3072,RSA_4096,EC_prime256v1,EC_secp384r1,EC_secp521r1` |
| WAFv2 IP セット | 0 件 | `wafv2 list-ip-sets --scope REGIONAL` |
| WAFv2 Web ACL | 0 件 | `wafv2 list-web-acls --scope REGIONAL` |
| WAFv2 カスタムルールグループ | 0 件 | `wafv2 list-rule-groups --scope REGIONAL` |
| WAFv2 正規表現パターンセット | 0 件 | `wafv2 list-regex-pattern-sets --scope REGIONAL` |

## AWS Backup（東京）

`backup describe-region-settings` が返したサービスオプトインと管理設定です。

| 設定 | 有効なリソースタイプ |
| --- | --- |
| サービスオプトイン | `Aurora`、`BackupExternal-MSSQL_DATABASE`、`BackupExternal-NAS_FILESYSTEM`、`BackupExternal-ORACLEDB_DATABASE`、`BackupExternal-SERVER_FILESYSTEM`、`BackupExternal-VMWARE_VM`、`CloudFormation`、`DSQL`、`DocumentDB`、`DynamoDB`、`EBS`、`EC2`、`EFS`、`EKS`、`FSx`、`Neptune`、`RDS`、`Redshift`、`Redshift Serverless`、`S3`、`SAP HANA on Amazon EC2`、`Storage Gateway`、`Timestream`、`VirtualMachine` |
| AWS Backup 管理対象 | `DynamoDB`、`EFS` |

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| バックアッププラン | 0 件 | `backup list-backup-plans` |
| バックアップボールト | 0 件 | `backup list-backup-vaults` |
| フレームワーク | 0 件 | `backup list-frameworks` |
| レポートプラン | 0 件 | `backup list-report-plans` |
| 保護済みリソース | 0 件 | `backup list-protected-resources` |

## 監査・セキュリティ（東京）

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| AWS Config アグリゲーター | 0 件 | `configservice describe-configuration-aggregators` |
| AWS Config サービスリンクレコーダー | 0 件 | `configservice list-configuration-recorders` |
| AWS Config ルール | 0 件 | `configservice describe-config-rules` |
| AWS Config レコーダー | 0 件 | `configservice describe-configuration-recorders` |
| AWS Config レコーダー状態 | 0 件 | `configservice describe-configuration-recorder-status` |
| AWS Config 組織ルール | 0 件 | `configservice describe-organization-config-rules` |
| AWS Config 適合パック | 0 件 | `configservice describe-conformance-packs` |
| AWS Config 配信チャネル | 0 件 | `configservice describe-delivery-channels` |
| Audit Manager ステータス | INACTIVE | `auditmanager get-account-status` |
| CloudTrail Lake イベントデータストア | 0 件 | `cloudtrail list-event-data-stores` |
| CloudTrail Lake チャネル | 1 件。Name `aws-service-channel/resource-explorer-2/AwsResourceExplorerDefault`、Arn `arn:aws:cloudtrail:ap-northeast-1:<アカウントID>:channel/aws-service-channel/resource-explorer-2` | `cloudtrail list-channels` |
| CloudTrail 証跡 | 0 件 | `cloudtrail list-trails` |
| CloudTrail 証跡（シャドートレイルを含む） | 0 件 | `cloudtrail describe-trails --include-shadow-trails` |
| Detective グラフ | 0 件 | `detective list-graphs` |
| GuardDuty ディテクター | 0 件 | `guardduty list-detectors` |
| IAM Access Analyzer | 0 件 | `accessanalyzer list-analyzers` |
| Inspector v2 ステータス | Accounts `[{"State": {"status": "DISABLED"}, "ResourceState": {"ec2": {"status": "DISABLED"}, "ecr": {"status": "DISABLED"}, "lambda": {"status": "DISABLED"}, "lambdaCode": {"status": "DISABLED"}, "codeRepository": {"status": "DISABLED"}}}]`、Failures `[]` | `inspector2 batch-get-account-status` |
| Macie セッション | 未有効（`AccessDeniedException`） | `macie2 get-macie-session` |
| Security Hub CSPM | 未有効（`InvalidAccessException`） | `securityhub describe-hub` |
| Security Hub CSPM 標準 | 未有効（`InvalidAccessException`） | `securityhub get-enabled-standards` |
| Security Hub v2 | 未有効（`ResourceNotFoundException`） | `securityhub describe-security-hub-v2` |
| Security Lake データレイク | 0 件 | `securitylake list-data-lakes` |

## AWS KMS・Secrets Manager・Systems Manager（東京）

`kms list-keys` は鍵 2 件を返しました。エイリアスは `kms list-aliases`、鍵の属性は `kms describe-key`、ローテーションは `kms get-key-rotation-status` から取得しました。

| 鍵 / エイリアス | 管理者 | 状態 | 仕様・用途 | オリジン | マルチリージョン | ローテーション |
| --- | --- | --- | --- | --- | --- | --- |
| `["alias/aws/rds"]` | `AWS` | `Enabled` | `SYMMETRIC_DEFAULT`/`ENCRYPT_DECRYPT` | `AWS_KMS` | `false` | Enabled `true`、PeriodDays `365`、Next `2027-11-27T11:31:29.554000+09:00` |
| `["alias/aws/secretsmanager"]` | `AWS` | `Enabled` | `SYMMETRIC_DEFAULT`/`ENCRYPT_DECRYPT` | `AWS_KMS` | `false` | Enabled `true`、PeriodDays `365`、Next `2027-11-27T11:31:29.934000+09:00` |

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| SSM Parameter Store（メタデータ） | 0 件 | `ssm describe-parameters` |
| SSM Patch Manager パッチベースライン（自アカウント） | 0 件 | `ssm describe-patch-baselines --filters Key=OWNER,Values=Self` |
| SSM Quick Setup 構成 | 0 件 | `ssm-quicksetup list-configuration-managers` |
| SSM State Manager 関連付け | 0 件 | `ssm list-associations` |
| SSM マネージドノード | 0 件 | `ssm describe-instance-information` |
| SSM マネージドノードのアクティベーション層 | Setting `/ssm/managed-instance/activation-tier`、Value `standard`、Status `Default` | `ssm get-service-setting --setting-id /ssm/managed-instance/activation-tier` |
| SSM メンテナンスウィンドウ | 0 件 | `ssm describe-maintenance-windows` |
| Secrets Manager シークレット（メタデータ） | 1 件。Name `rds!db-fec5f6c1-1f66-48d8-8ff6-ccb4d28f81b7`、Arn `arn:aws:secretsmanager:ap-northeast-1:<アカウントID>:secret:rds!db-fec5f6c1-1f66-48d8-8ff6-ccb4d28f81b7-Sn3aHp`、OwningService `rds`、Rotation `false`、Rules `{"AutomaticallyAfterDays": 7}`、Rotated `2026-12-04T13:54:53.763000+09:00`、Updated `2026-12-04T14:01:57.126000+09:00`、Accessed `2026-12-07T09:00:00+09:00` | `secretsmanager list-secrets --include-planned-deletion` |
| rds!db-fec5f6c1-1f66-48d8-8ff6-ccb4d28f81b7 シークレット詳細（メタデータ） | Name `rds!db-fec5f6c1-1f66-48d8-8ff6-ccb4d28f81b7`、Rotation `false`、Rules `{"AutomaticallyAfterDays": 7}`、Rotated `2026-12-04T13:54:53.763000+09:00`、Updated `2026-12-04T14:01:57.126000+09:00`、Accessed `2026-12-07T09:00:00+09:00`、Created `2026-12-04T13:52:32.927000+09:00`、OwningService `rds`、VersionStages `["AWSCURRENT"]` | `secretsmanager describe-secret --secret-id rds!db-fec5f6c1-1f66-48d8-8ff6-ccb4d28f81b7` |
| 自アカウント所有の SSM ドキュメント | 0 件 | `ssm list-documents --filters Key=Owner,Values=Self` |

## Service Quotas・リソース参照（東京）

| 確認項目 | 取得結果 | 取得元（AWS CLI） |
| --- | --- | --- |
| EC2 EBS 既定 KMS キー | KmsKeyId `alias/aws/ebs` | `ec2 get-ebs-default-kms-key-id` |
| EC2 EBS 既定暗号化 | EbsEncryptionByDefault `false` | `ec2 get-ebs-encryption-by-default` |
| EC2 Serial Console アクセス | SerialConsoleAccessEnabled `false`、ManagedBy `account` | `ec2 get-serial-console-access-status` |
| EC2 インスタンスメタデータ既定値 | AccountLevel `{"ManagedBy": "account"}` | `ec2 get-instance-metadata-defaults` |
| EC2 クォータ申請履歴 | 1 件。Name `EC2-VPC Elastic IPs`、Code `L-0263D0A3`、Requested `15.0`、Status `APPROVED`、Created `2026-11-26T16:26:19.881000+09:00`、Updated `2026-11-26T16:37:16.044000+09:00` | `service-quotas list-requested-service-quota-change-history --service-code ec2` |
| EC2-VPC Elastic IPs の適用上限 | Name `EC2-VPC Elastic IPs`、Value `15.0`、Code `L-0263D0A3`、Adjustable `true`、Global `false` | `service-quotas get-service-quota --service-code ec2 --quota-code L-0263D0A3` |
| Resource Explorer インデックス | 0 件 | `resource-explorer-2 list-indexes` |
| Resource Explorer サービスインデックス | Indexes `[{"Region": "af-south-1", "Arn": "arn:aws:resource-explorer-2:af-south-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-east-1", "Arn": "arn:aws:resource-explorer-2:ap-east-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-east-2", "Arn": "arn:aws:resource-explorer-2:ap-east-2::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-northeast-1", "Arn": "arn:aws:resource-explorer-2:ap-northeast-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-northeast-2", "Arn": "arn:aws:resource-explorer-2:ap-northeast-2::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-northeast-3", "Arn": "arn:aws:resource-explorer-2:ap-northeast-3::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-south-1", "Arn": "arn:aws:resource-explorer-2:ap-south-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-south-2", "Arn": "arn:aws:resource-explorer-2:ap-south-2::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-southeast-1", "Arn": "arn:aws:resource-explorer-2:ap-southeast-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-southeast-2", "Arn": "arn:aws:resource-explorer-2:ap-southeast-2::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-southeast-3", "Arn": "arn:aws:resource-explorer-2:ap-southeast-3::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-southeast-4", "Arn": "arn:aws:resource-explorer-2:ap-southeast-4::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-southeast-5", "Arn": "arn:aws:resource-explorer-2:ap-southeast-5::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-southeast-6", "Arn": "arn:aws:resource-explorer-2:ap-southeast-6::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ap-southeast-7", "Arn": "arn:aws:resource-explorer-2:ap-southeast-7::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ca-central-1", "Arn": "arn:aws:resource-explorer-2:ca-central-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "ca-west-1", "Arn": "arn:aws:resource-explorer-2:ca-west-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "cn-north-1", "Arn": "arn:aws-cn:resource-explorer-2:cn-north-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "cn-northwest-1", "Arn": "arn:aws-cn:resource-explorer-2:cn-northwest-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "eu-central-1", "Arn": "arn:aws:resource-explorer-2:eu-central-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "eu-central-2", "Arn": "arn:aws:resource-explorer-2:eu-central-2::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "eu-north-1", "Arn": "arn:aws:resource-explorer-2:eu-north-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "eu-south-1", "Arn": "arn:aws:resource-explorer-2:eu-south-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "eu-south-2", "Arn": "arn:aws:resource-explorer-2:eu-south-2::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "eu-west-1", "Arn": "arn:aws:resource-explorer-2:eu-west-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "eu-west-2", "Arn": "arn:aws:resource-explorer-2:eu-west-2::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "eu-west-3", "Arn": "arn:aws:resource-explorer-2:eu-west-3::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "eusc-de-east-1", "Arn": "arn:aws-eusc:resource-explorer-2:eusc-de-east-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "il-central-1", "Arn": "arn:aws:resource-explorer-2:il-central-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "me-central-1", "Arn": "arn:aws:resource-explorer-2:me-central-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "me-south-1", "Arn": "arn:aws:resource-explorer-2:me-south-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "me-west-1", "Arn": "arn:aws:resource-explorer-2:me-west-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "mx-central-1", "Arn": "arn:aws:resource-explorer-2:mx-central-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "sa-east-1", "Arn": "arn:aws:resource-explorer-2:sa-east-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "sa-west-1", "Arn": "arn:aws:resource-explorer-2:sa-west-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "us-east-1", "Arn": "arn:aws:resource-explorer-2:us-east-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "us-east-2", "Arn": "arn:aws:resource-explorer-2:us-east-2::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "us-gov-east-1", "Arn": "arn:aws-us-gov:resource-explorer-2:us-gov-east-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "us-gov-west-1", "Arn": "arn:aws-us-gov:resource-explorer-2:us-gov-west-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "us-west-1", "Arn": "arn:aws:resource-explorer-2:us-west-1::index/default-resource-explorer-2-index", "Type": "LOCAL"}, {"Region": "us-west-2", "Arn": "arn:aws:resource-explorer-2:us-west-2::index/default-resource-explorer-2-index", "Type": "LOCAL"}]` | `resource-explorer-2 list-service-indexes` |
| Resource Groups グループ | 0 件 | `resource-groups list-groups` |
| VPC クォータ申請履歴 | 1 件。Name `VPCs per Region`、Code `L-F678F1CE`、Requested `10.0`、Status `APPROVED`、Created `2026-11-26T16:26:18.685000+09:00`、Updated `2026-11-26T16:37:17.472000+09:00` | `service-quotas list-requested-service-quota-change-history --service-code vpc` |
| VPCs per Region の適用上限 | Name `VPCs per Region`、Value `10.0`、Code `L-F678F1CE`、Adjustable `true`、Global `false` | `service-quotas get-service-quota --service-code vpc --quota-code L-F678F1CE` |
| タグ付け API のリソース種別 | 204 件。application-autoscaling 1、cloudwatch 9、cognito-idp 23、ec2 24、ecr 3、ecs 121、elasticache 3、elasticloadbalancing 5、logs 3、rds 6、s3 2、secretsmanager 1、sns 1、sqs 2 | `resourcegroupstaggingapi get-resources` |

### 東京の補足調査における取得状況

API 呼び出し範囲は 2026-12-11 09:40:10+09:00 〜 2026-12-11 09:47:20+09:00。AWS CLI コマンドは再取得を含めて 141 回実行し、正常応答 133 回、エラー応答 8 回でした。エラー応答数には再実行前の一時的な失敗と、未有効を示すサービス応答も含みます。東京 `ap-northeast-1` のみを対象とします。

| 項目 | エラーコード | 取得上の補足 |
| --- | --- | --- |
| Macie セッション | `AccessDeniedException` | aws: [ERROR]: An error occurred (AccessDeniedException) when calling the GetMacieSession operation: Macie is not enabled |
| Security Hub CSPM | `InvalidAccessException` | aws: [ERROR]: An error occurred (InvalidAccessException) when calling the DescribeHub operation: Account <アカウントID> is not subscribed to AWS Security Hub CSPM |
| Security Hub CSPM 標準 | `InvalidAccessException` | aws: [ERROR]: An error occurred (InvalidAccessException) when calling the GetEnabledStandards operation: Account <アカウントID> is not subscribed to AWS Security Hub CSPM |
| Security Hub v2 | `ResourceNotFoundException` | aws: [ERROR]: An error occurred (ResourceNotFoundException) when calling the DescribeSecurityHubV2 operation: You are not subscribed to HubV2 |

2026-12-09 版と共通する取得経路で確認した件数差です。

| 項目 | 12月9日 | 今回 |
| --- | --- | --- |
| SNS トピック | 0 | 1 |

## データストアとデータ移動（東京）

| 項目 | 取得結果 | AWS CLI 操作 |
| --- | --- | --- |
| DynamoDB テーブル | 0 件 | `dynamodb list-tables` |
| DynamoDB バックアップ（全種類） | 0 件 | `dynamodb list-backups --backup-type ALL` |
| DynamoDB Global Tables（2017.11.29） | 0 件 | `dynamodb list-global-tables` |
| OpenSearch Service ドメイン | 0 件 | `opensearch list-domain-names` |
| OpenSearch Serverless コレクション | 0 件 | `opensearchserverless list-collections` |
| OpenSearch Ingestion パイプライン | 0 件 | `osis list-pipelines` |
| Redshift プロビジョンドクラスター | 0 件 | `redshift describe-clusters` |
| Redshift Serverless 名前空間 | 0 件 | `redshift-serverless list-namespaces` |
| Redshift Serverless ワークグループ | 0 件 | `redshift-serverless list-workgroups` |
| DocumentDB クラスター | 0 件 | `docdb describe-db-clusters` |
| DocumentDB Elastic クラスター | 0 件 | `docdb-elastic list-clusters` |
| Neptune クラスター | 0 件 | `neptune describe-db-clusters` |
| Neptune Analytics グラフ | 0 件 | `neptune-graph list-graphs` |
| MemoryDB クラスター | 0 件 | `memorydb describe-clusters` |
| MemoryDB スナップショット | 0 件 | `memorydb describe-snapshots` |
| Aurora DSQL クラスター | 0 件 | `dsql list-clusters` |
| Amazon Keyspaces キースペース | システム 4 件（`system`、`system_multiregion_info`、`system_schema`、`system_schema_mcs`）、ユーザー作成 0 件 | `keyspaces list-keyspaces` |
| Timestream for LiveAnalytics データベース | 件数未確認（`AccessDeniedException`、アクセス拒否） | `timestream-write list-databases` |
| Timestream for InfluxDB DB インスタンス | 0 件 | `timestream-influxdb list-db-instances` |
| Timestream for InfluxDB DB クラスター | 0 件 | `timestream-influxdb list-db-clusters` |
| AWS DMS レプリケーションインスタンス | 0 件 | `dms describe-replication-instances` |
| AWS DMS レプリケーションタスク | 0 件 | `dms describe-replication-tasks --without-settings` |
| AWS DMS Serverless レプリケーション | 0 件 | `dms describe-replications` |
| Amazon EFS ファイルシステム | 0 件 | `efs describe-file-systems` |
| Amazon FSx ファイルシステム | 0 件 | `fsx describe-file-systems` |
| Storage Gateway ゲートウェイ | 0 件 | `storagegateway list-gateways` |
| DataSync タスク | 0 件 | `datasync list-tasks` |
| DataSync エージェント | 0 件 | `datasync list-agents` |
| DataSync ロケーション | 0 件 | `datasync list-locations` |
| Transfer Family サーバー | 0 件 | `transfer list-servers` |
| Transfer Family コネクター | 0 件 | `transfer list-connectors` |
| Amazon DynamoDB Accelerator クラスター | 0 件 | `dax describe-clusters` |
| AWS DMS エンドポイント | 0 件 | `dms describe-endpoints` |
| AWS DMS レプリケーションサブネットグループ | 0 件 | `dms describe-replication-subnet-groups` |
| AWS DMS Serverless レプリケーション構成 | 0 件 | `dms describe-replication-configs` |

取得時間（JST） `2026-12-11 09:39:20`〜`2026-12-11 09:44:55`。照会 35 件、成功 34 件、API または CLI のエラー 1 件。

- Timestream for LiveAnalytics データベース · `aws: [ERROR]: An error occurred (AccessDeniedException) when calling the DescribeEndpoints operation: Only existing Timestream for LiveAnalytics customers can access the service. Reach out to AWS support, for more information.`

## 開発・分析・AI サービス（東京）

| 項目 | 取得結果 | AWS CLI 操作 |
| --- | --- | --- |
| CodeBuild プロジェクト | 0 件 | `codebuild list-projects` |
| CodeBuild フリート | 0 件 | `codebuild list-fleets` |
| CodeBuild レポートグループ | 0 件 | `codebuild list-report-groups` |
| CodePipeline パイプライン | 0 件 | `codepipeline list-pipelines` |
| CodeDeploy アプリケーション | 0 件 | `deploy list-applications` |
| CodeArtifact ドメイン | 0 件 | `codeartifact list-domains` |
| CodeArtifact リポジトリ | 0 件 | `codeartifact list-repositories` |
| CodeCommit リポジトリ | 0 件 | `codecommit list-repositories` |
| CodeConnections 接続 | 0 件 | `codeconnections list-connections` |
| Athena ワークグループ | 1 件。`Name` = `primary`、`State` = `ENABLED`、`Version` = `SelectedEngineVersion` = `AUTO`、`EffectiveEngineVersion` = `Athena engine version 3` | `athena list-work-groups` |
| Athena データカタログ | 1 件。`Name` = `AwsDataCatalog`、`Type` = `GLUE`、`Status` = `CREATE_COMPLETE` | `athena list-data-catalogs` |
| AWS Glue ジョブ | 0 件 | `glue list-jobs` |
| AWS Glue クローラー | 0 件 | `glue list-crawlers` |
| AWS Glue データベース | 0 件 | `glue get-databases` |
| AWS Glue ワークフロー | 0 件 | `glue list-workflows` |
| Amazon EMR クラスター（稼働・起動・終了処理中） | 0 件 | `emr list-clusters --active` |
| Amazon EMR Serverless アプリケーション | 0 件 | `emr-serverless list-applications` |
| Amazon EMR on EKS 仮想クラスター（終了済みを除く） | 0 件 | `emr-containers list-virtual-clusters --states RUNNING TERMINATING ARRESTED` |
| AWS Lake Formation データレイク設定 | `Administrators` = `0`、`ReadOnlyAdministrators` = `0`、`DefaultDatabasePermissions` = `1`、`DefaultTablePermissions` = `1` | `lakeformation get-data-lake-settings` |
| Amazon QuickSight アカウント登録 | API がサブスクリプション未登録を返却（`ResourceNotFoundException`） | `quicksight describe-account-subscription --aws-account-id <アカウントID>` |
| Amazon Bedrock カスタムモデル | 0 件 | `bedrock list-custom-models` |
| Amazon Bedrock アプリケーション推論プロファイル | 0 件 | `bedrock list-inference-profiles --type-equals APPLICATION` |
| Amazon Bedrock プロビジョンドスループット | 0 件 | `bedrock list-provisioned-model-throughputs` |
| Amazon Bedrock カスタムモデルデプロイ | 件数未確認（`ValidationException`） | `bedrock list-custom-model-deployments` |
| Amazon Bedrock ガードレール | 0 件 | `bedrock list-guardrails` |
| Amazon Bedrock Agents エージェント | 0 件 | `bedrock-agent list-agents` |
| Amazon Bedrock ナレッジベース | 0 件 | `bedrock-agent list-knowledge-bases` |
| Amazon Bedrock フロー | 0 件 | `bedrock-agent list-flows` |
| Amazon Bedrock モデル呼び出しログ設定 | API 応答に構成項目なし | `bedrock get-model-invocation-logging-configuration` |
| SageMaker AI ドメイン | 0 件 | `sagemaker list-domains` |
| SageMaker AI 推論エンドポイント | 0 件 | `sagemaker list-endpoints` |
| SageMaker AI ノートブックインスタンス | 0 件 | `sagemaker list-notebook-instances` |
| Amazon Q Business アプリケーション | 件数未確認（`EndpointConnectionError`、エンドポイントに接続できず） | `qbusiness list-applications` |
| Amazon Managed Service for Prometheus ワークスペース | 0 件 | `amp list-workspaces` |
| Amazon Managed Grafana ワークスペース | 0 件 | `grafana list-workspaces` |
| Athena primary ワークグループ詳細 | `Name` = `primary`、`State` = `ENABLED`、`Metrics` = `true`、`Enforced` = `false`、`RequesterPays` = `false`、`Engine` = `SelectedEngineVersion` = `AUTO`、`EffectiveEngineVersion` = `Athena engine version 3`、`OutputLocation` = 未指定、`Encryption` = 未指定、`BytesLimit` = 未指定、`ManagedResults` = 未指定、`CapacityReservation` = 未指定 | `athena get-work-group --work-group primary` |
| Amazon CloudSearch ドメイン | 件数未確認（`NotAuthorized`） | `cloudsearch describe-domains` |
| Amazon Kendra インデックス | 0 件 | `kendra list-indices` |
| Amazon Lex V2 ボット | 0 件 | `lexv2-models list-bots` |
| AWS Cloud9 環境 | 件数未確認（`AccessDeniedException`、アクセス拒否） | `cloud9 list-environments` |

取得時間（JST） `2026-12-11 09:41:12`〜`2026-12-11 09:44:56`。照会 40 件、成功 35 件、API または CLI のエラー 5 件。

- Amazon QuickSight アカウント登録 · `aws: [ERROR]: An error occurred (ResourceNotFoundException) when calling the DescribeAccountSubscription operation: The account does not exist.`
- Amazon Bedrock カスタムモデルデプロイ · `aws: [ERROR]: An error occurred (ValidationException) when calling the ListCustomModelDeployments operation: Unknown Operation`
- Amazon Q Business アプリケーション · `aws: [ERROR]: Could not connect to the endpoint URL: "https://qbusiness.ap-northeast-1.api.aws/applications"`
- Amazon CloudSearch ドメイン · `aws: [ERROR]: An error occurred (NotAuthorized) when calling the DescribeDomains operation: New domain creation not supported on this account. Please reach out to AWS Support for assistance.`
- AWS Cloud9 環境 · `aws: [ERROR]: An error occurred (AccessDeniedException) when calling the ListEnvironments operation: This account does not have access to the Cloud9 service`

## その他のアプリケーション基盤（東京）

| 項目 | 取得結果 | AWS CLI 操作 |
| --- | --- | --- |
| AWS Batch コンピューティング環境 | 0 件 | `batch describe-compute-environments` |
| AWS Batch ジョブキュー | 0 件 | `batch describe-job-queues` |
| Amazon App Runner サービス | 0 件 | `apprunner list-services` |
| AWS Elastic Beanstalk アプリケーション | 0 件 | `elasticbeanstalk describe-applications` |
| Amazon Lightsail インスタンス | 0 件 | `lightsail get-instances` |
| Amazon Lightsail コンテナサービス | 0 件 | `lightsail get-container-services` |
| Amazon Lightsail ロードバランサー | 0 件 | `lightsail get-load-balancers` |
| Amazon Lightsail バケット | 0 件 | `lightsail get-buckets` |
| Amazon Lightsail リレーショナル DB | 0 件 | `lightsail get-relational-databases` |
| Serverless Application Repository 自アカウントアプリケーション | 0 件 | `serverlessrepo list-applications` |
| AWS Batch アクティブなジョブ定義 | 0 件 | `batch describe-job-definitions --status ACTIVE` |
| AWS App Mesh メッシュ | 0 件 | `appmesh list-meshes` |
| Amazon WorkSpaces プール | 件数未確認（`AccessDeniedException`、アクセス拒否） | `workspaces describe-workspaces-pools` |
| Amazon AppStream 2.0 フリート | 0 件 | `appstream describe-fleets` |
| Amazon AppStream 2.0 スタック | 0 件 | `appstream describe-stacks` |
| Amazon EKS クラスター | 0 件 | `eks list-clusters` |

取得時間（JST） `2026-12-11 09:42:02`〜`2026-12-11 09:44:18`。照会 16 件、成功 15 件、API または CLI のエラー 1 件。

- Amazon WorkSpaces プール · `aws: [ERROR]: An error occurred (AccessDeniedException) when calling the DescribeWorkspacesPools operation: Amazon WorkSpaces Pools is no longer available to new customers as of 7/30/2026. Refer to https://docs.aws.amazon.com/workspaces/latest/adminguide/wsp-pools-end-of-support.html`

## IAM・組織・IAM Identity Center

AWS Account API のアカウント名は `mc-techcon-2026`、作成日時は `2026-11-26T07:18:00+00:00`。

| 対象 | 取得結果 |
| --- | --- |
| IAM ユーザー | 0 |
| IAM グループ | 0 |
| IAM カスタマー管理ポリシー | 0 |
| IAM インスタンスプロファイル | 0 |
| IAM サーバー証明書 | 0 |
| IAM パスワードポリシー | カスタムポリシーなし（`NoSuchEntity`） |
| IAM OIDC プロバイダー | 1 件。`arn:aws:iam::<アカウントID>:oidc-provider/token.actions.githubusercontent.com` |
| IAM SAML プロバイダー | 1 件。`[{"Arn": "arn:aws:iam::<アカウントID>:saml-provider/AWSSSO_c8cd14ab6de32a4b_DO_NOT_DELETE", "Created": "2026-11-26T07:25:26+00:00", "ValidUntil": "2126-11-26T07:25:26+00:00"}]` |
| IAM OIDC GitHub Actions | `{"Url": "token.actions.githubusercontent.com", "ClientIDList": ["sts.amazonaws.com"], "CreateDate": "2026-11-26T09:33:31.288000+00:00", "Thumbprints": 1, "TagKeys": ["Project", "ManagedBy", "Stack"]}` |
| アカウント認証・STS 集計 | `MFADevices=0`、`MFADevicesInUse=0`、`AccountMFAEnabled=0`、`AccountAccessKeysPresent=0`、`AccountPasswordPresent=0`、`AccountSigningCertificatesPresent=0`、`GlobalEndpointTokenVersion=1` |

IAM ロール 16 件。サービスリンクロール 10 件、Permissions Boundary 設定あり 0 件。

| ロール | 信頼先 | 最大セッション（秒） | アタッチ済み管理ポリシー | インラインポリシー |
| --- | --- | --- | --- | --- |
| `AWSReservedSSO_AdministratorAccess_524c440fde09d27e` | `Federated arn:aws:iam::<アカウントID>:saml-provider/AWSSSO_c8cd14ab6de32a4b_DO_NOT_DELETE` | 43200 | `AdministratorAccess` | — |
| `OrganizationAccountAccessRole` | `AWS arn:aws:iam::<アカウントID>:root` | 3600 | `AdministratorAccess` | — |
| `github-terraform-apply` | `Federated arn:aws:iam::<アカウントID>:oidc-provider/token.actions.githubusercontent.com` | 3600 | `AdministratorAccess` | `guardrails` |
| `github-terraform-plan` | `Federated arn:aws:iam::<アカウントID>:oidc-provider/token.actions.githubusercontent.com` | 3600 | `ReadOnlyAccess` | `terraform-state-lock` |
| `tp-master-ecs-execution` | `Service ecs-tasks.amazonaws.com` | 3600 | `AmazonECSTaskExecutionRolePolicy` | `read-app-secrets` |
| `tp-master-ecs-task` | `Service ecs-tasks.amazonaws.com` | 3600 | — | `events-queue` |
| `AWSServiceRoleForApplicationAutoScaling_ECSService` | `Service ecs.application-autoscaling.amazonaws.com` | 3600 | サービスリンクロール | — |
| `AWSServiceRoleForECS` | `Service ecs.amazonaws.com` | 3600 | サービスリンクロール | — |
| `AWSServiceRoleForElastiCache` | `Service elasticache.amazonaws.com` | 3600 | サービスリンクロール | — |
| `AWSServiceRoleForElasticLoadBalancing` | `Service elasticloadbalancing.amazonaws.com` | 3600 | サービスリンクロール | — |
| `AWSServiceRoleForOrganizations` | `Service organizations.amazonaws.com` | 3600 | サービスリンクロール | — |
| `AWSServiceRoleForRDS` | `Service rds.amazonaws.com` | 3600 | サービスリンクロール | — |
| `AWSServiceRoleForSSO` | `Service sso.amazonaws.com` | 3600 | サービスリンクロール | — |
| `AWSServiceRoleForServiceQuotas` | `Service servicequotas.amazonaws.com` | 3600 | サービスリンクロール | — |
| `AWSServiceRoleForSupport` | `Service support.amazonaws.com` | 3600 | サービスリンクロール | — |
| `AWSServiceRoleForTrustedAdvisor` | `Service trustedadvisor.amazonaws.com` | 3600 | サービスリンクロール | — |


| ロール | 信頼ポリシーの条件 |
| --- | --- |
| `AWSReservedSSO_AdministratorAccess_524c440fde09d27e` | `{"StringEquals": {"SAML:aud": "https://signin.aws.amazon.com/saml"}}` |
| `github-terraform-apply` | `{"StringEquals": {"token.actions.githubusercontent.com:sub": "repo:fujiken-mc@247503713/travel-pulse@1472550866:ref:refs/heads/main", "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"}}` |
| `github-terraform-plan` | `{"StringEquals": {"token.actions.githubusercontent.com:sub": ["repo:fujiken-mc@247503713/travel-pulse@1472550866:pull_request", "repo:fujiken-mc@247503713/travel-pulse@1472550866:ref:refs/heads/main"], "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"}}` |


| ロール / インラインポリシー | 効果 | アクション | 対象リソース | 条件 |
| --- | --- | --- | --- | --- |
| `github-terraform-apply / guardrails` | `Deny` | `iam:CreateUser`、`iam:CreateAccessKey`、`iam:CreateLoginProfile` | `*` | — |
| `github-terraform-apply / guardrails` | `Deny` | `iam:UpdateAssumeRolePolicy`、`iam:DeleteRole`、`iam:UpdateRole`、`iam:PutRolePolicy`、`iam:DeleteRolePolicy`、`iam:AttachRolePolicy`、`iam:DetachRolePolicy`、`iam:PutRolePermissionsBoundary`、`iam:DeleteRolePermissionsBoundary`、`iam:DeleteOpenIDConnectProvider`、`iam:UpdateOpenIDConnectProviderThumbprint`、`iam:AddClientIDToOpenIDConnectProvider`、`iam:RemoveClientIDFromOpenIDConnectProvider` | `arn:aws:iam::<アカウントID>:role/github-terraform-plan`、`arn:aws:iam::<アカウントID>:role/github-terraform-apply`、`arn:aws:iam::<アカウントID>:oidc-provider/token.actions.githubusercontent.com` | — |
| `github-terraform-apply / guardrails` | `Deny` | `s3:DeleteBucket`、`s3:PutBucketPolicy`、`s3:DeleteBucketPolicy`、`s3:PutBucketVersioning`、`s3:PutLifecycleConfiguration`、`s3:DeleteObjectVersion` | `arn:aws:s3:::travel-pulse-tfstate-<アカウントID>`、`arn:aws:s3:::travel-pulse-tfstate-<アカウントID>/*` | — |
| `github-terraform-plan / terraform-state-lock` | `Allow` | `s3:ListBucket` | `arn:aws:s3:::travel-pulse-tfstate-<アカウントID>` | — |
| `github-terraform-plan / terraform-state-lock` | `Allow` | `s3:GetObject` | `arn:aws:s3:::travel-pulse-tfstate-<アカウントID>/*` | — |
| `github-terraform-plan / terraform-state-lock` | `Allow` | `s3:PutObject`、`s3:DeleteObject` | `arn:aws:s3:::travel-pulse-tfstate-<アカウントID>/*.tflock` | — |
| `tp-master-ecs-execution / read-app-secrets` | `Allow` | `secretsmanager:GetSecretValue` | `arn:aws:secretsmanager:ap-northeast-1:<アカウントID>:secret:rds!db-fec5f6c1-1f66-48d8-8ff6-ccb4d28f81b7-Sn3aHp` | — |
| `tp-master-ecs-task / events-queue` | `Allow` | `sqs:SendMessage`、`sqs:ReceiveMessage`、`sqs:DeleteMessage`、`sqs:ChangeMessageVisibility`、`sqs:GetQueueAttributes` | `arn:aws:sqs:ap-northeast-1:<アカウントID>:tp-master-events` | — |

AWS CLI は `iam get-account-summary`、`iam list-roles`、`iam list-attached-role-policies`、`iam list-role-policies`、`iam get-role-policy` などを使用。

### AWS Organizations と IAM Identity Center（東京）

| 対象 | 取得結果 |
| --- | --- |
| AWS Organizations | `{"FeatureSet": "ALL", "PolicyTypes": [{"Type": "SERVICE_CONTROL_POLICY", "Status": "ENABLED"}]}` |
| AWS Organizations アカウント | `{"Name": "mc-techcon-2026", "Joined": "2026-11-26T16:18:01.205000+09:00", "Method": "CREATED", "State": "ACTIVE"}` |
| AWS Organizations SCP 一覧 | 4 件 |


| Organizations の対象 | 取得結果 | AWS CLI |
| --- | --- | --- |
| SCP 本文 FullAWSAccess | 1 ステートメント | `organizations describe-policy --policy-id p-FullAWSAccess` |
| SCP 本文 TechContest-Guardrails | 4 ステートメント | `organizations describe-policy --policy-id p-32t6q3ib` |
| SCP 本文 DenyLeaveAndCloseAccount | 1 ステートメント | `organizations describe-policy --policy-id p-xxpvmn7f` |
| 上位階層 <アカウントID> | 1 件。`[{"Id": "ou-gbgd-stszv4wp", "Type": "ORGANIZATIONAL_UNIT"}]` | `organizations list-parents --child-id <アカウントID>` |
| ルートのポリシー種別 | 1 件。`[{"Id": "r-gbgd", "PolicyTypes": [{"Type": "SERVICE_CONTROL_POLICY", "Status": "ENABLED"}]}]` | `organizations list-roots` |
| SCP 直接アタッチ <アカウントID> | `FullAWSAccess` | `organizations list-policies-for-target --target-id <アカウントID> --filter SERVICE_CONTROL_POLICY` |
| S3 の有効ポリシー | このアカウントに有効ポリシーなし（`EffectivePolicyNotFoundException`） | `organizations describe-effective-policy --policy-type S3_POLICY --target-id <アカウントID>` |
| 上位階層 ou-gbgd-stszv4wp | 1 件。`[{"Id": "r-gbgd", "Type": "ROOT"}]` | `organizations list-parents --child-id ou-gbgd-stszv4wp` |
| SCP 直接アタッチ ou-gbgd-stszv4wp | `TechContest-Guardrails`、`FullAWSAccess` | `organizations list-policies-for-target --target-id ou-gbgd-stszv4wp --filter SERVICE_CONTROL_POLICY` |
| SCP 直接アタッチ r-gbgd | `FullAWSAccess`、`DenyLeaveAndCloseAccount` | `organizations list-policies-for-target --target-id r-gbgd --filter SERVICE_CONTROL_POLICY` |


| 対象階層にアタッチされた SCP | Sid | 効果 | アクション・リソース・条件 |
| --- | --- | --- | --- |
| `FullAWSAccess` | `—` | `Allow` | `{"Action": "*", "Resource": "*"}` |
| `TechContest-Guardrails` | `DenyOutsideTokyoAndUsEast1` | `Deny` | `{"NotAction": ["iam:*", "organizations:*", "sts:*", "account:*", "budgets:*", "ce:*", "cur:*", "billing:*", "support:*", "health:*", "route53:*", "route53domains:*", "cloudfront:*", "waf:*", "shield:*", "globalaccelerator:*", "sso:*", "sso-oidc:*", "identitystore:*", "trustedadvisor:*", "pricing:*", "s3:GetBucketLocation", "s3:ListAllMyBuckets", "servicequotas:*", "notifications:*"], "Resource": "*", "Condition": {"StringNotEquals": {"aws:RequestedRegion": ["ap-northeast-1", "us-east-1"]}}}` |
| `TechContest-Guardrails` | `DenyLeaveOrganization` | `Deny` | `{"Action": "organizations:LeaveOrganization", "Resource": "*"}` |
| `TechContest-Guardrails` | `ProtectOrgAccessRole` | `Deny` | `{"Action": ["iam:AttachRolePolicy", "iam:DeleteRole", "iam:DeleteRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePolicy", "iam:UpdateAssumeRolePolicy", "iam:UpdateRole", "iam:PutRolePermissionsBoundary"], "Resource": "arn:aws:iam::*:role/OrganizationAccountAccessRole"}` |
| `TechContest-Guardrails` | `DenyLargeEC2` | `Deny` | `{"Action": "ec2:RunInstances", "Resource": "arn:aws:ec2:*:*:instance/*", "Condition": {"ForAnyValue:StringLike": {"ec2:InstanceType": ["p*", "g*", "x*", "u-*", "*.metal*", "*.8xlarge", "*.12xlarge", "*.16xlarge", "*.24xlarge", "*.32xlarge", "*.48xlarge"]}}}` |
| `DenyLeaveAndCloseAccount` | `—` | `Deny` | `{"Action": ["organizations:LeaveOrganization", "account:CloseAccount"], "Resource": "*"}` |

親 OU に付く `TechContest-Guardrails` の `DenyOutsideTokyoAndUsEast1` は、東京・バージニア北部以外への操作を明示的に拒否する。ステートメントに列挙されたグローバルサービスなどは対象外。


| インスタンス | 所有範囲 | 状態 | 作成日時（AWS API） | 詳細 | リージョン | 許可セット |
| --- | --- | --- | --- | --- | --- | --- |
| `ssoins-7758fa73e645351a` | 別アカウント所有 | `ACTIVE` | `2026-11-26T16:21:05.985000+09:00` | `{"Created": "2026-11-26T16:21:05.985000+09:00", "Status": "ACTIVE", "PrimaryRegion": "ap-northeast-1", "Encryption": {"KeyType": "AWS_OWNED_KMS_KEY", "EncryptionStatus": "ENABLED"}, "NetworkAccess": null}` | 1 件。`[{"Name": "ap-northeast-1", "Status": "ACTIVE", "Primary": true}]` | 2 件。`arn:aws:sso:::permissionSet/ssoins-7758fa73e645351a/ps-77583f7fe3d15240`、`arn:aws:sso:::permissionSet/ssoins-7758fa73e645351a/ps-77583df5abcf6fb9` |
| `ssoins-7758f281acd855db` | このアカウント所有 | `ACTIVE` | `2026-12-09T18:22:51.532000+09:00` | `{"Created": "2026-12-09T18:22:51.532000+09:00", "Status": "ACTIVE", "PrimaryRegion": "ap-northeast-1", "Encryption": null, "NetworkAccess": null}` | 1 件。`[{"Name": "ap-northeast-1", "Status": "ACTIVE", "Primary": true}]` | `ValidationException` |

組織インスタンスのこのアカウント向け許可セットは 1 件。`arn:aws:sso:::permissionSet/ssoins-7758fa73e645351a/ps-77583f7fe3d15240`。

| 許可セット ID | 名前 | AWS アカウントセッション期間 | AWS 管理ポリシー | カスタマー管理ポリシー | インラインポリシー | 許可境界 | アカウント割当 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `ps-77583f7fe3d15240` | `AdministratorAccess` | `PT1H` | 1 件。`AdministratorAccess` | 0 | なし（空文字列） | なし（`ResourceNotFoundException`） | `GROUP` 2 件 |

アカウント向け許可セットは `sso-admin list-permission-sets-provisioned-to-account`、期間は `sso-admin describe-permission-set`、割当は `sso-admin list-account-assignments` で取得。

許可セットの `SessionDuration` は AWS アカウントへのアクセス期間。ユーザー対話型ポータルセッション期間と MFA 設定値は未取得。 [許可セットのセッション期間](https://docs.aws.amazon.com/singlesignon/latest/userguide/howtosessionduration.html) · [ユーザー対話型セッション](https://docs.aws.amazon.com/singlesignon/latest/userguide/user-interactive-sessions.html)

## CDN、DNS、グローバルサービス、アカウント設定

| 対象 | 取得結果 | AWS CLI |
| --- | --- | --- |
| Resource Explorer サービス管理インデックス | 41 件 | `resource-explorer-2 list-service-indexes` |
| Resource Explorer ビュー | 0 | `resource-explorer-2 list-views` |
| Route 53 ホストゾーン | 0 | `route53 list-hosted-zones` |
| Route 53 ヘルスチェック | 0 | `route53 list-health-checks` |
| Route 53 登録ドメイン | 0 | `route53domains list-domains` |
| CloudFront ディストリビューション | 0 | `cloudfront list-distributions` |
| CloudFront Functions | 0 | `cloudfront list-functions` |
| CloudFront OAC | 0 | `cloudfront list-origin-access-controls` |
| CloudFront OAI | 0 | `cloudfront list-cloud-front-origin-access-identities` |
| CloudFront カスタムキャッシュポリシー | 0 | `cloudfront list-cache-policies --type custom` |
| CloudFront カスタムオリジンリクエストポリシー | 0 | `cloudfront list-origin-request-policies --type custom` |
| CloudFront カスタムレスポンスヘッダーポリシー | 0 | `cloudfront list-response-headers-policies --type custom` |
| CloudFront VPC オリジン | 0 | `cloudfront list-vpc-origins` |
| Global Accelerator | 0 | `globalaccelerator list-accelerators --region us-west-2` |
| Global Accelerator カスタムルーティング | 0 | `globalaccelerator list-custom-routing-accelerators --region us-west-2` |
| Shield Advanced | `{"SubscriptionState": "INACTIVE"}` | `shield get-subscription-state` |
| Shield 保護 | 取得不可（`ResourceNotFoundException`） | `shield list-protections` |
| S3 アカウントパブリックアクセスブロック | アカウントレベルの設定なし（`NoSuchPublicAccessBlockConfiguration`） | `s3control get-public-access-block --account-id <アカウントID>` |
| AWS Budgets | 0 | `budgets describe-budgets --account-id <アカウントID>` |
| AWS Cost Anomaly Detection モニター | 0 | `ce get-anomaly-monitors` |
| AWS Cost Anomaly Detection サブスクリプション | 0 | `ce get-anomaly-subscriptions` |
| AWS Health イベント管理の組織ビュー | `SubscriptionRequiredException` | `health describe-health-service-status-for-organization` |

Resource Explorer のサービス管理インデックスの種別別件数は `LOCAL` 41 件。

Global Accelerator の API はオレゴンで照会。アカウントレベルの S3 パブリックアクセスブロックと各バケットの設定は別個に取得した。 [Global Accelerator の CLI リージョン](https://docs.aws.amazon.com/cli/latest/reference/globalaccelerator/)

## リージョン別リソース確認

`ec2 describe-regions --all-regions` の有効 17 リージョンに主要 13 項目を照会。 221 件が完了（成功 26 件、SCP 拒否 195 件、その他の取得失敗 0 件）。確認時刻は 2026-12-11T09:39:28+09:00 から 2026-12-11T09:47:20+09:00（JST）。表の数値は各サービス API が返した件数。

### コンピューティングとネットワーク

| リージョン | EC2 | 非デフォルト VPC | EBS | ECS | ECR | EKS | Lambda | ALB / NLB / GWLB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ap-northeast-1` | 0 | 1 | 0 | 1 | 3 | 0 | 0 | 1 |
| `ap-northeast-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ap-northeast-3` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ap-south-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ap-southeast-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ap-southeast-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ca-central-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-central-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-north-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-west-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-west-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-west-3` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `sa-east-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `us-east-1` | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `us-east-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `us-west-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `us-west-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |

### データベース、スタック、タグ

| リージョン | RDS インスタンス | RDS クラスター | DynamoDB | CloudFormation | タグ API |
| --- | --- | --- | --- | --- | --- |
| `ap-northeast-1` | 1 | 0 | 0 | 0 | 204 |
| `ap-northeast-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ap-northeast-3` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ap-south-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ap-southeast-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ap-southeast-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `ca-central-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-central-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-north-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-west-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-west-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `eu-west-3` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `sa-east-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `us-east-1` | 0 | 0 | 0 | 0 | 1 |
| `us-east-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `us-west-1` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |
| `us-west-2` | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 | SCP で拒否 |


| 対象 | AWS CLI |
| --- | --- |
| EC2 | `ec2 describe-instances` |
| 非デフォルト VPC | `ec2 describe-vpcs --filters Name=is-default,Values=false` |
| EBS | `ec2 describe-volumes` |
| ECS | `ecs list-clusters` |
| ECR | `ecr describe-repositories` |
| EKS | `eks list-clusters` |
| Lambda | `lambda list-functions` |
| ALB / NLB / GWLB | `elbv2 describe-load-balancers` |
| RDS インスタンス | `rds describe-db-instances` |
| RDS クラスター | `rds describe-db-clusters` |
| DynamoDB | `dynamodb list-tables` |
| CloudFormation | `cloudformation list-stacks` |
| タグ API | `resourcegroupstaggingapi get-resources` |

CloudFormation の件数は `DELETE_COMPLETE` を除外。タグ API は対応リソースのうち現在または過去にタグが付いたものを返す。

#### タグ API `ap-northeast-1`

| ARN のサービス | リソース件数 | タグキーがある件数 |
| --- | --- | --- |
| `application-autoscaling` | 1 | 1 |
| `cloudwatch` | 9 | 7 |
| `cognito-idp` | 23 | 23 |
| `ec2` | 24 | 24 |
| `ecr` | 3 | 3 |
| `ecs` | 121 | 121 |
| `elasticache` | 3 | 3 |
| `elasticloadbalancing` | 5 | 5 |
| `logs` | 3 | 3 |
| `rds` | 6 | 6 |
| `s3` | 2 | 2 |
| `secretsmanager` | 1 | 1 |
| `sns` | 1 | 1 |
| `sqs` | 2 | 2 |


| リソース ARN | タグキー |
| --- | --- |
| `arn:aws:application-autoscaling:ap-northeast-1:<アカウントID>:scalable-target/0ec5a72d4ac367944c9bb0bb522713836f39` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cloudwatch:ap-northeast-1:<アカウントID>:alarm:TargetTracking-service/tp-master/api-AlarmHigh-cf7c5d82-7900-4f5c-a505-f971437683ac` | — |
| `arn:aws:cloudwatch:ap-northeast-1:<アカウントID>:alarm:TargetTracking-service/tp-master/api-AlarmLow-d50cdab2-414d-402f-9873-da85ef4636a7` | — |
| `arn:aws:cloudwatch:ap-northeast-1:<アカウントID>:alarm:tp-master-alb-5xx` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cloudwatch:ap-northeast-1:<アカウントID>:alarm:tp-master-api-latency-p95` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cloudwatch:ap-northeast-1:<アカウントID>:alarm:tp-master-api-unhealthy` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cloudwatch:ap-northeast-1:<アカウントID>:alarm:tp-master-db-cpu` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cloudwatch:ap-northeast-1:<アカウントID>:alarm:tp-master-db-storage` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cloudwatch:ap-northeast-1:<アカウントID>:alarm:tp-master-events-age` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cloudwatch:ap-northeast-1:<アカウントID>:alarm:tp-master-events-dlq` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_5hQxrfhDA` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_5xqhddxG8` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_AZQZzM2vE` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_FabHZ4YqN` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_GRvJKaK6G` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_L26Q3XmZC` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_MQzbFvGNR` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_QsVQe2T9m` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_SZGYSQmlT` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_UrPe35Yrk` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_Xw1dn8uQK` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_ZK53Ic2rl` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_ZV7oHUBir` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_aA76zM2wc` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_bKzkD8WqX` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_hciVe2Kr4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_kzcNm8ZgO` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_nzvmzvYYz` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_o9zNoKPax` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_qPesscW77` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_qx3nOTBty` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_smLXB5V4G` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:cognito-idp:ap-northeast-1:<アカウントID>:userpool/ap-northeast-1_xEgxhJRSE` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:internet-gateway/igw-098ed81ab79d5ad04` | `Project`、`ManagedBy`、`Name`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:route-table/rtb-0070f134abb7063bf` | `Project`、`ManagedBy`、`Name`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:route-table/rtb-0798cb1036416cea9` | `Project`、`ManagedBy`、`Name`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0023fbe28e623d54d` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-01a495d6b28a6929a` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0384339abcf52d07a` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-05329d2b23bb299e0` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0719c90d50dfb1ab6` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0879a18b94c537bd5` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-09a2d71039afa9cbb` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0b85906d5c794454d` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0bd52ef1119f20a44` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0bf50f857145e423e` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0c559ba44da004b9b` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0c741806a0f4c51fa` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group-rule/sgr-0c75f3659379b12e1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group/sg-08bdd629705112c2b` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group/sg-0ec93a738ba66d22f` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:security-group/sg-0fc1a3037096277bb` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:subnet/subnet-059ec53adbaa159f9` | `Project`、`ManagedBy`、`Name`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:subnet/subnet-095ae236b976fbaf8` | `Project`、`ManagedBy`、`Name`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:subnet/subnet-0b28faaa6efacf11a` | `Project`、`ManagedBy`、`Name`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:subnet/subnet-0c614548a15731b24` | `Project`、`ManagedBy`、`Name`、`Stack` |
| `arn:aws:ec2:ap-northeast-1:<アカウントID>:vpc/vpc-066e8ecfd11e1488d` | `Project`、`ManagedBy`、`Name`、`Stack` |
| `arn:aws:ecr:ap-northeast-1:<アカウントID>:repository/travel-pulse/api` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecr:ap-northeast-1:<アカウントID>:repository/travel-pulse/watch` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecr:ap-northeast-1:<アカウントID>:repository/travel-pulse/web` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:cluster/tp-master` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:cluster/tp-team1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:cluster/tp-team2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:cluster/tp-team3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:cluster/tp-team4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:cluster/tp-team5` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:cluster/tp-team6` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:service/tp-master/api` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:service/tp-master/web` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:service/tp-master/worker` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:10` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:11` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:12` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:13` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:5` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:6` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:7` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:8` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-api:9` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:10` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:11` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:12` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:13` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:5` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:6` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:7` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:8` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-web:9` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:10` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:11` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:12` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:13` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:5` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:6` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:7` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:8` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-master-worker:9` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:10` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:11` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:12` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:13` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:14` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:5` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:6` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:7` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:8` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-api:9` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:10` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:11` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:5` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:6` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:7` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:8` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-web:9` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:10` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:11` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:12` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:13` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:14` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:5` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:6` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:7` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:8` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team1-worker:9` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-api:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-api:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-api:3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-api:4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-web:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-web:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-web:3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-web:4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-worker:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-worker:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-worker:3` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team2-worker:4` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team3-api:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team3-api:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team3-web:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team3-web:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team3-worker:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team3-worker:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team4-api:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team4-api:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team4-web:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team4-web:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team4-worker:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team4-worker:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team5-api:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team5-api:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team5-web:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team5-web:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team5-worker:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team5-worker:2` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team6-api:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team6-web:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:ecs:ap-northeast-1:<アカウントID>:task-definition/tp-team6-worker:1` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:elasticache:ap-northeast-1:<アカウントID>:cluster:tp-master-cache-001` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:elasticache:ap-northeast-1:<アカウントID>:replicationgroup:tp-master-cache` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:elasticache:ap-northeast-1:<アカウントID>:subnetgroup:tp-master` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:elasticloadbalancing:ap-northeast-1:<アカウントID>:listener-rule/app/tp-master/c19532e269223007/0d9991fe8a56a3c8/27a15383eae85d9d` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:elasticloadbalancing:ap-northeast-1:<アカウントID>:listener/app/tp-master/c19532e269223007/0d9991fe8a56a3c8` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:elasticloadbalancing:ap-northeast-1:<アカウントID>:loadbalancer/app/tp-master/c19532e269223007` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:elasticloadbalancing:ap-northeast-1:<アカウントID>:targetgroup/tp-master-api/03b6400d5d79134c` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:elasticloadbalancing:ap-northeast-1:<アカウントID>:targetgroup/tp-master-web/9e5a3b4312c31796` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:logs:ap-northeast-1:<アカウントID>:log-group:/tp-master/api` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:logs:ap-northeast-1:<アカウントID>:log-group:/tp-master/web` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:logs:ap-northeast-1:<アカウントID>:log-group:/tp-master/worker` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:rds:ap-northeast-1:<アカウントID>:db:tp-master-db` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:rds:ap-northeast-1:<アカウントID>:pg:tp-master-pg17` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:rds:ap-northeast-1:<アカウントID>:snapshot:rds:tp-master-db-2026-12-08-17-38` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:rds:ap-northeast-1:<アカウントID>:snapshot:rds:tp-master-db-2026-12-09-17-38` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:rds:ap-northeast-1:<アカウントID>:snapshot:rds:tp-master-db-2026-12-10-17-38` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:rds:ap-northeast-1:<アカウントID>:subgrp:tp-master` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:s3:::travel-pulse-tfstate-<アカウントID>` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:s3:::travel-pulse-watch-<アカウントID>` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:secretsmanager:ap-northeast-1:<アカウントID>:secret:rds!db-fec5f6c1-1f66-48d8-8ff6-ccb4d28f81b7-Sn3aHp` | `Project`、`aws:rds:primaryDBInstanceArn`、`ManagedBy`、`aws:secretsmanager:owningService`、`Stack` |
| `arn:aws:sns:ap-northeast-1:<アカウントID>:tp-ops-watch` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:sqs:ap-northeast-1:<アカウントID>:tp-master-events` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:sqs:ap-northeast-1:<アカウントID>:tp-master-events-dlq` | `Project`、`ManagedBy`、`Stack` |

#### タグ API `us-east-1`

| ARN のサービス | リソース件数 | タグキーがある件数 |
| --- | --- | --- |
| `iam` | 1 | 1 |


| リソース ARN | タグキー |
| --- | --- |
| `arn:aws:iam::<アカウントID>:oidc-provider/token.actions.githubusercontent.com` | `Project`、`ManagedBy`、`Stack` |

SCP 拒否は、エラー本文の `service control policy` 表示を確認した照会。該当リージョン `ap-northeast-2`、`ap-northeast-3`、`ap-south-1`、`ap-southeast-1`、`ap-southeast-2`、`ca-central-1`、`eu-central-1`、`eu-north-1`、`eu-west-1`、`eu-west-2`、`eu-west-3`、`sa-east-1`、`us-east-2`、`us-west-1`、`us-west-2`。

未有効 18 リージョン（`not-opted-in`）は `af-south-1`、`ap-east-1`、`ap-east-2`、`ap-south-2`、`ap-southeast-3`、`ap-southeast-4`、`ap-southeast-5`、`ap-southeast-6`、`ap-southeast-7`、`ca-west-1`、`eu-central-2`、`eu-south-1`、`eu-south-2`、`il-central-1`、`me-central-1`、`me-south-1`、`mx-central-1`、`sa-west-1`。

### バージニア北部（`us-east-1`）の追加確認

| 対象 | 取得結果 | AWS CLI |
| --- | --- | --- |
| 全 VPC | 1 件。`[{"OwnerId": "<アカウントID>", "InstanceTenancy": "default", "CidrBlockAssociationSet": [{"AssociationId": "vpc-cidr-assoc-080b271617ba7af3b", "CidrBlock": "172.31.0.0/16", "CidrBlockState": {"State": "associated"}}], "IsDefault": true, "BlockPublicAccessStates": {"InternetGatewayBlockMode": "off"}, "VpcId": "vpc-0b0cfc954d3fe5498", "State": "available", "CidrBlock": "172.31.0.0/16", "DhcpOptionsId": "dopt-0e7b8ed0bd8f64207"}]` | `ec2 describe-vpcs` |
| EC2 セキュリティグループ | 1 件。`[{"GroupId": "sg-0b688719accea76f5", "GroupName": "default", "VpcId": "vpc-0b0cfc954d3fe5498"}]` | `ec2 describe-security-groups` |
| Elastic IP | 0 | `ec2 describe-addresses` |
| ENI | 0 | `ec2 describe-network-interfaces` |
| EC2 NAT ゲートウェイ | 0 | `ec2 describe-nat-gateways` |
| VPC エンドポイント | 0 | `ec2 describe-vpc-endpoints` |
| EC2 Auto Scaling | 0 | `autoscaling describe-auto-scaling-groups` |
| AMI（自己所有） | 0 | `ec2 describe-images --owners self` |
| EBS スナップショット（自己所有） | 0 | `ec2 describe-snapshots --owner-ids self` |
| ACM 証明書 | 0 | `acm list-certificates --includes keyTypes=RSA_1024,RSA_2048,RSA_3072,RSA_4096,EC_prime256v1,EC_secp384r1,EC_secp521r1` |
| WAF CloudFront Web ACL | 0 | `wafv2 list-web-acls --scope CLOUDFRONT` |
| WAF Regional Web ACL | 0 | `wafv2 list-web-acls --scope REGIONAL` |
| Cognito ユーザープール | 0 | `cognito-idp list-user-pools --max-results 60` |
| Cognito ID プール | 0 | `cognito-identity list-identity-pools --max-results 60` |
| API Gateway REST API | 0 | `apigateway get-rest-apis` |
| API Gateway HTTP / WebSocket API | 0 | `apigatewayv2 get-apis` |
| ElastiCache クラスター | 0 | `elasticache describe-cache-clusters` |
| ElastiCache サーバーレス | 0 | `elasticache describe-serverless-caches` |
| SQS | 0 | `sqs list-queues` |
| SNS | 0 | `sns list-topics` |
| CloudWatch Logs ロググループ | 0 | `logs describe-log-groups` |
| CloudWatch Metric / Composite アラーム | `{"Metric": [], "Composite": []}` | `cloudwatch describe-alarms --alarm-types MetricAlarm CompositeAlarm` |
| CloudWatch ダッシュボード（グローバル） | 0 | `cloudwatch list-dashboards` |
| Secrets Manager | 0 | `secretsmanager list-secrets` |
| KMS キー | 0 | `kms list-keys` |
| KMS キーに紐付くエイリアス | 0 | `kms list-aliases` |
| CloudTrail 証跡 | 0 | `cloudtrail describe-trails` |
| CloudTrail Lake イベントデータストア | 0 | `cloudtrail list-event-data-stores` |
| AWS Config レコーダー | 0 | `configservice describe-configuration-recorders` |
| AWS Config 配信チャネル | 0 | `configservice describe-delivery-channels` |
| AWS Config アグリゲーター | 0 | `configservice describe-configuration-aggregators` |
| GuardDuty ディテクター | 0 | `guardduty list-detectors` |
| IAM Access Analyzer | 0 | `accessanalyzer list-analyzers` |
| Security Hub CSPM | 未登録（`InvalidAccessException`） | `securityhub describe-hub` |
| Macie | 未有効（`AccessDeniedException`） | `macie2 get-macie-session` |
| AWS Backup プラン | 0 | `backup list-backup-plans` |
| AWS Backup ボールト | 0 | `backup list-backup-vaults` |
| EFS | 0 | `efs describe-file-systems` |
| FSx | 0 | `fsx describe-file-systems` |
| S3（バージニア北部） | 0 | `s3api list-buckets --bucket-region us-east-1` |
| EventBridge バス | 1 件。`[{"Name": "default", "Arn": "arn:aws:events:us-east-1:<アカウントID>:event-bus/default"}]` | `events list-event-buses` |
| EventBridge 既定バスのルール | 0 | `events list-rules` |
| EventBridge Scheduler スケジュール | 0 | `scheduler list-schedules` |
| Step Functions | 0 | `stepfunctions list-state-machines` |
| SSM Parameter Store | 0 | `ssm describe-parameters` |
| Amplify | 0 | `amplify list-apps` |
| OpenSearch Service | 0 | `opensearch list-domain-names` |
| OpenSearch Serverless | 0 | `opensearchserverless list-collections` |
| Kinesis Data Streams | 0 | `kinesis list-streams` |
| Amazon Bedrock カスタムモデル | 0 | `bedrock list-custom-models` |
| Amazon Bedrock Guardrails | 0 | `bedrock list-guardrails` |
| Glue ジョブ | 0 | `glue list-jobs` |
| Athena ワークグループ | 1 件。`[{"Name": "primary", "State": "ENABLED", "EngineVersion": "AUTO"}]` | `athena list-work-groups` |
| AWS Resource Explorer（ユーザー所有インデックス） | 0 | `resource-explorer-2 list-indexes` |
| AWS RAM 他アカウント所有共有 | 0 | `ram get-resource-shares --resource-owner OTHER-ACCOUNTS` |

#### バージニア北部の VPC・WAF・Resolver 詳細

| 対象 | 取得結果 | AWS CLI |
| --- | --- | --- |
| VPC サブネット | 6 件。`[{"Id": "subnet-0dbe809ac25383731", "AZ": "us-east-1a", "CIDR": "172.31.0.0/20", "DefaultForAZ": true, "PublicIP": true, "VPC": "vpc-0b0cfc954d3fe5498"}, {"Id": "subnet-04041381da5e8e462", "AZ": "us-east-1d", "CIDR": "172.31.32.0/20", "DefaultForAZ": true, "PublicIP": true, "VPC": "vpc-0b0cfc954d3fe5498"}, {"Id": "subnet-0af18bc24578af56c", "AZ": "us-east-1f", "CIDR": "172.31.64.0/20", "DefaultForAZ": true, "PublicIP": true, "VPC": "vpc-0b0cfc954d3fe5498"}, {"Id": "subnet-0d6ac395970f337d2", "AZ": "us-east-1e", "CIDR": "172.31.48.0/20", "DefaultForAZ": true, "PublicIP": true, "VPC": "vpc-0b0cfc954d3fe5498"}, {"Id": "subnet-009a682ffe5943ab1", "AZ": "us-east-1b", "CIDR": "172.31.80.0/20", "DefaultForAZ": true, "PublicIP": true, "VPC": "vpc-0b0cfc954d3fe5498"}, {"Id": "subnet-0ef3bf1c86abf9118", "AZ": "us-east-1c", "CIDR": "172.31.16.0/20", "DefaultForAZ": true, "PublicIP": true, "VPC": "vpc-0b0cfc954d3fe5498"}]` | `ec2 describe-subnets` |
| VPC ルートテーブル | 1 件。`[{"Id": "rtb-0d852828b89989dc4", "VPC": "vpc-0b0cfc954d3fe5498", "Associations": [{"Main": true, "Subnet": null}], "Routes": [{"Destination": "172.31.0.0/16", "Gateway": "local", "State": "active", "Origin": "CreateRouteTable"}, {"Destination": "0.0.0.0/0", "Gateway": "igw-0f715487099c2805b", "State": "active", "Origin": "CreateRoute"}]}]` | `ec2 describe-route-tables` |
| VPC インターネットゲートウェイ | 1 件。`[{"Id": "igw-0f715487099c2805b", "Attachments": [{"State": "available", "VpcId": "vpc-0b0cfc954d3fe5498"}]}]` | `ec2 describe-internet-gateways` |
| VPC ネットワーク ACL | 1 件。`[{"Id": "acl-0ba1e381abc2544db", "VPC": "vpc-0b0cfc954d3fe5498", "Default": true, "Subnets": ["subnet-0ef3bf1c86abf9118", "subnet-0af18bc24578af56c", "subnet-0dbe809ac25383731", "subnet-0d6ac395970f337d2", "subnet-009a682ffe5943ab1", "subnet-04041381da5e8e462"], "Entries": [{"Number": 100, "Egress": true, "Action": "allow", "Protocol": "-1", "CIDR": "0.0.0.0/0"}, {"Number": 32767, "Egress": true, "Action": "deny", "Protocol": "-1", "CIDR": "0.0.0.0/0"}, {"Number": 100, "Egress": false, "Action": "allow", "Protocol": "-1", "CIDR": "0.0.0.0/0"}, {"Number": 32767, "Egress": false, "Action": "deny", "Protocol": "-1", "CIDR": "0.0.0.0/0"}]}]` | `ec2 describe-network-acls` |
| VPC ピアリング | 0 | `ec2 describe-vpc-peering-connections` |
| VPC Transit Gateway | 0 | `ec2 describe-transit-gateways` |
| VPC VPN 接続 | 0 | `ec2 describe-vpn-connections` |
| VPC Flow Logs 設定 | 0 | `ec2 describe-flow-logs` |
| VPC DHCP オプション | 1 件。`[{"Id": "dopt-0e7b8ed0bd8f64207", "Options": [{"Key": "domain-name", "Values": [{"Value": "ec2.internal"}]}, {"Key": "domain-name-servers", "Values": [{"Value": "AmazonProvidedDNS"}]}]}]` | `ec2 describe-dhcp-options` |
| WAF CloudFront IP セット | 0 | `wafv2 list-ip-sets --scope CLOUDFRONT` |
| WAF CloudFront カスタムルールグループ | 0 | `wafv2 list-rule-groups --scope CLOUDFRONT` |
| WAF CloudFront 正規表現パターンセット | 0 | `wafv2 list-regex-pattern-sets --scope CLOUDFRONT` |
| Route 53 Resolver エンドポイント | 0 | `route53resolver list-resolver-endpoints` |
| Route 53 Resolver ルール | 1 件。`[{"Id": "rslvr-autodefined-rr-internet-resolver", "Name": "Internet Resolver", "RuleType": "RECURSIVE", "Status": "COMPLETE"}]` | `route53resolver list-resolver-rules` |
| Route 53 Profiles | 0 | `route53profiles list-profiles` |

### この章の取得記録

構成照会 373 件（リージョン一覧を含む）。成功 167 件、取得失敗 206 件。

取得失敗のコード別件数は `AccessDeniedException` 91 件、`AccessDenied` 60 件、`UnauthorizedOperation` 45 件、`CLI error` 2 件、`ResourceNotFoundException` 2 件、`NoSuchEntity` 1 件、`NoSuchPublicAccessBlockConfiguration` 1 件、`SubscriptionRequiredException` 1 件、`InvalidAccessException` 1 件、`ValidationException` 1 件、`EffectivePolicyNotFoundException` 1 件。

失敗件数には Global Accelerator の初回接続エラー 2 件を含む。オレゴンリージョンで再照会し、両方の一覧を取得した。

<a id="team-inventory"></a>

## チーム別 AWS アカウントの構成

運営資料の `travel-pulse/ops/envs.conf` に従い、各プロファイルの接続先を `sts get-caller-identity` で事前照合しました。各チームは独立したAWSアカウントです。以下の表は東京とグローバルサービスの構成です。

照会期間は `2026-12-11T09:39:30+09:00` から `2026-12-11T09:48:07+09:00`。構成一覧は 204 件中 204 件の照会に成功しました。

| 環境 | プロファイル | 認証・アカウント照合 |
| --- | --- | --- |
| `team1` | `tp-team1` | 一致 |
| `team2` | `tp-team2` | 一致 |
| `team3` | `tp-team3` | 一致 |
| `team4` | `tp-team4` | 一致 |
| `team5` | `tp-team5` | 一致 |
| `team6` | `tp-team6` | 一致 |

### コンピューティング・ネットワーク

| 確認項目 | team1 | team2 | team3 | team4 | team5 | team6 | AWS CLI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ECS クラスター | 1 | 1 | 1 | 1 | 1 | 2 | `ecs list-clusters` |
| ECS タスク定義ファミリー | 3 | 3 | 3 | 3 | 3 | 4 | `ecs list-task-definition-families` |
| ECR リポジトリ | 0 | 0 | 0 | 0 | 0 | 0 | `ecr describe-repositories` |
| 非デフォルト VPC | 1 | 1 | 1 | 1 | 1 | 1 | `ec2 describe-vpcs --filters Name=is-default,Values=false` |
| EC2 インスタンス | 0 | 0 | 0 | 0 | 0 | 0 | `ec2 describe-instances` |
| EBS ボリューム | 0 | 0 | 0 | 0 | 0 | 0 | `ec2 describe-volumes` |
| Elastic IP | 2 | 2 | 2 | 2 | 2 | 2 | `ec2 describe-addresses` |
| NAT ゲートウェイ | 0 | 0 | 0 | 0 | 0 | 0 | `ec2 describe-nat-gateways` |
| VPC エンドポイント | 0 | 0 | 0 | 0 | 0 | 0 | `ec2 describe-vpc-endpoints` |
| ALB / NLB / GWLB | 1 | 1 | 1 | 1 | 1 | 1 | `elbv2 describe-load-balancers` |
| ELB ターゲットグループ | 2 | 2 | 2 | 2 | 2 | 2 | `elbv2 describe-target-groups` |
| Lambda 関数 | 0 | 0 | 0 | 0 | 0 | 0 | `lambda list-functions` |
| CloudFormation スタック（削除済みを除く） | 0 | 0 | 0 | 0 | 0 | 0 | `cloudformation list-stacks` |

### データ・認証・アカウント設定

| 確認項目 | team1 | team2 | team3 | team4 | team5 | team6 | AWS CLI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| RDS DB インスタンス | 1 | 1 | 1 | 1 | 1 | 1 | `rds describe-db-instances` |
| RDS DB クラスター | 0 | 0 | 0 | 0 | 0 | 0 | `rds describe-db-clusters` |
| ElastiCache クラスター | 1 | 1 | 1 | 1 | 1 | 1 | `elasticache describe-cache-clusters` |
| ElastiCache レプリケーショングループ | 1 | 1 | 1 | 1 | 1 | 1 | `elasticache describe-replication-groups` |
| DynamoDB テーブル | 0 | 0 | 0 | 0 | 0 | 0 | `dynamodb list-tables` |
| S3 汎用バケット（アカウント全体） | 0 | 0 | 0 | 0 | 0 | 0 | `s3api list-buckets` |
| Cognito ユーザープール | 1 | 1 | 1 | 1 | 1 | 1 | `cognito-idp list-user-pools` |
| Secrets Manager のメタデータ | 1 | 1 | 1 | 1 | 1 | 1 | `secretsmanager list-secrets` |
| CloudFront ディストリビューション（グローバル） | 1 | 1 | 1 | 1 | 1 | 1 | `cloudfront list-distributions` |
| Route 53 ホストゾーン（グローバル） | 0 | 0 | 0 | 0 | 0 | 0 | `route53 list-hosted-zones` |
| IAM ロール（グローバル） | 14 | 14 | 14 | 14 | 14 | 16 | `iam list-roles` |
| IAM OIDC プロバイダー（グローバル） | 0 | 0 | 0 | 0 | 0 | 0 | `iam list-open-id-connect-providers` |

### 監視・メッセージング・連携

| 確認項目 | team1 | team2 | team3 | team4 | team5 | team6 | AWS CLI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CloudWatch Logs グループ | 3 | 3 | 3 | 3 | 3 | 4 | `logs describe-log-groups` |
| CloudWatch アラーム（メトリクス / 複合） | 9 / 0 | 9 / 0 | 9 / 0 | 9 / 0 | 9 / 0 | 9 / 0 | `cloudwatch describe-alarms` |
| SQS キュー | 2 | 2 | 2 | 2 | 2 | 2 | `sqs list-queues` |
| SNS トピック | 0 | 0 | 0 | 0 | 0 | 0 | `sns list-topics` |
| EventBridge ルール（既定バス） | 0 | 0 | 0 | 0 | 0 | 0 | `events list-rules` |
| EventBridge Scheduler スケジュール | 0 | 0 | 0 | 0 | 0 | 1 | `scheduler list-schedules` |
| API Gateway REST API | 0 | 0 | 0 | 0 | 0 | 0 | `apigateway get-rest-apis` |
| API Gateway HTTP / WebSocket API | 0 | 0 | 0 | 0 | 0 | 0 | `apigatewayv2 get-apis` |
| Resource Groups Tagging API の返却件数 | 75 | 84 | 75 | 75 | 75 | 107 | `resourcegroupstaggingapi get-resources` |

### team1 のリソース明細

**ECS クラスター**

- `tp-team1`

**ECS タスク定義ファミリー**

- `tp-team1-api`、`tp-team1-web`、`tp-team1-worker`

**非デフォルト VPC**

| Id | CIDR | State | Name |
| --- | --- | --- | --- |
| `vpc-0f1ba35b9f073c6f8` | `10.11.0.0/16` | `available` | `tp-team1` |

**Elastic IP**

| Id | Instance | Interface |
| --- | --- | --- |
| `eipalloc-0460fd22f9b655add` | — | `eni-000658f88c2460956` |
| `eipalloc-05add0711e534713e` | — | `eni-0fe0059dfb43008f3` |

**ALB / NLB / GWLB**

| Name | Type | Scheme | State | Vpc | DNS |
| --- | --- | --- | --- | --- | --- |
| `tp-team1` | `application` | `internet-facing` | `active` | `vpc-0f1ba35b9f073c6f8` | `tp-team1-1306688713.ap-northeast-1.elb.amazonaws.com` |

**ELB ターゲットグループ**

| Name | Protocol | Port | Type | Path | Interval | Matcher |
| --- | --- | --- | --- | --- | --- | --- |
| `tp-team1-api` | `HTTP` | `3000` | `ip` | `/api/health` | `10` | `200` |
| `tp-team1-web` | `HTTP` | `8080` | `ip` | `/healthz` | `10` | `200` |

**RDS DB インスタンス**

| Name | State | Engine | Version | Class | GiB | Storage | Encrypted | Public | MultiAZ | AZ | Retention | DeletionProtection | ParameterGroups |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `tp-team1-db` | `available` | `postgres` | `17.9` | `db.t4g.micro` | `20` | `gp3` | `true` | `false` | `false` | `ap-northeast-1a` | `1` | `false` | `tp-team1-pg17` |

**ElastiCache クラスター**

| Name | Engine | Version | Type | Nodes | State |
| --- | --- | --- | --- | --- | --- |
| `tp-team1-cache-001` | `valkey` | `8.0.1` | `cache.t4g.micro` | `1` | `available` |

**ElastiCache レプリケーショングループ**

| Name | State | MultiAZ | Failover | AtRest | Transit |
| --- | --- | --- | --- | --- | --- |
| `tp-team1-cache` | `available` | `disabled` | `disabled` | `true` | `true` |

**Cognito ユーザープール**

| Name | Id | State | MFA |
| --- | --- | --- | --- |
| `tp-team1` | `ap-northeast-1_xfP7phnAy` | — | — |

**Secrets Manager のメタデータ**

| Name | Rotation | OwningService |
| --- | --- | --- |
| `rds!db-63c110e3-2fc2-4f47-841b-2b9ef1d02d3d` | `false` | `rds` |

**CloudFront ディストリビューション（グローバル）**

| Id | Status | Enabled | Domain | OriginCount | Origins | ViewerProtocol |
| --- | --- | --- | --- | --- | --- | --- |
| `E3N6OSJGZB5QXB` | `Deployed` | `true` | `d1nei5cjdkl2hh.cloudfront.net` | `1` | `tp-team1-1306688713.ap-northeast-1.elb.amazonaws.com` | `redirect-to-https` |

**CloudWatch Logs グループ**

| Name | Retention | Class |
| --- | --- | --- |
| `/tp-team1/api` | `14` | `STANDARD` |
| `/tp-team1/web` | `14` | `STANDARD` |
| `/tp-team1/worker` | `14` | `STANDARD` |

**CloudWatch アラーム（メトリクス / 複合）**

| 種別 | Name | State | Actions |
| --- | --- | --- | --- |
| `Metric` | `TargetTracking-service/tp-team1/api-AlarmHigh-7691601b-b965-4165-a48a-2dfa492c0ff1` | `OK` | `true` |
| `Metric` | `TargetTracking-service/tp-team1/api-AlarmLow-8d89bc24-807c-4fdf-ae6d-9eeccf41ca8a` | `ALARM` | `true` |
| `Metric` | `tp-team1-alb-5xx` | `OK` | `true` |
| `Metric` | `tp-team1-api-latency-p95` | `OK` | `true` |
| `Metric` | `tp-team1-api-unhealthy` | `OK` | `true` |
| `Metric` | `tp-team1-db-cpu` | `OK` | `true` |
| `Metric` | `tp-team1-db-storage` | `OK` | `true` |
| `Metric` | `tp-team1-events-age` | `OK` | `true` |
| `Metric` | `tp-team1-events-dlq` | `OK` | `true` |

**SQS キュー**

- `tp-team1-events`、`tp-team1-events-dlq`

**サービスリンクロール以外の IAM ロール**

| Name | Path | MaxSession |
| --- | --- | --- |
| `AWSReservedSSO_AdministratorAccess_6b2ed931072b01ad` | `/aws-reserved/sso.amazonaws.com/ap-northeast-1/` | `43200` |
| `OrganizationAccountAccessRole` | `/` | `3600` |
| `tp-team1-ecs-execution` | `/` | `3600` |
| `tp-team1-ecs-task` | `/` | `3600` |

**タグ API で確認したその他のリソース**

| Arn | TagKeys |
| --- | --- |
| `arn:aws:application-autoscaling:ap-northeast-1:<team1アカウントID>:scalable-target/0ec5b46d52032a714836ba4e16b7dd36a24a` | `Project`、`ManagedBy`、`Stack` |

### team2 のリソース明細

**ECS クラスター**

- `tp-team2`

**ECS タスク定義ファミリー**

- `tp-team2-api`、`tp-team2-web`、`tp-team2-worker`

**非デフォルト VPC**

| Id | CIDR | State | Name |
| --- | --- | --- | --- |
| `vpc-0ebbeb1e8acba8a4c` | `10.12.0.0/16` | `available` | `tp-team2` |

**Elastic IP**

| Id | Instance | Interface |
| --- | --- | --- |
| `eipalloc-02282b4d89bb0edcd` | — | `eni-0eb82eb02a7c508eb` |
| `eipalloc-03c449f9b1e3e5f99` | — | `eni-046116064adf8af1b` |

**ALB / NLB / GWLB**

| Name | Type | Scheme | State | Vpc | DNS |
| --- | --- | --- | --- | --- | --- |
| `tp-team2` | `application` | `internet-facing` | `active` | `vpc-0ebbeb1e8acba8a4c` | `tp-team2-612386873.ap-northeast-1.elb.amazonaws.com` |

**ELB ターゲットグループ**

| Name | Protocol | Port | Type | Path | Interval | Matcher |
| --- | --- | --- | --- | --- | --- | --- |
| `tp-team2-api` | `HTTP` | `3000` | `ip` | `/api/health` | `10` | `200` |
| `tp-team2-web` | `HTTP` | `8080` | `ip` | `/healthz` | `10` | `200` |

**RDS DB インスタンス**

| Name | State | Engine | Version | Class | GiB | Storage | Encrypted | Public | MultiAZ | AZ | Retention | DeletionProtection | ParameterGroups |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `tp-team2-db` | `available` | `postgres` | `17.9` | `db.t4g.micro` | `20` | `gp3` | `true` | `false` | `false` | `ap-northeast-1a` | `1` | `false` | `tp-team2-pg17` |

**ElastiCache クラスター**

| Name | Engine | Version | Type | Nodes | State |
| --- | --- | --- | --- | --- | --- |
| `tp-team2-cache-001` | `valkey` | `8.0.1` | `cache.t4g.micro` | `1` | `available` |

**ElastiCache レプリケーショングループ**

| Name | State | MultiAZ | Failover | AtRest | Transit |
| --- | --- | --- | --- | --- | --- |
| `tp-team2-cache` | `available` | `disabled` | `disabled` | `true` | `true` |

**Cognito ユーザープール**

| Name | Id | State | MFA |
| --- | --- | --- | --- |
| `tp-team2` | `ap-northeast-1_uMd6tH4Gy` | — | — |

**Secrets Manager のメタデータ**

| Name | Rotation | OwningService |
| --- | --- | --- |
| `rds!db-010fbeb5-ccd0-4584-ae8c-e9569da68d39` | `false` | `rds` |

**CloudFront ディストリビューション（グローバル）**

| Id | Status | Enabled | Domain | OriginCount | Origins | ViewerProtocol |
| --- | --- | --- | --- | --- | --- | --- |
| `E3KHS3VOGEFGW2` | `Deployed` | `true` | `d1j7tph6cvfyr9.cloudfront.net` | `1` | `tp-team2-612386873.ap-northeast-1.elb.amazonaws.com` | `redirect-to-https` |

**CloudWatch Logs グループ**

| Name | Retention | Class |
| --- | --- | --- |
| `/tp-team2/api` | `14` | `STANDARD` |
| `/tp-team2/web` | `14` | `STANDARD` |
| `/tp-team2/worker` | `14` | `STANDARD` |

**CloudWatch アラーム（メトリクス / 複合）**

| 種別 | Name | State | Actions |
| --- | --- | --- | --- |
| `Metric` | `TargetTracking-service/tp-team2/api-AlarmHigh-94264986-ebe1-4e9f-baa1-fb1566224be6` | `OK` | `true` |
| `Metric` | `TargetTracking-service/tp-team2/api-AlarmLow-d431afc2-c603-41ee-8940-ec00d7dee56d` | `ALARM` | `true` |
| `Metric` | `tp-team2-alb-5xx` | `OK` | `true` |
| `Metric` | `tp-team2-api-latency-p95` | `OK` | `true` |
| `Metric` | `tp-team2-api-unhealthy` | `OK` | `true` |
| `Metric` | `tp-team2-db-cpu` | `OK` | `true` |
| `Metric` | `tp-team2-db-storage` | `OK` | `true` |
| `Metric` | `tp-team2-events-age` | `OK` | `true` |
| `Metric` | `tp-team2-events-dlq` | `OK` | `true` |

**SQS キュー**

- `tp-team2-events`、`tp-team2-events-dlq`

**サービスリンクロール以外の IAM ロール**

| Name | Path | MaxSession |
| --- | --- | --- |
| `AWSReservedSSO_AdministratorAccess_a92dad64436d733d` | `/aws-reserved/sso.amazonaws.com/ap-northeast-1/` | `43200` |
| `OrganizationAccountAccessRole` | `/` | `3600` |
| `tp-team2-ecs-execution` | `/` | `3600` |
| `tp-team2-ecs-task` | `/` | `3600` |

**タグ API で確認したその他のリソース**

| Arn | TagKeys |
| --- | --- |
| `arn:aws:application-autoscaling:ap-northeast-1:<team2アカウントID>:scalable-target/0ec5c1c7fbf31b364750bc32749249920655` | `Project`、`ManagedBy`、`Stack` |

### team3 のリソース明細

**ECS クラスター**

- `tp-team3`

**ECS タスク定義ファミリー**

- `tp-team3-api`、`tp-team3-web`、`tp-team3-worker`

**非デフォルト VPC**

| Id | CIDR | State | Name |
| --- | --- | --- | --- |
| `vpc-0bce63d39bcbbda69` | `10.13.0.0/16` | `available` | `tp-team3` |

**Elastic IP**

| Id | Instance | Interface |
| --- | --- | --- |
| `eipalloc-07b5b872bb96e07fa` | — | `eni-0c42903d6397b274a` |
| `eipalloc-0a5475f14442dfc90` | — | `eni-0fe66834db0209d06` |

**ALB / NLB / GWLB**

| Name | Type | Scheme | State | Vpc | DNS |
| --- | --- | --- | --- | --- | --- |
| `tp-team3` | `application` | `internet-facing` | `active` | `vpc-0bce63d39bcbbda69` | `tp-team3-503179895.ap-northeast-1.elb.amazonaws.com` |

**ELB ターゲットグループ**

| Name | Protocol | Port | Type | Path | Interval | Matcher |
| --- | --- | --- | --- | --- | --- | --- |
| `tp-team3-api` | `HTTP` | `3000` | `ip` | `/api/health` | `10` | `200` |
| `tp-team3-web` | `HTTP` | `8080` | `ip` | `/healthz` | `10` | `200` |

**RDS DB インスタンス**

| Name | State | Engine | Version | Class | GiB | Storage | Encrypted | Public | MultiAZ | AZ | Retention | DeletionProtection | ParameterGroups |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `tp-team3-db` | `available` | `postgres` | `17.9` | `db.t4g.micro` | `20` | `gp3` | `true` | `false` | `false` | `ap-northeast-1a` | `1` | `false` | `tp-team3-pg17` |

**ElastiCache クラスター**

| Name | Engine | Version | Type | Nodes | State |
| --- | --- | --- | --- | --- | --- |
| `tp-team3-cache-001` | `valkey` | `8.0.1` | `cache.t4g.micro` | `1` | `available` |

**ElastiCache レプリケーショングループ**

| Name | State | MultiAZ | Failover | AtRest | Transit |
| --- | --- | --- | --- | --- | --- |
| `tp-team3-cache` | `available` | `disabled` | `disabled` | `true` | `true` |

**Cognito ユーザープール**

| Name | Id | State | MFA |
| --- | --- | --- | --- |
| `tp-team3` | `ap-northeast-1_wgPXTCeGO` | — | — |

**Secrets Manager のメタデータ**

| Name | Rotation | OwningService |
| --- | --- | --- |
| `rds!db-f88c1b64-a4a3-42aa-97e1-dc1ba92496ae` | `false` | `rds` |

**CloudFront ディストリビューション（グローバル）**

| Id | Status | Enabled | Domain | OriginCount | Origins | ViewerProtocol |
| --- | --- | --- | --- | --- | --- | --- |
| `E47NONDKB9U78` | `Deployed` | `true` | `dcn7c9gij5wke.cloudfront.net` | `1` | `tp-team3-503179895.ap-northeast-1.elb.amazonaws.com` | `redirect-to-https` |

**CloudWatch Logs グループ**

| Name | Retention | Class |
| --- | --- | --- |
| `/tp-team3/api` | `14` | `STANDARD` |
| `/tp-team3/web` | `14` | `STANDARD` |
| `/tp-team3/worker` | `14` | `STANDARD` |

**CloudWatch アラーム（メトリクス / 複合）**

| 種別 | Name | State | Actions |
| --- | --- | --- | --- |
| `Metric` | `TargetTracking-service/tp-team3/api-AlarmHigh-2b3a4428-d7d0-4868-94f0-0470042c036f` | `OK` | `true` |
| `Metric` | `TargetTracking-service/tp-team3/api-AlarmLow-e8113bac-c480-4381-a796-badac064c787` | `ALARM` | `true` |
| `Metric` | `tp-team3-alb-5xx` | `OK` | `true` |
| `Metric` | `tp-team3-api-latency-p95` | `OK` | `true` |
| `Metric` | `tp-team3-api-unhealthy` | `OK` | `true` |
| `Metric` | `tp-team3-db-cpu` | `OK` | `true` |
| `Metric` | `tp-team3-db-storage` | `OK` | `true` |
| `Metric` | `tp-team3-events-age` | `OK` | `true` |
| `Metric` | `tp-team3-events-dlq` | `OK` | `true` |

**SQS キュー**

- `tp-team3-events`、`tp-team3-events-dlq`

**サービスリンクロール以外の IAM ロール**

| Name | Path | MaxSession |
| --- | --- | --- |
| `AWSReservedSSO_AdministratorAccess_8bbc6bca0ee6cf0b` | `/aws-reserved/sso.amazonaws.com/ap-northeast-1/` | `43200` |
| `OrganizationAccountAccessRole` | `/` | `3600` |
| `tp-team3-ecs-execution` | `/` | `3600` |
| `tp-team3-ecs-task` | `/` | `3600` |

**タグ API で確認したその他のリソース**

| Arn | TagKeys |
| --- | --- |
| `arn:aws:application-autoscaling:ap-northeast-1:<team3アカウントID>:scalable-target/0ec58b918585c9c742f38d44f48718ad0074` | `Project`、`ManagedBy`、`Stack` |

### team4 のリソース明細

**ECS クラスター**

- `tp-team4`

**ECS タスク定義ファミリー**

- `tp-team4-api`、`tp-team4-web`、`tp-team4-worker`

**非デフォルト VPC**

| Id | CIDR | State | Name |
| --- | --- | --- | --- |
| `vpc-0d50b41b61f3eab9f` | `10.14.0.0/16` | `available` | `tp-team4` |

**Elastic IP**

| Id | Instance | Interface |
| --- | --- | --- |
| `eipalloc-0b36aed5291d51fba` | — | `eni-08a8c7b8fc190776c` |
| `eipalloc-015d0f68b0553f528` | — | `eni-<アカウントID>b6ad0` |

**ALB / NLB / GWLB**

| Name | Type | Scheme | State | Vpc | DNS |
| --- | --- | --- | --- | --- | --- |
| `tp-team4` | `application` | `internet-facing` | `active` | `vpc-0d50b41b61f3eab9f` | `tp-team4-1687223947.ap-northeast-1.elb.amazonaws.com` |

**ELB ターゲットグループ**

| Name | Protocol | Port | Type | Path | Interval | Matcher |
| --- | --- | --- | --- | --- | --- | --- |
| `tp-team4-api` | `HTTP` | `3000` | `ip` | `/api/health` | `10` | `200` |
| `tp-team4-web` | `HTTP` | `8080` | `ip` | `/healthz` | `10` | `200` |

**RDS DB インスタンス**

| Name | State | Engine | Version | Class | GiB | Storage | Encrypted | Public | MultiAZ | AZ | Retention | DeletionProtection | ParameterGroups |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `tp-team4-db` | `available` | `postgres` | `17.9` | `db.t4g.micro` | `20` | `gp3` | `true` | `false` | `false` | `ap-northeast-1a` | `1` | `false` | `tp-team4-pg17` |

**ElastiCache クラスター**

| Name | Engine | Version | Type | Nodes | State |
| --- | --- | --- | --- | --- | --- |
| `tp-team4-cache-001` | `valkey` | `8.0.1` | `cache.t4g.micro` | `1` | `available` |

**ElastiCache レプリケーショングループ**

| Name | State | MultiAZ | Failover | AtRest | Transit |
| --- | --- | --- | --- | --- | --- |
| `tp-team4-cache` | `available` | `disabled` | `disabled` | `true` | `true` |

**Cognito ユーザープール**

| Name | Id | State | MFA |
| --- | --- | --- | --- |
| `tp-team4` | `ap-northeast-1_ifGyu7NlL` | — | — |

**Secrets Manager のメタデータ**

| Name | Rotation | OwningService |
| --- | --- | --- |
| `rds!db-91deed63-71e7-4eb6-88e0-57d6926a5d40` | `false` | `rds` |

**CloudFront ディストリビューション（グローバル）**

| Id | Status | Enabled | Domain | OriginCount | Origins | ViewerProtocol |
| --- | --- | --- | --- | --- | --- | --- |
| `ECS8FMSRYDMZY` | `Deployed` | `true` | `d8cqa3nwxiye2.cloudfront.net` | `1` | `tp-team4-1687223947.ap-northeast-1.elb.amazonaws.com` | `redirect-to-https` |

**CloudWatch Logs グループ**

| Name | Retention | Class |
| --- | --- | --- |
| `/tp-team4/api` | `14` | `STANDARD` |
| `/tp-team4/web` | `14` | `STANDARD` |
| `/tp-team4/worker` | `14` | `STANDARD` |

**CloudWatch アラーム（メトリクス / 複合）**

| 種別 | Name | State | Actions |
| --- | --- | --- | --- |
| `Metric` | `TargetTracking-service/tp-team4/api-AlarmHigh-f50de6f8-bcc6-4c7e-be1d-32eddb3edf4e` | `OK` | `true` |
| `Metric` | `TargetTracking-service/tp-team4/api-AlarmLow-601806dc-4f08-4a5b-a805-a5e494b5a137` | `ALARM` | `true` |
| `Metric` | `tp-team4-alb-5xx` | `OK` | `true` |
| `Metric` | `tp-team4-api-latency-p95` | `OK` | `true` |
| `Metric` | `tp-team4-api-unhealthy` | `OK` | `true` |
| `Metric` | `tp-team4-db-cpu` | `OK` | `true` |
| `Metric` | `tp-team4-db-storage` | `OK` | `true` |
| `Metric` | `tp-team4-events-age` | `OK` | `true` |
| `Metric` | `tp-team4-events-dlq` | `OK` | `true` |

**SQS キュー**

- `tp-team4-events`、`tp-team4-events-dlq`

**サービスリンクロール以外の IAM ロール**

| Name | Path | MaxSession |
| --- | --- | --- |
| `AWSReservedSSO_AdministratorAccess_dec98e28a428ab18` | `/aws-reserved/sso.amazonaws.com/ap-northeast-1/` | `43200` |
| `OrganizationAccountAccessRole` | `/` | `3600` |
| `tp-team4-ecs-execution` | `/` | `3600` |
| `tp-team4-ecs-task` | `/` | `3600` |

**タグ API で確認したその他のリソース**

| Arn | TagKeys |
| --- | --- |
| `arn:aws:application-autoscaling:ap-northeast-1:<team4アカウントID>:scalable-target/0ec520809fe85da64772a2fe3a54e0a0e06c` | `Project`、`ManagedBy`、`Stack` |

### team5 のリソース明細

**ECS クラスター**

- `tp-team5`

**ECS タスク定義ファミリー**

- `tp-team5-api`、`tp-team5-web`、`tp-team5-worker`

**非デフォルト VPC**

| Id | CIDR | State | Name |
| --- | --- | --- | --- |
| `vpc-0f45b360386ab992d` | `10.15.0.0/16` | `available` | `tp-team5` |

**Elastic IP**

| Id | Instance | Interface |
| --- | --- | --- |
| `eipalloc-0f03fadcacbed909a` | — | `eni-0b0c2c2664a464010` |
| `eipalloc-01230e2614d08f3eb` | — | `eni-0cda9709f75841801` |

**ALB / NLB / GWLB**

| Name | Type | Scheme | State | Vpc | DNS |
| --- | --- | --- | --- | --- | --- |
| `tp-team5` | `application` | `internet-facing` | `active` | `vpc-0f45b360386ab992d` | `tp-team5-845849016.ap-northeast-1.elb.amazonaws.com` |

**ELB ターゲットグループ**

| Name | Protocol | Port | Type | Path | Interval | Matcher |
| --- | --- | --- | --- | --- | --- | --- |
| `tp-team5-api` | `HTTP` | `3000` | `ip` | `/api/health` | `10` | `200` |
| `tp-team5-web` | `HTTP` | `8080` | `ip` | `/healthz` | `10` | `200` |

**RDS DB インスタンス**

| Name | State | Engine | Version | Class | GiB | Storage | Encrypted | Public | MultiAZ | AZ | Retention | DeletionProtection | ParameterGroups |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `tp-team5-db` | `available` | `postgres` | `17.9` | `db.t4g.micro` | `20` | `gp3` | `true` | `false` | `false` | `ap-northeast-1c` | `1` | `false` | `tp-team5-pg17` |

**ElastiCache クラスター**

| Name | Engine | Version | Type | Nodes | State |
| --- | --- | --- | --- | --- | --- |
| `tp-team5-cache-001` | `valkey` | `8.0.1` | `cache.t4g.micro` | `1` | `available` |

**ElastiCache レプリケーショングループ**

| Name | State | MultiAZ | Failover | AtRest | Transit |
| --- | --- | --- | --- | --- | --- |
| `tp-team5-cache` | `available` | `disabled` | `disabled` | `true` | `true` |

**Cognito ユーザープール**

| Name | Id | State | MFA |
| --- | --- | --- | --- |
| `tp-team5` | `ap-northeast-1_lrUa7uJKI` | — | — |

**Secrets Manager のメタデータ**

| Name | Rotation | OwningService |
| --- | --- | --- |
| `rds!db-7fb35159-3c0a-487b-bef4-fe89f8348211` | `false` | `rds` |

**CloudFront ディストリビューション（グローバル）**

| Id | Status | Enabled | Domain | OriginCount | Origins | ViewerProtocol |
| --- | --- | --- | --- | --- | --- | --- |
| `E1FUT6UMO9YOBJ` | `Deployed` | `true` | `d3eaigcmzcy094.cloudfront.net` | `1` | `tp-team5-845849016.ap-northeast-1.elb.amazonaws.com` | `redirect-to-https` |

**CloudWatch Logs グループ**

| Name | Retention | Class |
| --- | --- | --- |
| `/tp-team5/api` | `14` | `STANDARD` |
| `/tp-team5/web` | `14` | `STANDARD` |
| `/tp-team5/worker` | `14` | `STANDARD` |

**CloudWatch アラーム（メトリクス / 複合）**

| 種別 | Name | State | Actions |
| --- | --- | --- | --- |
| `Metric` | `TargetTracking-service/tp-team5/api-AlarmHigh-0f228390-dfe4-4298-bddb-963a16de0d41` | `OK` | `true` |
| `Metric` | `TargetTracking-service/tp-team5/api-AlarmLow-cf91056e-1cfa-4d95-907b-6dcf09fa9fd5` | `ALARM` | `true` |
| `Metric` | `tp-team5-alb-5xx` | `OK` | `true` |
| `Metric` | `tp-team5-api-latency-p95` | `OK` | `true` |
| `Metric` | `tp-team5-api-unhealthy` | `OK` | `true` |
| `Metric` | `tp-team5-db-cpu` | `OK` | `true` |
| `Metric` | `tp-team5-db-storage` | `OK` | `true` |
| `Metric` | `tp-team5-events-age` | `OK` | `true` |
| `Metric` | `tp-team5-events-dlq` | `OK` | `true` |

**SQS キュー**

- `tp-team5-events`、`tp-team5-events-dlq`

**サービスリンクロール以外の IAM ロール**

| Name | Path | MaxSession |
| --- | --- | --- |
| `AWSReservedSSO_AdministratorAccess_d79e78fe6d4da3d4` | `/aws-reserved/sso.amazonaws.com/ap-northeast-1/` | `43200` |
| `OrganizationAccountAccessRole` | `/` | `3600` |
| `tp-team5-ecs-execution` | `/` | `3600` |
| `tp-team5-ecs-task` | `/` | `3600` |

**タグ API で確認したその他のリソース**

| Arn | TagKeys |
| --- | --- |
| `arn:aws:application-autoscaling:ap-northeast-1:<team5アカウントID>:scalable-target/0ec5284964f8134340e6be6ef263b4393cf0` | `Project`、`ManagedBy`、`Stack` |

### team6 のリソース明細

**ECS クラスター**

- `tp-team6`、`tp-team6-ops-watch`

**ECS タスク定義ファミリー**

- `tp-team6-api`、`tp-team6-ops-watch`、`tp-team6-web`、`tp-team6-worker`

**非デフォルト VPC**

| Id | CIDR | State | Name |
| --- | --- | --- | --- |
| `vpc-0b9aaaaa8b8260e4e` | `10.16.0.0/16` | `available` | `tp-team6` |

**Elastic IP**

| Id | Instance | Interface |
| --- | --- | --- |
| `eipalloc-0ed8a481d483576ef` | — | `eni-08a87527d3363d526` |
| `eipalloc-086971b1c63aac626` | — | `eni-035c8f43544a73f8b` |

**ALB / NLB / GWLB**

| Name | Type | Scheme | State | Vpc | DNS |
| --- | --- | --- | --- | --- | --- |
| `tp-team6` | `application` | `internet-facing` | `active` | `vpc-0b9aaaaa8b8260e4e` | `tp-team6-1136688930.ap-northeast-1.elb.amazonaws.com` |

**ELB ターゲットグループ**

| Name | Protocol | Port | Type | Path | Interval | Matcher |
| --- | --- | --- | --- | --- | --- | --- |
| `tp-team6-api` | `HTTP` | `3000` | `ip` | `/api/health` | `10` | `200` |
| `tp-team6-web` | `HTTP` | `8080` | `ip` | `/healthz` | `10` | `200` |

**RDS DB インスタンス**

| Name | State | Engine | Version | Class | GiB | Storage | Encrypted | Public | MultiAZ | AZ | Retention | DeletionProtection | ParameterGroups |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `tp-team6-db` | `available` | `postgres` | `17.9` | `db.t4g.micro` | `20` | `gp3` | `true` | `false` | `false` | `ap-northeast-1c` | `1` | `false` | `tp-team6-pg17` |

**ElastiCache クラスター**

| Name | Engine | Version | Type | Nodes | State |
| --- | --- | --- | --- | --- | --- |
| `tp-team6-cache-001` | `valkey` | `8.0.1` | `cache.t4g.micro` | `1` | `available` |

**ElastiCache レプリケーショングループ**

| Name | State | MultiAZ | Failover | AtRest | Transit |
| --- | --- | --- | --- | --- | --- |
| `tp-team6-cache` | `available` | `disabled` | `disabled` | `true` | `true` |

**Cognito ユーザープール**

| Name | Id | State | MFA |
| --- | --- | --- | --- |
| `tp-team6` | `ap-northeast-1_vs71HQ8Lt` | — | — |

**Secrets Manager のメタデータ**

| Name | Rotation | OwningService |
| --- | --- | --- |
| `rds!db-8faf2c52-f3e4-4754-a349-2f7aa8695ed5` | `false` | `rds` |

**CloudFront ディストリビューション（グローバル）**

| Id | Status | Enabled | Domain | OriginCount | Origins | ViewerProtocol |
| --- | --- | --- | --- | --- | --- | --- |
| `E15S6YBJXXUZKZ` | `Deployed` | `true` | `d3b46z8vjceqda.cloudfront.net` | `1` | `tp-team6-1136688930.ap-northeast-1.elb.amazonaws.com` | `redirect-to-https` |

**CloudWatch Logs グループ**

| Name | Retention | Class |
| --- | --- | --- |
| `/tp-team6/api` | `14` | `STANDARD` |
| `/tp-team6/ops-watch` | `14` | `STANDARD` |
| `/tp-team6/web` | `14` | `STANDARD` |
| `/tp-team6/worker` | `14` | `STANDARD` |

**CloudWatch アラーム（メトリクス / 複合）**

| 種別 | Name | State | Actions |
| --- | --- | --- | --- |
| `Metric` | `TargetTracking-service/tp-team6/api-AlarmHigh-babedcd2-9a71-416d-8df3-5dc2ae3c0772` | `OK` | `true` |
| `Metric` | `TargetTracking-service/tp-team6/api-AlarmLow-5d79fe88-3c2c-43a4-a777-271a1bcc9f68` | `ALARM` | `true` |
| `Metric` | `tp-team6-alb-5xx` | `OK` | `true` |
| `Metric` | `tp-team6-api-latency-p95` | `OK` | `true` |
| `Metric` | `tp-team6-api-unhealthy` | `OK` | `true` |
| `Metric` | `tp-team6-db-cpu` | `OK` | `true` |
| `Metric` | `tp-team6-db-storage` | `OK` | `true` |
| `Metric` | `tp-team6-events-age` | `OK` | `true` |
| `Metric` | `tp-team6-events-dlq` | `OK` | `true` |

**SQS キュー**

- `tp-team6-events`、`tp-team6-events-dlq`

**EventBridge Scheduler スケジュール**

| Name | Group | State | Target |
| --- | --- | --- | --- |
| `tp-team6-ops-watch` | `default` | `ENABLED` | `arn:aws:ecs:ap-northeast-1:<team6アカウントID>:cluster/tp-team6-ops-watch` |

**サービスリンクロール以外の IAM ロール**

| Name | Path | MaxSession |
| --- | --- | --- |
| `AWSReservedSSO_AdministratorAccess_c2173eb221a786ab` | `/aws-reserved/sso.amazonaws.com/ap-northeast-1/` | `43200` |
| `OrganizationAccountAccessRole` | `/` | `3600` |
| `tp-team6-ecs-execution` | `/` | `3600` |
| `tp-team6-ecs-task` | `/` | `3600` |
| `tp-team6-ops-watch` | `/` | `3600` |
| `tp-team6-ops-watch-scheduler` | `/` | `3600` |

**タグ API で確認したその他のリソース**

| Arn | TagKeys |
| --- | --- |
| `arn:aws:application-autoscaling:ap-northeast-1:<team6アカウントID>:scalable-target/0ec5343252a07c3749d691bedaf1fe2de451` | `Project`、`ManagedBy`、`Stack` |

### チーム環境の詳細

取得時間（JST） 2026-12-11T09:45:25+09:00 ～ 2026-12-11T09:51:16+09:00。ECS、ALB、SQS、EventBridge Scheduler は東京、CloudFront はグローバル API を照会しました。ECS タスク一覧の希望状態は `RUNNING` です。

#### team1

| ECS クラスター | 状態 | サービス / RUNNING / PENDING | 設定 |
| --- | --- | --- | --- |
| `tp-team1` | `ACTIVE` | 3 / 3 / 0 | `containerInsights=disabled` |

| サービス | 状態 / 起動タイプ | タスク定義 | 希望 / 実行 / 保留 | スケール範囲 | 最低正常 / 上限 | パブリック IP / ECS Exec |
| --- | --- | --- | --- | --- | --- | --- |
| `api` | `ACTIVE` / `FARGATE` | `tp-team1-api:3` | 1 / 1 / 0 | 1～1 | 100 / 200 | `ENABLED` / `False` |
| `web` | `ACTIVE` / `FARGATE` | `tp-team1-web:2` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |
| `worker` | `ACTIVE` / `FARGATE` | `tp-team1-worker:3` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |

| サービス | 作成（JST） | 現在のデプロイ開始 / 更新（JST） | ロールアウト |
| --- | --- | --- | --- |
| `api` | 2026-12-08 16:28:40 | 2026-12-11 07:37:40 / 2026-12-11 07:40:15 | `COMPLETED` |
| `web` | 2026-12-08 16:22:00 | 2026-12-11 07:37:40 / 2026-12-11 07:40:15 | `COMPLETED` |
| `worker` | 2026-12-08 16:28:40 | 2026-12-11 07:37:40 / 2026-12-11 07:41:38 | `COMPLETED` |

| サービス | ターゲットグループ / ポート | ヘルスチェック猶予 (秒) | サーキットブレーカー / ロールバック | サブネット / セキュリティグループ |
| --- | --- | --- | --- | --- |
| `api` | `tp-team1-api:3000` | `60` | `True` / `True` | `subnet-0b3c148d583d540ba`、`subnet-045f05f0c3227b1de` / `sg-01de1dd0ac194bfa2` |
| `web` | `tp-team1-web:8080` | `0` | `True` / `True` | `subnet-0b3c148d583d540ba`、`subnet-045f05f0c3227b1de` / `sg-01de1dd0ac194bfa2` |
| `worker` | — | `0` | `True` / `True` | `subnet-0b3c148d583d540ba`、`subnet-045f05f0c3227b1de` / `sg-01de1dd0ac194bfa2` |

| ECS タスクのグループ | タスク ID | タスク定義 / AZ | 状態 / ヘルス | 開始（JST） | コンテナ / 稼働イメージダイジェスト |
| --- | --- | --- | --- | --- | --- |
| `service:api` | `9dba1c9f942947b192ea38182c389e96` | `tp-team1-api:3` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:17 | `api: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |
| `service:web` | `7831a40d4db4466f949c347fd3bf3eb9` | `tp-team1-web:2` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:18 | `web: sha256:43224d839fad72140af4316355635aa01fde19c17c50e1d0c32c687ef3799acc` |
| `service:worker` | `c5d23f42685f4dcd9c9fd633375e520e` | `tp-team1-worker:3` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:10 | `worker: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |

| タスク定義 | CPU ユニット / メモリ (MiB) | ネットワーク / 実行環境 | 実行ロール / タスクロール |
| --- | --- | --- | --- |
| `tp-team1-api:3` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team1-ecs-execution` / `tp-team1-ecs-task` |
| `tp-team1-web:2` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team1-ecs-execution` / — |
| `tp-team1-worker:3` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team1-ecs-execution` / `tp-team1-ecs-task` |

| タスク定義 / コンテナ | 配備イメージ | コンテナポート | ログドライバー / ロググループ | 環境変数名 / シークレット項目名 |
| --- | --- | --- | --- | --- |
| `tp-team1-api:3` / `api` | `travel-pulse/api:86922bb` | `3000/tcp` | `awslogs` / `/tp-team1/api` | `SQS_QUEUE_URL`、`AWS_REGION`、`PORT`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`MIGRATE_ON_START`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`SEED_ON_START`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |
| `tp-team1-web:2` / `web` | `travel-pulse/web:86922bb` | `8080/tcp` | `awslogs` / `/tp-team1/web` | `API_UPSTREAM` / — |
| `tp-team1-worker:3` / `worker` | `travel-pulse/api:86922bb` | — | `awslogs` / `/tp-team1/worker` | `SQS_QUEUE_URL`、`AWS_REGION`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |

| ALB リスナー | ALB 状態 | プロトコル | 既定アクション |
| --- | --- | --- | --- |
| `tp-team1:80` | `active` | `HTTP` | `fixed-response` → `403` |

| ルールのリスナー | 優先度 | 条件 | アクション |
| --- | --- | --- | --- |
| `tp-team1/80` | `1` | `http-header`、`path-pattern: /api/*` | `forward` → `tp-team1-api` |
| `tp-team1/80` | `2` | `http-header` | `forward` → `tp-team1-web` |
| `tp-team1/80` | `3` | `path-pattern: /api/*`、`source-ip` | `forward` → `tp-team1-api` |
| `tp-team1/80` | `4` | `source-ip` | `forward` → `tp-team1-web` |
| `tp-team1/80` | `5` | `source-ip`、`path-pattern: /api/*` | `forward` → `tp-team1-api` |
| `tp-team1/80` | `6` | `source-ip` | `forward` → `tp-team1-web` |
| `tp-team1/80` | `10` | `path-pattern: /api/*` | `fixed-response` → `403` |

| ターゲットグループ | 接続 | ヘルスチェック | 状態別件数 | 理由 (正常以外) |
| --- | --- | --- | --- | --- |
| `tp-team1-api` | `HTTP 3000` | `/api/health` / 10 秒 / `200` | `healthy` 1 | — |
| `tp-team1-web` | `HTTP 8080` | `/healthz` / 10 秒 / `200` | `healthy` 1 | — |

| CloudFront ID | ステータス / 有効化 | オリジン | オリジン接続 | 最小 TLS / ログ |
| --- | --- | --- | --- | --- |
| `E3N6OSJGZB5QXB` | `Deployed` / `True` | `alb` | `http-only` | `TLSv1` / `False` |

| CloudFront ID | パス | オリジン | Viewer protocol / HTTP メソッド | 関連付け関数 |
| --- | --- | --- | --- | --- |
| `E3N6OSJGZB5QXB` | `既定` | `alb` | `redirect-to-https` / `HEAD`、`DELETE`、`POST`、`GET`、`OPTIONS`、`PUT`、`PATCH` | `viewer-request: tp-team1-edge-auth` |

| CloudFront Function | ステージ | ランタイム | 関連 KVS 数 |
| --- | --- | --- | --- |
| `tp-team1-edge-auth` | `LIVE` | `cloudfront-js-2.0` | 1 |

| SQS キュー | 可視性 / 保持 / Long polling / 遅延 (秒) | 最大メッセージ (バイト) | SQS 管理暗号化 | DLQ / 最大受信回数 |
| --- | --- | --- | --- | --- |
| `tp-team1-events` | `30`、`345600`、`10`、`0` | `262144` | `true` | `tp-team1-events-dlq` / `5` |
| `tp-team1-events-dlq` | `30`、`1209600`、`0`、`0` | `262144` | `true` | — / — |

#### team2

| ECS クラスター | 状態 | サービス / RUNNING / PENDING | 設定 |
| --- | --- | --- | --- |
| `tp-team2` | `ACTIVE` | 3 / 3 / 0 | `containerInsights=disabled` |

| サービス | 状態 / 起動タイプ | タスク定義 | 希望 / 実行 / 保留 | スケール範囲 | 最低正常 / 上限 | パブリック IP / ECS Exec |
| --- | --- | --- | --- | --- | --- | --- |
| `api` | `ACTIVE` / `FARGATE` | `tp-team2-api:7` | 1 / 1 / 0 | 1～1 | 100 / 200 | `ENABLED` / `False` |
| `web` | `ACTIVE` / `FARGATE` | `tp-team2-web:4` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |
| `worker` | `ACTIVE` / `FARGATE` | `tp-team2-worker:7` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |

| サービス | 作成（JST） | 現在のデプロイ開始 / 更新（JST） | ロールアウト |
| --- | --- | --- | --- |
| `api` | 2026-12-06 13:29:21 | 2026-12-11 07:37:42 / 2026-12-11 07:40:23 | `COMPLETED` |
| `web` | 2026-12-06 13:20:25 | 2026-12-11 07:37:42 / 2026-12-11 07:40:14 | `COMPLETED` |
| `worker` | 2026-12-06 13:29:21 | 2026-12-11 07:37:42 / 2026-12-11 07:41:30 | `COMPLETED` |

| サービス | ターゲットグループ / ポート | ヘルスチェック猶予 (秒) | サーキットブレーカー / ロールバック | サブネット / セキュリティグループ |
| --- | --- | --- | --- | --- |
| `api` | `tp-team2-api:3000` | `60` | `True` / `True` | `subnet-0273761ee7ef29101`、`subnet-0a75eda60963cd557` / `sg-0e451c40e67f85591` |
| `web` | `tp-team2-web:8080` | `0` | `True` / `True` | `subnet-0273761ee7ef29101`、`subnet-0a75eda60963cd557` / `sg-0e451c40e67f85591` |
| `worker` | — | `0` | `True` / `True` | `subnet-0273761ee7ef29101`、`subnet-0a75eda60963cd557` / `sg-0e451c40e67f85591` |

| ECS タスクのグループ | タスク ID | タスク定義 / AZ | 状態 / ヘルス | 開始（JST） | コンテナ / 稼働イメージダイジェスト |
| --- | --- | --- | --- | --- | --- |
| `service:api` | `4d993a12bc6c4c4baaea85226addf343` | `tp-team2-api:7` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:36 | `api: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |
| `service:web` | `54504e049d1742a7a9bb1bff86913107` | `tp-team2-web:4` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:30 | `web: sha256:43224d839fad72140af4316355635aa01fde19c17c50e1d0c32c687ef3799acc` |
| `service:worker` | `aaf4fbdbbfa34f6088f367f033399434` | `tp-team2-worker:7` / `ap-northeast-1c` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:20 | `worker: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |

| タスク定義 | CPU ユニット / メモリ (MiB) | ネットワーク / 実行環境 | 実行ロール / タスクロール |
| --- | --- | --- | --- |
| `tp-team2-api:7` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team2-ecs-execution` / `tp-team2-ecs-task` |
| `tp-team2-web:4` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team2-ecs-execution` / — |
| `tp-team2-worker:7` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team2-ecs-execution` / `tp-team2-ecs-task` |

| タスク定義 / コンテナ | 配備イメージ | コンテナポート | ログドライバー / ロググループ | 環境変数名 / シークレット項目名 |
| --- | --- | --- | --- | --- |
| `tp-team2-api:7` / `api` | `travel-pulse/api:86922bb` | `3000/tcp` | `awslogs` / `/tp-team2/api` | `SQS_QUEUE_URL`、`AWS_REGION`、`PORT`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`MIGRATE_ON_START`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`SEED_ON_START`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |
| `tp-team2-web:4` / `web` | `travel-pulse/web:86922bb` | `8080/tcp` | `awslogs` / `/tp-team2/web` | `API_UPSTREAM` / — |
| `tp-team2-worker:7` / `worker` | `travel-pulse/api:86922bb` | — | `awslogs` / `/tp-team2/worker` | `SQS_QUEUE_URL`、`AWS_REGION`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |

| ALB リスナー | ALB 状態 | プロトコル | 既定アクション |
| --- | --- | --- | --- |
| `tp-team2:80` | `active` | `HTTP` | `fixed-response` → `403` |

| ルールのリスナー | 優先度 | 条件 | アクション |
| --- | --- | --- | --- |
| `tp-team2/80` | `1` | `http-header`、`path-pattern: /api/*` | `forward` → `tp-team2-api` |
| `tp-team2/80` | `2` | `http-header` | `forward` → `tp-team2-web` |
| `tp-team2/80` | `3` | `path-pattern: /api/*`、`source-ip` | `forward` → `tp-team2-api` |
| `tp-team2/80` | `4` | `source-ip` | `forward` → `tp-team2-web` |
| `tp-team2/80` | `5` | `source-ip`、`path-pattern: /api/*` | `forward` → `tp-team2-api` |
| `tp-team2/80` | `6` | `source-ip` | `forward` → `tp-team2-web` |
| `tp-team2/80` | `10` | `path-pattern: /api/*` | `fixed-response` → `403` |

| ターゲットグループ | 接続 | ヘルスチェック | 状態別件数 | 理由 (正常以外) |
| --- | --- | --- | --- | --- |
| `tp-team2-api` | `HTTP 3000` | `/api/health` / 10 秒 / `200` | `healthy` 1 | — |
| `tp-team2-web` | `HTTP 8080` | `/healthz` / 10 秒 / `200` | `healthy` 1 | — |

| CloudFront ID | ステータス / 有効化 | オリジン | オリジン接続 | 最小 TLS / ログ |
| --- | --- | --- | --- | --- |
| `E3KHS3VOGEFGW2` | `Deployed` / `True` | `alb` | `http-only` | `TLSv1` / `False` |

| CloudFront ID | パス | オリジン | Viewer protocol / HTTP メソッド | 関連付け関数 |
| --- | --- | --- | --- | --- |
| `E3KHS3VOGEFGW2` | `既定` | `alb` | `redirect-to-https` / `HEAD`、`DELETE`、`POST`、`GET`、`OPTIONS`、`PUT`、`PATCH` | `viewer-request: tp-team2-edge-auth` |

| CloudFront Function | ステージ | ランタイム | 関連 KVS 数 |
| --- | --- | --- | --- |
| `tp-team2-edge-auth` | `LIVE` | `cloudfront-js-2.0` | 1 |

| SQS キュー | 可視性 / 保持 / Long polling / 遅延 (秒) | 最大メッセージ (バイト) | SQS 管理暗号化 | DLQ / 最大受信回数 |
| --- | --- | --- | --- | --- |
| `tp-team2-events` | `30`、`345600`、`10`、`0` | `262144` | `true` | `tp-team2-events-dlq` / `5` |
| `tp-team2-events-dlq` | `30`、`1209600`、`0`、`0` | `262144` | `true` | — / — |

#### team3

| ECS クラスター | 状態 | サービス / RUNNING / PENDING | 設定 |
| --- | --- | --- | --- |
| `tp-team3` | `ACTIVE` | 3 / 3 / 0 | `containerInsights=disabled` |

| サービス | 状態 / 起動タイプ | タスク定義 | 希望 / 実行 / 保留 | スケール範囲 | 最低正常 / 上限 | パブリック IP / ECS Exec |
| --- | --- | --- | --- | --- | --- | --- |
| `api` | `ACTIVE` / `FARGATE` | `tp-team3-api:3` | 1 / 1 / 0 | 1～1 | 100 / 200 | `ENABLED` / `False` |
| `web` | `ACTIVE` / `FARGATE` | `tp-team3-web:2` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |
| `worker` | `ACTIVE` / `FARGATE` | `tp-team3-worker:3` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |

| サービス | 作成（JST） | 現在のデプロイ開始 / 更新（JST） | ロールアウト |
| --- | --- | --- | --- |
| `api` | 2026-12-08 16:28:41 | 2026-12-11 07:37:43 / 2026-12-11 07:40:26 | `COMPLETED` |
| `web` | 2026-12-08 16:22:00 | 2026-12-11 07:37:43 / 2026-12-11 07:40:09 | `COMPLETED` |
| `worker` | 2026-12-08 16:28:41 | 2026-12-11 07:37:43 / 2026-12-11 07:41:39 | `COMPLETED` |

| サービス | ターゲットグループ / ポート | ヘルスチェック猶予 (秒) | サーキットブレーカー / ロールバック | サブネット / セキュリティグループ |
| --- | --- | --- | --- | --- |
| `api` | `tp-team3-api:3000` | `60` | `True` / `True` | `subnet-020415bde7fffebe7`、`subnet-0dd1c2f639cf15af9` / `sg-06ed7eb6c475916a0` |
| `web` | `tp-team3-web:8080` | `0` | `True` / `True` | `subnet-020415bde7fffebe7`、`subnet-0dd1c2f639cf15af9` / `sg-06ed7eb6c475916a0` |
| `worker` | — | `0` | `True` / `True` | `subnet-020415bde7fffebe7`、`subnet-0dd1c2f639cf15af9` / `sg-06ed7eb6c475916a0` |

| ECS タスクのグループ | タスク ID | タスク定義 / AZ | 状態 / ヘルス | 開始（JST） | コンテナ / 稼働イメージダイジェスト |
| --- | --- | --- | --- | --- | --- |
| `service:api` | `b0a2b424c022469498cd1dc715c7980c` | `tp-team3-api:3` / `ap-northeast-1c` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:40 | `api: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |
| `service:web` | `2d2f0c3eacff4471b3f381e9fbd36161` | `tp-team3-web:2` / `ap-northeast-1c` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:23 | `web: sha256:43224d839fad72140af4316355635aa01fde19c17c50e1d0c32c687ef3799acc` |
| `service:worker` | `0b3291e532134f9f84083b2a056be30d` | `tp-team3-worker:3` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:12 | `worker: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |

| タスク定義 | CPU ユニット / メモリ (MiB) | ネットワーク / 実行環境 | 実行ロール / タスクロール |
| --- | --- | --- | --- |
| `tp-team3-api:3` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team3-ecs-execution` / `tp-team3-ecs-task` |
| `tp-team3-web:2` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team3-ecs-execution` / — |
| `tp-team3-worker:3` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team3-ecs-execution` / `tp-team3-ecs-task` |

| タスク定義 / コンテナ | 配備イメージ | コンテナポート | ログドライバー / ロググループ | 環境変数名 / シークレット項目名 |
| --- | --- | --- | --- | --- |
| `tp-team3-api:3` / `api` | `travel-pulse/api:86922bb` | `3000/tcp` | `awslogs` / `/tp-team3/api` | `SQS_QUEUE_URL`、`AWS_REGION`、`PORT`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`MIGRATE_ON_START`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`SEED_ON_START`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |
| `tp-team3-web:2` / `web` | `travel-pulse/web:86922bb` | `8080/tcp` | `awslogs` / `/tp-team3/web` | `API_UPSTREAM` / — |
| `tp-team3-worker:3` / `worker` | `travel-pulse/api:86922bb` | — | `awslogs` / `/tp-team3/worker` | `SQS_QUEUE_URL`、`AWS_REGION`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |

| ALB リスナー | ALB 状態 | プロトコル | 既定アクション |
| --- | --- | --- | --- |
| `tp-team3:80` | `active` | `HTTP` | `fixed-response` → `403` |

| ルールのリスナー | 優先度 | 条件 | アクション |
| --- | --- | --- | --- |
| `tp-team3/80` | `1` | `path-pattern: /api/*`、`http-header` | `forward` → `tp-team3-api` |
| `tp-team3/80` | `2` | `http-header` | `forward` → `tp-team3-web` |
| `tp-team3/80` | `3` | `path-pattern: /api/*`、`source-ip` | `forward` → `tp-team3-api` |
| `tp-team3/80` | `4` | `source-ip` | `forward` → `tp-team3-web` |
| `tp-team3/80` | `5` | `path-pattern: /api/*`、`source-ip` | `forward` → `tp-team3-api` |
| `tp-team3/80` | `6` | `source-ip` | `forward` → `tp-team3-web` |
| `tp-team3/80` | `10` | `path-pattern: /api/*` | `fixed-response` → `403` |

| ターゲットグループ | 接続 | ヘルスチェック | 状態別件数 | 理由 (正常以外) |
| --- | --- | --- | --- | --- |
| `tp-team3-api` | `HTTP 3000` | `/api/health` / 10 秒 / `200` | `healthy` 1 | — |
| `tp-team3-web` | `HTTP 8080` | `/healthz` / 10 秒 / `200` | `healthy` 1 | — |

| CloudFront ID | ステータス / 有効化 | オリジン | オリジン接続 | 最小 TLS / ログ |
| --- | --- | --- | --- | --- |
| `E47NONDKB9U78` | `Deployed` / `True` | `alb` | `http-only` | `TLSv1` / `False` |

| CloudFront ID | パス | オリジン | Viewer protocol / HTTP メソッド | 関連付け関数 |
| --- | --- | --- | --- | --- |
| `E47NONDKB9U78` | `既定` | `alb` | `redirect-to-https` / `HEAD`、`DELETE`、`POST`、`GET`、`OPTIONS`、`PUT`、`PATCH` | `viewer-request: tp-team3-edge-auth` |

| CloudFront Function | ステージ | ランタイム | 関連 KVS 数 |
| --- | --- | --- | --- |
| `tp-team3-edge-auth` | `LIVE` | `cloudfront-js-2.0` | 1 |

| SQS キュー | 可視性 / 保持 / Long polling / 遅延 (秒) | 最大メッセージ (バイト) | SQS 管理暗号化 | DLQ / 最大受信回数 |
| --- | --- | --- | --- | --- |
| `tp-team3-events` | `30`、`345600`、`10`、`0` | `262144` | `true` | `tp-team3-events-dlq` / `5` |
| `tp-team3-events-dlq` | `30`、`1209600`、`0`、`0` | `262144` | `true` | — / — |

#### team4

| ECS クラスター | 状態 | サービス / RUNNING / PENDING | 設定 |
| --- | --- | --- | --- |
| `tp-team4` | `ACTIVE` | 3 / 3 / 0 | `containerInsights=disabled` |

| サービス | 状態 / 起動タイプ | タスク定義 | 希望 / 実行 / 保留 | スケール範囲 | 最低正常 / 上限 | パブリック IP / ECS Exec |
| --- | --- | --- | --- | --- | --- | --- |
| `api` | `ACTIVE` / `FARGATE` | `tp-team4-api:3` | 1 / 1 / 0 | 1～1 | 100 / 200 | `ENABLED` / `False` |
| `web` | `ACTIVE` / `FARGATE` | `tp-team4-web:2` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |
| `worker` | `ACTIVE` / `FARGATE` | `tp-team4-worker:3` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |

| サービス | 作成（JST） | 現在のデプロイ開始 / 更新（JST） | ロールアウト |
| --- | --- | --- | --- |
| `api` | 2026-12-08 16:29:02 | 2026-12-11 07:37:44 / 2026-12-11 07:40:21 | `COMPLETED` |
| `web` | 2026-12-08 16:21:49 | 2026-12-11 07:37:43 / 2026-12-11 07:40:17 | `COMPLETED` |
| `worker` | 2026-12-08 16:29:02 | 2026-12-11 07:37:43 / 2026-12-11 07:41:36 | `COMPLETED` |

| サービス | ターゲットグループ / ポート | ヘルスチェック猶予 (秒) | サーキットブレーカー / ロールバック | サブネット / セキュリティグループ |
| --- | --- | --- | --- | --- |
| `api` | `tp-team4-api:3000` | `60` | `True` / `True` | `subnet-0d697183cc2261b67`、`subnet-08699119112e9c9fe` / `sg-0f3c61db1d3798603` |
| `web` | `tp-team4-web:8080` | `0` | `True` / `True` | `subnet-0d697183cc2261b67`、`subnet-08699119112e9c9fe` / `sg-0f3c61db1d3798603` |
| `worker` | — | `0` | `True` / `True` | `subnet-0d697183cc2261b67`、`subnet-08699119112e9c9fe` / `sg-0f3c61db1d3798603` |

| ECS タスクのグループ | タスク ID | タスク定義 / AZ | 状態 / ヘルス | 開始（JST） | コンテナ / 稼働イメージダイジェスト |
| --- | --- | --- | --- | --- | --- |
| `service:api` | `1bd62858ee7d4219b2fd97c6ad539777` | `tp-team4-api:3` / `ap-northeast-1c` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:31 | `api: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |
| `service:web` | `0e9ff9cf70b045e89f3264beffaa4265` | `tp-team4-web:2` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:18 | `web: sha256:43224d839fad72140af4316355635aa01fde19c17c50e1d0c32c687ef3799acc` |
| `service:worker` | `009ce7d58fff4aaf9a87eb2a17729a36` | `tp-team4-worker:3` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:11 | `worker: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |

| タスク定義 | CPU ユニット / メモリ (MiB) | ネットワーク / 実行環境 | 実行ロール / タスクロール |
| --- | --- | --- | --- |
| `tp-team4-api:3` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team4-ecs-execution` / `tp-team4-ecs-task` |
| `tp-team4-web:2` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team4-ecs-execution` / — |
| `tp-team4-worker:3` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team4-ecs-execution` / `tp-team4-ecs-task` |

| タスク定義 / コンテナ | 配備イメージ | コンテナポート | ログドライバー / ロググループ | 環境変数名 / シークレット項目名 |
| --- | --- | --- | --- | --- |
| `tp-team4-api:3` / `api` | `travel-pulse/api:86922bb` | `3000/tcp` | `awslogs` / `/tp-team4/api` | `SQS_QUEUE_URL`、`AWS_REGION`、`PORT`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`MIGRATE_ON_START`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`SEED_ON_START`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |
| `tp-team4-web:2` / `web` | `travel-pulse/web:86922bb` | `8080/tcp` | `awslogs` / `/tp-team4/web` | `API_UPSTREAM` / — |
| `tp-team4-worker:3` / `worker` | `travel-pulse/api:86922bb` | — | `awslogs` / `/tp-team4/worker` | `SQS_QUEUE_URL`、`AWS_REGION`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |

| ALB リスナー | ALB 状態 | プロトコル | 既定アクション |
| --- | --- | --- | --- |
| `tp-team4:80` | `active` | `HTTP` | `fixed-response` → `403` |

| ルールのリスナー | 優先度 | 条件 | アクション |
| --- | --- | --- | --- |
| `tp-team4/80` | `1` | `http-header`、`path-pattern: /api/*` | `forward` → `tp-team4-api` |
| `tp-team4/80` | `2` | `http-header` | `forward` → `tp-team4-web` |
| `tp-team4/80` | `3` | `source-ip`、`path-pattern: /api/*` | `forward` → `tp-team4-api` |
| `tp-team4/80` | `4` | `source-ip` | `forward` → `tp-team4-web` |
| `tp-team4/80` | `5` | `source-ip`、`path-pattern: /api/*` | `forward` → `tp-team4-api` |
| `tp-team4/80` | `6` | `source-ip` | `forward` → `tp-team4-web` |
| `tp-team4/80` | `10` | `path-pattern: /api/*` | `fixed-response` → `403` |

| ターゲットグループ | 接続 | ヘルスチェック | 状態別件数 | 理由 (正常以外) |
| --- | --- | --- | --- | --- |
| `tp-team4-api` | `HTTP 3000` | `/api/health` / 10 秒 / `200` | `healthy` 1 | — |
| `tp-team4-web` | `HTTP 8080` | `/healthz` / 10 秒 / `200` | `healthy` 1 | — |

| CloudFront ID | ステータス / 有効化 | オリジン | オリジン接続 | 最小 TLS / ログ |
| --- | --- | --- | --- | --- |
| `ECS8FMSRYDMZY` | `Deployed` / `True` | `alb` | `http-only` | `TLSv1` / `False` |

| CloudFront ID | パス | オリジン | Viewer protocol / HTTP メソッド | 関連付け関数 |
| --- | --- | --- | --- | --- |
| `ECS8FMSRYDMZY` | `既定` | `alb` | `redirect-to-https` / `HEAD`、`DELETE`、`POST`、`GET`、`OPTIONS`、`PUT`、`PATCH` | `viewer-request: tp-team4-edge-auth` |

| CloudFront Function | ステージ | ランタイム | 関連 KVS 数 |
| --- | --- | --- | --- |
| `tp-team4-edge-auth` | `LIVE` | `cloudfront-js-2.0` | 1 |

| SQS キュー | 可視性 / 保持 / Long polling / 遅延 (秒) | 最大メッセージ (バイト) | SQS 管理暗号化 | DLQ / 最大受信回数 |
| --- | --- | --- | --- | --- |
| `tp-team4-events` | `30`、`345600`、`10`、`0` | `262144` | `true` | `tp-team4-events-dlq` / `5` |
| `tp-team4-events-dlq` | `30`、`1209600`、`0`、`0` | `262144` | `true` | — / — |

#### team5

| ECS クラスター | 状態 | サービス / RUNNING / PENDING | 設定 |
| --- | --- | --- | --- |
| `tp-team5` | `ACTIVE` | 3 / 3 / 0 | `containerInsights=disabled` |

| サービス | 状態 / 起動タイプ | タスク定義 | 希望 / 実行 / 保留 | スケール範囲 | 最低正常 / 上限 | パブリック IP / ECS Exec |
| --- | --- | --- | --- | --- | --- | --- |
| `api` | `ACTIVE` / `FARGATE` | `tp-team5-api:3` | 1 / 1 / 0 | 1～1 | 100 / 200 | `ENABLED` / `False` |
| `web` | `ACTIVE` / `FARGATE` | `tp-team5-web:2` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |
| `worker` | `ACTIVE` / `FARGATE` | `tp-team5-worker:3` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |

| サービス | 作成（JST） | 現在のデプロイ開始 / 更新（JST） | ロールアウト |
| --- | --- | --- | --- |
| `api` | 2026-12-08 16:39:59 | 2026-12-11 07:37:44 / 2026-12-11 07:40:06 | `COMPLETED` |
| `web` | 2026-12-08 16:21:59 | 2026-12-11 07:37:43 / 2026-12-11 07:40:07 | `COMPLETED` |
| `worker` | 2026-12-08 16:39:59 | 2026-12-11 07:37:44 / 2026-12-11 07:41:44 | `COMPLETED` |

| サービス | ターゲットグループ / ポート | ヘルスチェック猶予 (秒) | サーキットブレーカー / ロールバック | サブネット / セキュリティグループ |
| --- | --- | --- | --- | --- |
| `api` | `tp-team5-api:3000` | `60` | `True` / `True` | `subnet-065b3bc9a27ea14d3`、`subnet-06e87b3e07655fb63` / `sg-0d8e4dae24b4112bd` |
| `web` | `tp-team5-web:8080` | `0` | `True` / `True` | `subnet-065b3bc9a27ea14d3`、`subnet-06e87b3e07655fb63` / `sg-0d8e4dae24b4112bd` |
| `worker` | — | `0` | `True` / `True` | `subnet-065b3bc9a27ea14d3`、`subnet-06e87b3e07655fb63` / `sg-0d8e4dae24b4112bd` |

| ECS タスクのグループ | タスク ID | タスク定義 / AZ | 状態 / ヘルス | 開始（JST） | コンテナ / 稼働イメージダイジェスト |
| --- | --- | --- | --- | --- | --- |
| `service:api` | `1b92efd7cc0f43168859f386ab04c4f9` | `tp-team5-api:3` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:22 | `api: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |
| `service:web` | `d6588bcea2d64bc9b6dd2b11014016c9` | `tp-team5-web:2` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:18 | `web: sha256:43224d839fad72140af4316355635aa01fde19c17c50e1d0c32c687ef3799acc` |
| `service:worker` | `87962d9f95db4000b7c075e3b99959ad` | `tp-team5-worker:3` / `ap-northeast-1a` | `RUNNING` / `UNKNOWN` | 2026-12-11 07:38:20 | `worker: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |

| タスク定義 | CPU ユニット / メモリ (MiB) | ネットワーク / 実行環境 | 実行ロール / タスクロール |
| --- | --- | --- | --- |
| `tp-team5-api:3` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team5-ecs-execution` / `tp-team5-ecs-task` |
| `tp-team5-web:2` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team5-ecs-execution` / — |
| `tp-team5-worker:3` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team5-ecs-execution` / `tp-team5-ecs-task` |

| タスク定義 / コンテナ | 配備イメージ | コンテナポート | ログドライバー / ロググループ | 環境変数名 / シークレット項目名 |
| --- | --- | --- | --- | --- |
| `tp-team5-api:3` / `api` | `travel-pulse/api:86922bb` | `3000/tcp` | `awslogs` / `/tp-team5/api` | `SQS_QUEUE_URL`、`AWS_REGION`、`PORT`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`MIGRATE_ON_START`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`SEED_ON_START`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |
| `tp-team5-web:2` / `web` | `travel-pulse/web:86922bb` | `8080/tcp` | `awslogs` / `/tp-team5/web` | `API_UPSTREAM` / — |
| `tp-team5-worker:3` / `worker` | `travel-pulse/api:86922bb` | — | `awslogs` / `/tp-team5/worker` | `SQS_QUEUE_URL`、`AWS_REGION`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |

| ALB リスナー | ALB 状態 | プロトコル | 既定アクション |
| --- | --- | --- | --- |
| `tp-team5:80` | `active` | `HTTP` | `fixed-response` → `403` |

| ルールのリスナー | 優先度 | 条件 | アクション |
| --- | --- | --- | --- |
| `tp-team5/80` | `1` | `http-header`、`path-pattern: /api/*` | `forward` → `tp-team5-api` |
| `tp-team5/80` | `2` | `http-header` | `forward` → `tp-team5-web` |
| `tp-team5/80` | `3` | `path-pattern: /api/*`、`source-ip` | `forward` → `tp-team5-api` |
| `tp-team5/80` | `4` | `source-ip` | `forward` → `tp-team5-web` |
| `tp-team5/80` | `5` | `source-ip`、`path-pattern: /api/*` | `forward` → `tp-team5-api` |
| `tp-team5/80` | `6` | `source-ip` | `forward` → `tp-team5-web` |
| `tp-team5/80` | `10` | `path-pattern: /api/*` | `fixed-response` → `403` |

| ターゲットグループ | 接続 | ヘルスチェック | 状態別件数 | 理由 (正常以外) |
| --- | --- | --- | --- | --- |
| `tp-team5-api` | `HTTP 3000` | `/api/health` / 10 秒 / `200` | `healthy` 1 | — |
| `tp-team5-web` | `HTTP 8080` | `/healthz` / 10 秒 / `200` | `healthy` 1 | — |

| CloudFront ID | ステータス / 有効化 | オリジン | オリジン接続 | 最小 TLS / ログ |
| --- | --- | --- | --- | --- |
| `E1FUT6UMO9YOBJ` | `Deployed` / `True` | `alb` | `http-only` | `TLSv1` / `False` |

| CloudFront ID | パス | オリジン | Viewer protocol / HTTP メソッド | 関連付け関数 |
| --- | --- | --- | --- | --- |
| `E1FUT6UMO9YOBJ` | `既定` | `alb` | `redirect-to-https` / `HEAD`、`DELETE`、`POST`、`GET`、`OPTIONS`、`PUT`、`PATCH` | `viewer-request: tp-team5-edge-auth` |

| CloudFront Function | ステージ | ランタイム | 関連 KVS 数 |
| --- | --- | --- | --- |
| `tp-team5-edge-auth` | `LIVE` | `cloudfront-js-2.0` | 1 |

| SQS キュー | 可視性 / 保持 / Long polling / 遅延 (秒) | 最大メッセージ (バイト) | SQS 管理暗号化 | DLQ / 最大受信回数 |
| --- | --- | --- | --- | --- |
| `tp-team5-events` | `30`、`345600`、`10`、`0` | `262144` | `true` | `tp-team5-events-dlq` / `5` |
| `tp-team5-events-dlq` | `30`、`1209600`、`0`、`0` | `262144` | `true` | — / — |

#### team6

| ECS クラスター | 状態 | サービス / RUNNING / PENDING | 設定 |
| --- | --- | --- | --- |
| `tp-team6` | `ACTIVE` | 3 / 3 / 0 | `containerInsights=disabled` |
| `tp-team6-ops-watch` | `ACTIVE` | 0 / 0 / 0 | `containerInsights=disabled` |

| サービス | 状態 / 起動タイプ | タスク定義 | 希望 / 実行 / 保留 | スケール範囲 | 最低正常 / 上限 | パブリック IP / ECS Exec |
| --- | --- | --- | --- | --- | --- | --- |
| `api` | `ACTIVE` / `FARGATE` | `tp-team6-api:9` | 1 / 1 / 0 | 1～1 | 100 / 200 | `ENABLED` / `False` |
| `web` | `ACTIVE` / `FARGATE` | `tp-team6-web:8` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |
| `worker` | `ACTIVE` / `FARGATE` | `tp-team6-worker:9` | 1 / 1 / 0 | — | 100 / 200 | `ENABLED` / `False` |

| サービス | 作成（JST） | 現在のデプロイ開始 / 更新（JST） | ロールアウト |
| --- | --- | --- | --- |
| `api` | 2026-12-08 16:39:58 | 2026-12-10 23:20:28 / 2026-12-10 23:32:32 | `COMPLETED` |
| `web` | 2026-12-08 16:21:50 | 2026-12-10 23:20:28 / 2026-12-10 23:22:54 | `COMPLETED` |
| `worker` | 2026-12-08 16:39:58 | 2026-12-10 23:20:28 / 2026-12-10 23:33:43 | `COMPLETED` |

| サービス | ターゲットグループ / ポート | ヘルスチェック猶予 (秒) | サーキットブレーカー / ロールバック | サブネット / セキュリティグループ |
| --- | --- | --- | --- | --- |
| `api` | `tp-team6-api:3000` | `60` | `True` / `True` | `subnet-022b80b0784466565`、`subnet-01bb5a5cc60edff9d` / `sg-0fbce8329503d10dc` |
| `web` | `tp-team6-web:8080` | `0` | `True` / `True` | `subnet-022b80b0784466565`、`subnet-01bb5a5cc60edff9d` / `sg-0fbce8329503d10dc` |
| `worker` | — | `0` | `True` / `True` | `subnet-022b80b0784466565`、`subnet-01bb5a5cc60edff9d` / `sg-0fbce8329503d10dc` |

| ECS タスクのグループ | タスク ID | タスク定義 / AZ | 状態 / ヘルス | 開始（JST） | コンテナ / 稼働イメージダイジェスト |
| --- | --- | --- | --- | --- | --- |
| `service:api` | `45a709aa9d67442b8adbc979c73501c4` | `tp-team6-api:9` / `ap-northeast-1c` | `RUNNING` / `UNKNOWN` | 2026-12-10 23:31:44 | `api: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |
| `service:web` | `431cbc6f0c5b40a287f0ab4ba8c916cf` | `tp-team6-web:8` / `ap-northeast-1c` | `RUNNING` / `UNKNOWN` | 2026-12-10 23:21:07 | `web: sha256:43224d839fad72140af4316355635aa01fde19c17c50e1d0c32c687ef3799acc` |
| `service:worker` | `99d10c978c734cb68eb92aa6eed9ae8f` | `tp-team6-worker:9` / `ap-northeast-1c` | `RUNNING` / `UNKNOWN` | 2026-12-10 23:31:33 | `worker: sha256:0f1c8ebefad6c04c0aca59751786d3e227a19c4bf10215bc486129ea2cadb43b` |

| タスク定義 | CPU ユニット / メモリ (MiB) | ネットワーク / 実行環境 | 実行ロール / タスクロール |
| --- | --- | --- | --- |
| `tp-team6-api:9` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team6-ecs-execution` / `tp-team6-ecs-task` |
| `tp-team6-ops-watch:7` | `1024` / `2048` | `awsvpc` / `X86_64`、`LINUX` | `tp-team6-ecs-execution` / `tp-team6-ops-watch` |
| `tp-team6-web:8` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team6-ecs-execution` / — |
| `tp-team6-worker:9` | `256` / `512` | `awsvpc` / `X86_64`、`LINUX` | `tp-team6-ecs-execution` / `tp-team6-ecs-task` |

| タスク定義 / コンテナ | 配備イメージ | コンテナポート | ログドライバー / ロググループ | 環境変数名 / シークレット項目名 |
| --- | --- | --- | --- | --- |
| `tp-team6-api:9` / `api` | `travel-pulse/api:86922bb` | `3000/tcp` | `awslogs` / `/tp-team6/api` | `SQS_QUEUE_URL`、`AWS_REGION`、`PORT`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`MIGRATE_ON_START`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`SEED_ON_START`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |
| `tp-team6-ops-watch:7` / `watch` | `travel-pulse/watch:86922bb` | — | `awslogs` / `/tp-team6/ops-watch` | `WATCH_API_TG_SUFFIX`、`WATCH_SALE_START`、`WATCH_EDGE_HEADER`、`AWS_REGION`、`WATCH_FREEZE_POOL`、`WATCH_START`、`DB_PORT`、`WATCH_SALE_END`、`DB_USER`、`WATCH_FREEZE`、`DB_NAME`、`WATCH_ENV`、`DB_HOST`、`WATCH_CLUSTER`、`DB_SSL_ROOT_CERT`、`WATCH_LOG_GROUPS`、`WATCH_FREEZE_UNTIL`、`WATCH_FREEZE_FROM`、`WATCH_ALB_DNS`、`WATCH_WRITES`、`WATCH_ALB_SUFFIX`、`WATCH_END`、`WATCH_BUCKET`、`WATCH_TOPIC_ARN` / `DB_PASSWORD` |
| `tp-team6-web:8` / `web` | `travel-pulse/web:86922bb` | `8080/tcp` | `awslogs` / `/tp-team6/web` | `API_UPSTREAM` / — |
| `tp-team6-worker:9` / `worker` | `travel-pulse/api:86922bb` | — | `awslogs` / `/tp-team6/worker` | `SQS_QUEUE_URL`、`AWS_REGION`、`DB_PORT`、`DB_USER`、`PARTNER_PORTAL`、`DB_NAME`、`TRUST_PROXY_HOPS`、`DB_HOST`、`COGNITO_USER_POOL_ID`、`COGNITO_EXTRA_CLIENT_IDS`、`DB_SSL_ROOT_CERT`、`AUTH_MODE`、`NODE_ENV`、`COGNITO_CLIENT_ID`、`REDIS_URL` / `DB_PASSWORD` |

| ALB リスナー | ALB 状態 | プロトコル | 既定アクション |
| --- | --- | --- | --- |
| `tp-team6:80` | `active` | `HTTP` | `fixed-response` → `403` |

| ルールのリスナー | 優先度 | 条件 | アクション |
| --- | --- | --- | --- |
| `tp-team6/80` | `1` | `http-header`、`path-pattern: /api/*` | `forward` → `tp-team6-api` |
| `tp-team6/80` | `2` | `http-header` | `forward` → `tp-team6-web` |
| `tp-team6/80` | `3` | `path-pattern: /api/*`、`source-ip` | `forward` → `tp-team6-api` |
| `tp-team6/80` | `4` | `source-ip` | `forward` → `tp-team6-web` |
| `tp-team6/80` | `5` | `source-ip`、`path-pattern: /api/*` | `forward` → `tp-team6-api` |
| `tp-team6/80` | `6` | `source-ip` | `forward` → `tp-team6-web` |
| `tp-team6/80` | `10` | `path-pattern: /api/*` | `fixed-response` → `403` |

| ターゲットグループ | 接続 | ヘルスチェック | 状態別件数 | 理由 (正常以外) |
| --- | --- | --- | --- | --- |
| `tp-team6-api` | `HTTP 3000` | `/api/health` / 10 秒 / `200` | `healthy` 1 | — |
| `tp-team6-web` | `HTTP 8080` | `/healthz` / 10 秒 / `200` | `healthy` 1 | — |

| CloudFront ID | ステータス / 有効化 | オリジン | オリジン接続 | 最小 TLS / ログ |
| --- | --- | --- | --- | --- |
| `E15S6YBJXXUZKZ` | `Deployed` / `True` | `alb` | `http-only` | `TLSv1` / `False` |

| CloudFront ID | パス | オリジン | Viewer protocol / HTTP メソッド | 関連付け関数 |
| --- | --- | --- | --- | --- |
| `E15S6YBJXXUZKZ` | `既定` | `alb` | `redirect-to-https` / `HEAD`、`DELETE`、`POST`、`GET`、`OPTIONS`、`PUT`、`PATCH` | `viewer-request: tp-team6-edge-auth` |

| CloudFront Function | ステージ | ランタイム | 関連 KVS 数 |
| --- | --- | --- | --- |
| `tp-team6-edge-auth` | `LIVE` | `cloudfront-js-2.0` | 1 |

| Scheduler | 状態 | スケジュール / タイムゾーン | ターゲット | タスク定義 / 数 |
| --- | --- | --- | --- | --- |
| `tp-team6-ops-watch` | `ENABLED` | `rate(5 minutes)` / `Asia/Tokyo` | `arn:aws:ecs:ap-northeast-1:<team6アカウントID>:cluster/tp-team6-ops-watch` | `tp-team6-ops-watch:7` / `1` |

| SQS キュー | 可視性 / 保持 / Long polling / 遅延 (秒) | 最大メッセージ (バイト) | SQS 管理暗号化 | DLQ / 最大受信回数 |
| --- | --- | --- | --- | --- |
| `tp-team6-events` | `30`、`345600`、`10`、`0` | `262144` | `true` | `tp-team6-events-dlq` / `5` |
| `tp-team6-events-dlq` | `30`、`1209600`、`0`、`0` | `262144` | `true` | — / — |

### チーム別アプリケーションネットワーク（東京）

取得時間（JST） `2026-12-11 09:51:16`〜`2026-12-11 09:51:28`。AWS CLI の `ec2 describe-subnets` は各アカウントの東京全体、`describe-route-tables`・`describe-security-groups`・`describe-network-acls` は該当するチームのアプリケーション VPC を対象にしました。

| チーム | アプリ VPC | 東京のサブネット | アプリ VPC のサブネット | ルートテーブル | SG | ネットワーク ACL |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `tp-team1` | `vpc-0f1ba35b9f073c6f8` | 7 件 | 4 件 | 3 件 | 5 件 | 1 件 |
| `tp-team2` | `vpc-0ebbeb1e8acba8a4c` | 7 件 | 4 件 | 3 件 | 5 件 | 1 件 |
| `tp-team3` | `vpc-0bce63d39bcbbda69` | 7 件 | 4 件 | 3 件 | 5 件 | 1 件 |
| `tp-team4` | `vpc-0d50b41b61f3eab9f` | 7 件 | 4 件 | 3 件 | 5 件 | 1 件 |
| `tp-team5` | `vpc-0f45b360386ab992d` | 7 件 | 4 件 | 3 件 | 5 件 | 1 件 |
| `tp-team6` | `vpc-0b9aaaaa8b8260e4e` | 7 件 | 4 件 | 3 件 | 6 件 | 1 件 |

全チームのアプリ VPC に、2 AZ にまたがるパブリックサブネットとプライベートサブネットが各 2 件あります。パブリックルートテーブルはインターネットゲートウェイへの IPv4 既定ルートを持ち、プライベートルートテーブルには VPC 内のローカルルートが登録されています。`tp-team6` では `ops-watch` SG から ALB の TCP 80 とデータ層の TCP 5432 へのインバウンド許可が追加されています。

#### `tp-team1`

- サブネット `tp-team1-private-0`（`subnet-0097992902bbf26af`、`ap-northeast-1a`、`10.11.10.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team1-private-1`（`subnet-0d73215212d5104c1`、`ap-northeast-1c`、`10.11.11.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team1-public-0`（`subnet-0b3c148d583d540ba`、`ap-northeast-1a`、`10.11.0.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team1-public-1`（`subnet-045f05f0c3227b1de`、`ap-northeast-1c`、`10.11.1.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- ルートテーブル `rtb-068b5932d92a6eddd`（`rtb-068b5932d92a6eddd`、メイン） `10.11.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team1-private`（`rtb-045a82004fde00ae0`、関連付け `subnet-0d73215212d5104c1`、`subnet-0097992902bbf26af`） `10.11.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team1-public`（`rtb-00f6dc0cf9ea7db6a`、関連付け `subnet-0b3c148d583d540ba`、`subnet-045f05f0c3227b1de`） `10.11.0.0/16` → `local`（`active`）、`0.0.0.0/0` → `igw-0b78739d70c4783cf`（`active`）
- SG `default`（`sg-0bb637917de87d3b8`） インバウンド 全プロトコル `sg-0bb637917de87d3b8`。アウトバウンド 全プロトコル `0.0.0.0/0`。
- SG `tp-team1-alb`（`sg-08c4b480dcb115fb6`） インバウンド `tcp`/`80` 許可リストの公開 IPv4 /32 6 件（アドレスをマスク）。アウトバウンド 全プロトコル `10.11.0.0/16`。
- SG `tp-team1-alb-edge`（`sg-046b1a2a729780434`） インバウンド `tcp`/`80` `pl-58a04531`。アウトバウンド 0 件。
- SG `tp-team1-app`（`sg-01de1dd0ac194bfa2`） インバウンド `tcp`/`8080` `sg-08c4b480dcb115fb6`、`tcp`/`3000` `sg-08c4b480dcb115fb6`。アウトバウンド 全プロトコル `10.11.0.0/16`、`tcp`/`443` `0.0.0.0/0`。
- SG `tp-team1-data`（`sg-03230ce21a5a03afe`） インバウンド `tcp`/`5432` `sg-01de1dd0ac194bfa2`、`tcp`/`6379` `sg-01de1dd0ac194bfa2`。アウトバウンド 0 件。
- ネットワーク ACL `acl-0d458021fe9e525b2`（既定、関連サブネット `subnet-0b3c148d583d540ba`、`subnet-0d73215212d5104c1`、`subnet-0097992902bbf26af`、`subnet-045f05f0c3227b1de`） インバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。アウトバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。

#### `tp-team2`

- サブネット `tp-team2-private-0`（`subnet-0ea38a130abee37d8`、`ap-northeast-1a`、`10.12.10.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team2-private-1`（`subnet-0e5dcd1831caad3c4`、`ap-northeast-1c`、`10.12.11.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team2-public-0`（`subnet-0273761ee7ef29101`、`ap-northeast-1a`、`10.12.0.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team2-public-1`（`subnet-0a75eda60963cd557`、`ap-northeast-1c`、`10.12.1.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- ルートテーブル `rtb-0e5c204fa5af27d61`（`rtb-0e5c204fa5af27d61`、メイン） `10.12.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team2-private`（`rtb-0d4d2f1dc6013de37`、関連付け `subnet-0ea38a130abee37d8`、`subnet-0e5dcd1831caad3c4`） `10.12.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team2-public`（`rtb-092786056cc5a70d4`、関連付け `subnet-0a75eda60963cd557`、`subnet-0273761ee7ef29101`） `10.12.0.0/16` → `local`（`active`）、`0.0.0.0/0` → `igw-021f6f07cd2e0eb0b`（`active`）
- SG `default`（`sg-0582a6c9556e1683c`） インバウンド 全プロトコル `sg-0582a6c9556e1683c`。アウトバウンド 全プロトコル `0.0.0.0/0`。
- SG `tp-team2-alb`（`sg-0adc3610878e22f88`） インバウンド `tcp`/`80` 許可リストの公開 IPv4 /32 6 件（アドレスをマスク）。アウトバウンド 全プロトコル `10.12.0.0/16`。
- SG `tp-team2-alb-edge`（`sg-01c49a1da442a60b3`） インバウンド `tcp`/`80` `pl-58a04531`。アウトバウンド 0 件。
- SG `tp-team2-app`（`sg-0e451c40e67f85591`） インバウンド `tcp`/`8080` `sg-0adc3610878e22f88`、`tcp`/`3000` `sg-0adc3610878e22f88`。アウトバウンド 全プロトコル `10.12.0.0/16`、`tcp`/`443` `0.0.0.0/0`。
- SG `tp-team2-data`（`sg-050cd8ac449b90f03`） インバウンド `tcp`/`5432` `sg-0e451c40e67f85591`、`tcp`/`6379` `sg-0e451c40e67f85591`。アウトバウンド 0 件。
- ネットワーク ACL `acl-086d217cbcc763c3a`（既定、関連サブネット `subnet-0e5dcd1831caad3c4`、`subnet-0a75eda60963cd557`、`subnet-0273761ee7ef29101`、`subnet-0ea38a130abee37d8`） インバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。アウトバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。

#### `tp-team3`

- サブネット `tp-team3-private-0`（`subnet-0494bc3cc45eb4b9b`、`ap-northeast-1a`、`10.13.10.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team3-private-1`（`subnet-0e458e8906dc7c49d`、`ap-northeast-1c`、`10.13.11.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team3-public-0`（`subnet-020415bde7fffebe7`、`ap-northeast-1a`、`10.13.0.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team3-public-1`（`subnet-0dd1c2f639cf15af9`、`ap-northeast-1c`、`10.13.1.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- ルートテーブル `rtb-06831896b263d3007`（`rtb-06831896b263d3007`、メイン） `10.13.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team3-private`（`rtb-0809b75bd0b796dbd`、関連付け `subnet-0e458e8906dc7c49d`、`subnet-0494bc3cc45eb4b9b`） `10.13.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team3-public`（`rtb-032a5bb41a79840c8`、関連付け `subnet-0dd1c2f639cf15af9`、`subnet-020415bde7fffebe7`） `10.13.0.0/16` → `local`（`active`）、`0.0.0.0/0` → `igw-02fbdd9c6b5cc053c`（`active`）
- SG `default`（`sg-0dbc39cbe56c84568`） インバウンド 全プロトコル `sg-0dbc39cbe56c84568`。アウトバウンド 全プロトコル `0.0.0.0/0`。
- SG `tp-team3-alb`（`sg-0ef1318588d320e31`） インバウンド `tcp`/`80` 許可リストの公開 IPv4 /32 6 件（アドレスをマスク）。アウトバウンド 全プロトコル `10.13.0.0/16`。
- SG `tp-team3-alb-edge`（`sg-0d4f146297f2e6f26`） インバウンド `tcp`/`80` `pl-58a04531`。アウトバウンド 0 件。
- SG `tp-team3-app`（`sg-06ed7eb6c475916a0`） インバウンド `tcp`/`8080` `sg-0ef1318588d320e31`、`tcp`/`3000` `sg-0ef1318588d320e31`。アウトバウンド 全プロトコル `10.13.0.0/16`、`tcp`/`443` `0.0.0.0/0`。
- SG `tp-team3-data`（`sg-0cd7f8b67685a1f25`） インバウンド `tcp`/`5432` `sg-06ed7eb6c475916a0`、`tcp`/`6379` `sg-06ed7eb6c475916a0`。アウトバウンド 0 件。
- ネットワーク ACL `acl-0618633924476ad43`（既定、関連サブネット `subnet-0494bc3cc45eb4b9b`、`subnet-0e458e8906dc7c49d`、`subnet-020415bde7fffebe7`、`subnet-0dd1c2f639cf15af9`） インバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。アウトバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。

#### `tp-team4`

- サブネット `tp-team4-private-0`（`subnet-0048366dd512d1bb9`、`ap-northeast-1a`、`10.14.10.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team4-private-1`（`subnet-062f6c4420319a382`、`ap-northeast-1c`、`10.14.11.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team4-public-0`（`subnet-08699119112e9c9fe`、`ap-northeast-1a`、`10.14.0.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team4-public-1`（`subnet-0d697183cc2261b67`、`ap-northeast-1c`、`10.14.1.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- ルートテーブル `rtb-0e4be1572e5fc31d5`（`rtb-0e4be1572e5fc31d5`、メイン） `10.14.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team4-private`（`rtb-02bae095238818a69`、関連付け `subnet-0048366dd512d1bb9`、`subnet-062f6c4420319a382`） `10.14.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team4-public`（`rtb-048029981caf0bccc`、関連付け `subnet-0d697183cc2261b67`、`subnet-08699119112e9c9fe`） `10.14.0.0/16` → `local`（`active`）、`0.0.0.0/0` → `igw-09c71b992433b4d2a`（`active`）
- SG `default`（`sg-0013273db359ff0be`） インバウンド 全プロトコル `sg-0013273db359ff0be`。アウトバウンド 全プロトコル `0.0.0.0/0`。
- SG `tp-team4-alb`（`sg-0c6dbf27cd2155cc5`） インバウンド `tcp`/`80` 許可リストの公開 IPv4 /32 6 件（アドレスをマスク）。アウトバウンド 全プロトコル `10.14.0.0/16`。
- SG `tp-team4-alb-edge`（`sg-09709565eb99d9814`） インバウンド `tcp`/`80` `pl-58a04531`。アウトバウンド 0 件。
- SG `tp-team4-app`（`sg-0f3c61db1d3798603`） インバウンド `tcp`/`8080` `sg-0c6dbf27cd2155cc5`、`tcp`/`3000` `sg-0c6dbf27cd2155cc5`。アウトバウンド 全プロトコル `10.14.0.0/16`、`tcp`/`443` `0.0.0.0/0`。
- SG `tp-team4-data`（`sg-0e42b439bcec9e062`） インバウンド `tcp`/`5432` `sg-0f3c61db1d3798603`、`tcp`/`6379` `sg-0f3c61db1d3798603`。アウトバウンド 0 件。
- ネットワーク ACL `acl-0c65a621366850637`（既定、関連サブネット `subnet-062f6c4420319a382`、`subnet-0048366dd512d1bb9`、`subnet-08699119112e9c9fe`、`subnet-0d697183cc2261b67`） インバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。アウトバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。

#### `tp-team5`

- サブネット `tp-team5-private-0`（`subnet-0df182ceaadc80915`、`ap-northeast-1a`、`10.15.10.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team5-private-1`（`subnet-0d838288dadb9d36a`、`ap-northeast-1c`、`10.15.11.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team5-public-0`（`subnet-065b3bc9a27ea14d3`、`ap-northeast-1a`、`10.15.0.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team5-public-1`（`subnet-06e87b3e07655fb63`、`ap-northeast-1c`、`10.15.1.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- ルートテーブル `rtb-0c459751dfb409191`（`rtb-0c459751dfb409191`、メイン） `10.15.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team5-private`（`rtb-045b8292f5ee7d244`、関連付け `subnet-0df182ceaadc80915`、`subnet-0d838288dadb9d36a`） `10.15.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team5-public`（`rtb-06b9048ec4f7a72ac`、関連付け `subnet-065b3bc9a27ea14d3`、`subnet-06e87b3e07655fb63`） `10.15.0.0/16` → `local`（`active`）、`0.0.0.0/0` → `igw-04dee93004013f96d`（`active`）
- SG `default`（`sg-0306bc97714b8e46a`） インバウンド 全プロトコル `sg-0306bc97714b8e46a`。アウトバウンド 全プロトコル `0.0.0.0/0`。
- SG `tp-team5-alb`（`sg-0d395eb8c6422e638`） インバウンド `tcp`/`80` 許可リストの公開 IPv4 /32 6 件（アドレスをマスク）。アウトバウンド 全プロトコル `10.15.0.0/16`。
- SG `tp-team5-alb-edge`（`sg-035f23c8b5249d831`） インバウンド `tcp`/`80` `pl-58a04531`。アウトバウンド 0 件。
- SG `tp-team5-app`（`sg-0d8e4dae24b4112bd`） インバウンド `tcp`/`8080` `sg-0d395eb8c6422e638`、`tcp`/`3000` `sg-0d395eb8c6422e638`。アウトバウンド 全プロトコル `10.15.0.0/16`、`tcp`/`443` `0.0.0.0/0`。
- SG `tp-team5-data`（`sg-021f0de372a108ca4`） インバウンド `tcp`/`5432` `sg-0d8e4dae24b4112bd`、`tcp`/`6379` `sg-0d8e4dae24b4112bd`。アウトバウンド 0 件。
- ネットワーク ACL `acl-09cf7e33552507da1`（既定、関連サブネット `subnet-0d838288dadb9d36a`、`subnet-0df182ceaadc80915`、`subnet-06e87b3e07655fb63`、`subnet-065b3bc9a27ea14d3`） インバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。アウトバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。

#### `tp-team6`

- サブネット `tp-team6-private-0`（`subnet-0dd46a5259cb31afa`、`ap-northeast-1a`、`10.16.10.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team6-private-1`（`subnet-0ee959baa468229f1`、`ap-northeast-1c`、`10.16.11.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team6-public-0`（`subnet-022b80b0784466565`、`ap-northeast-1a`、`10.16.0.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- サブネット `tp-team6-public-1`（`subnet-01bb5a5cc60edff9d`、`ap-northeast-1c`、`10.16.1.0/24`、起動時のパブリック IPv4 自動割り当て `false`）
- ルートテーブル `rtb-076433073c7b07f8e`（`rtb-076433073c7b07f8e`、メイン） `10.16.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team6-private`（`rtb-017736ce3cc398d71`、関連付け `subnet-0dd46a5259cb31afa`、`subnet-0ee959baa468229f1`） `10.16.0.0/16` → `local`（`active`）
- ルートテーブル `tp-team6-public`（`rtb-033784490817b24a6`、関連付け `subnet-01bb5a5cc60edff9d`、`subnet-022b80b0784466565`） `10.16.0.0/16` → `local`（`active`）、`0.0.0.0/0` → `igw-05d9f2379d7106b21`（`active`）
- SG `default`（`sg-0e3389c3a50e0b8ea`） インバウンド 全プロトコル `sg-0e3389c3a50e0b8ea`。アウトバウンド 全プロトコル `0.0.0.0/0`。
- SG `tp-team6-alb`（`sg-03b84818e27edc56c`） インバウンド `tcp`/`80` 許可リストの公開 IPv4 /32 6 件（アドレスをマスク）、`sg-02a5ff26594da5e80`。アウトバウンド 全プロトコル `10.16.0.0/16`。
- SG `tp-team6-alb-edge`（`sg-060cf3e2c716b7b25`） インバウンド `tcp`/`80` `pl-58a04531`。アウトバウンド 0 件。
- SG `tp-team6-app`（`sg-0fbce8329503d10dc`） インバウンド `tcp`/`8080` `sg-03b84818e27edc56c`、`tcp`/`3000` `sg-03b84818e27edc56c`。アウトバウンド 全プロトコル `10.16.0.0/16`、`tcp`/`443` `0.0.0.0/0`。
- SG `tp-team6-data`（`sg-00c7e4f9dc04b56d3`） インバウンド `tcp`/`5432` `sg-0fbce8329503d10dc`、`sg-02a5ff26594da5e80`、`tcp`/`6379` `sg-0fbce8329503d10dc`。アウトバウンド 0 件。
- SG `tp-team6-ops-watch`（`sg-02a5ff26594da5e80`） インバウンド 0 件。アウトバウンド 全プロトコル `10.16.0.0/16`、`tcp`/`443` `0.0.0.0/0`。
- ネットワーク ACL `acl-0dc8c0bd98fc12f4e`（既定、関連サブネット `subnet-0dd46a5259cb31afa`、`subnet-022b80b0784466565`、`subnet-0ee959baa468229f1`、`subnet-01bb5a5cc60edff9d`） インバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。アウトバウンド `100` `allow` 全プロトコル `0.0.0.0/0`、`32767` `deny` 全プロトコル `0.0.0.0/0`。

### チーム別の RDS・Cognito・ECS スケーリング設定

#### Amazon RDS（東京）

| チーム | DB・状態 | 作成（JST） | AZ | エンジン・クラス | 容量・性能 | 保護・バックアップ |
| --- | --- | --- | --- | --- | --- | --- |
| team1 | `tp-team1-db` / `available` | 2026-12-08 16:23:30 | `ap-northeast-1a` | `postgres 17.9` / `db.t4g.micro` | gp3 20 GiB、IOPS 3000、スループット 125 MiB/s、上限 — GiB | 暗号化 有効、公開 無効、Multi-AZ 無効、削除保護 無効、保持 1 日 |
| team2 | `tp-team2-db` / `available` | 2026-12-06 13:22:25 | `ap-northeast-1a` | `postgres 17.9` / `db.t4g.micro` | gp3 20 GiB、IOPS 3000、スループット 125 MiB/s、上限 — GiB | 暗号化 有効、公開 無効、Multi-AZ 無効、削除保護 無効、保持 1 日 |
| team3 | `tp-team3-db` / `available` | 2026-12-08 16:23:33 | `ap-northeast-1a` | `postgres 17.9` / `db.t4g.micro` | gp3 20 GiB、IOPS 3000、スループット 125 MiB/s、上限 — GiB | 暗号化 有効、公開 無効、Multi-AZ 無効、削除保護 無効、保持 1 日 |
| team4 | `tp-team4-db` / `available` | 2026-12-08 16:24:01 | `ap-northeast-1a` | `postgres 17.9` / `db.t4g.micro` | gp3 20 GiB、IOPS 3000、スループット 125 MiB/s、上限 — GiB | 暗号化 有効、公開 無効、Multi-AZ 無効、削除保護 無効、保持 1 日 |
| team5 | `tp-team5-db` / `available` | 2026-12-08 16:23:31 | `ap-northeast-1c` | `postgres 17.9` / `db.t4g.micro` | gp3 20 GiB、IOPS 3000、スループット 125 MiB/s、上限 — GiB | 暗号化 有効、公開 無効、Multi-AZ 無効、削除保護 無効、保持 1 日 |
| team6 | `tp-team6-db` / `available` | 2026-12-08 16:23:35 | `ap-northeast-1c` | `postgres 17.9` / `db.t4g.micro` | gp3 20 GiB、IOPS 3000、スループット 125 MiB/s、上限 — GiB | 暗号化 有効、公開 無効、Multi-AZ 無効、削除保護 無効、保持 1 日 |

| チーム | サブネット／パラメータグループ | バックアップ／メンテナンス（UTC） | 追加設定 |
| --- | --- | --- | --- |
| team1 | `tp-team1` / `tp-team1-pg17` | `19:34-20:04` / `wed:13:03-wed:13:33` | 監視間隔 0 秒、Performance Insights 無効、Database Insights `standard`、IAM DB 認証 無効、マイナー自動更新 有効、ログ公開 —、CA `rds-ca-rsa2048-g1` |
| team2 | `tp-team2` / `tp-team2-pg17` | `19:45-20:15` / `sun:13:09-sun:13:39` | 監視間隔 0 秒、Performance Insights 無効、Database Insights `standard`、IAM DB 認証 無効、マイナー自動更新 有効、ログ公開 —、CA `rds-ca-rsa2048-g1` |
| team3 | `tp-team3` / `tp-team3-pg17` | `18:08-18:38` / `sat:14:04-sat:14:34` | 監視間隔 0 秒、Performance Insights 無効、Database Insights `standard`、IAM DB 認証 無効、マイナー自動更新 有効、ログ公開 —、CA `rds-ca-rsa2048-g1` |
| team4 | `tp-team4` / `tp-team4-pg17` | `14:18-14:48` / `wed:15:27-wed:15:57` | 監視間隔 0 秒、Performance Insights 無効、Database Insights `standard`、IAM DB 認証 無効、マイナー自動更新 有効、ログ公開 —、CA `rds-ca-rsa2048-g1` |
| team5 | `tp-team5` / `tp-team5-pg17` | `18:58-19:28` / `mon:14:36-mon:15:06` | 監視間隔 0 秒、Performance Insights 無効、Database Insights `standard`、IAM DB 認証 無効、マイナー自動更新 有効、ログ公開 —、CA `rds-ca-rsa2048-g1` |
| team6 | `tp-team6` / `tp-team6-pg17` | `15:53-16:23` / `sat:13:49-sat:14:19` | 監視間隔 0 秒、Performance Insights 無効、Database Insights `standard`、IAM DB 認証 無効、マイナー自動更新 有効、ログ公開 —、CA `rds-ca-rsa2048-g1` |

#### Amazon Cognito（東京）

| チーム | プール・ティア | 作成（JST） | MFA・削除保護 | パスワードポリシー | アプリクライアント |
| --- | --- | --- | --- | --- | --- |
| team1 | `ap-northeast-1_xfP7phnAy` / `LITE` | 2026-12-08 16:19:21 | `OFF` / `INACTIVE` | 10 文字、大文字、小文字、数字、仮パスワード 3 日 | `tp-team1-ops`（`359fa7g5g3v4846lh8d27h5985`）、`tp-team1-web`（`j0caaf3cckkd3vrfevra8u0ai`） |
| team2 | `ap-northeast-1_uMd6tH4Gy` / `LITE` | 2026-12-06 13:17:48 | `OFF` / `INACTIVE` | 10 文字、大文字、小文字、数字、仮パスワード 3 日 | `tp-team2-web`（`7496hbgh1v6qfmn806ca4mtg09`）、`tp-team2-ops`（`7vcnqo26u92uquqsqnlv41afaa`） |
| team3 | `ap-northeast-1_wgPXTCeGO` / `LITE` | 2026-12-08 16:19:21 | `OFF` / `INACTIVE` | 10 文字、大文字、小文字、数字、仮パスワード 3 日 | `tp-team3-ops`（`256gac3l8sefieusu1pp576rp2`）、`tp-team3-web`（`5rqihm8b19u016ur385empvs3j`） |
| team4 | `ap-northeast-1_ifGyu7NlL` / `LITE` | 2026-12-08 16:19:22 | `OFF` / `INACTIVE` | 10 文字、大文字、小文字、数字、仮パスワード 3 日 | `tp-team4-ops`（`6ctu2u6r53kddv0s11sjuj9blp`）、`tp-team4-web`（`6tp73tvmdtecl4fngqjqt76gd8`） |
| team5 | `ap-northeast-1_lrUa7uJKI` / `LITE` | 2026-12-08 16:19:22 | `OFF` / `INACTIVE` | 10 文字、大文字、小文字、数字、仮パスワード 3 日 | `tp-team5-web`（`3m6m2fk78j6551mo7cnsghtdma`）、`tp-team5-ops`（`3tjro872is9db23c1mnqoigib7`） |
| team6 | `ap-northeast-1_vs71HQ8Lt` / `LITE` | 2026-12-08 16:19:22 | `OFF` / `INACTIVE` | 10 文字、大文字、小文字、数字、仮パスワード 3 日 | `tp-team6-ops`（`1u6g4g92edruqgddqjr01411cd`）、`tp-team6-web`（`6efn4aje97llfasqhvp26b801b`） |

| チーム | 初回認証／復旧 | アカウント作成 | 通知／検証 | Cognito／カスタムドメイン |
| --- | --- | --- | --- | --- |
| team1 | `PASSWORD` / `admin_only` | 管理者のみ | `COGNITO_DEFAULT` / — | — / — |
| team2 | `PASSWORD` / `admin_only` | 管理者のみ | `COGNITO_DEFAULT` / — | — / — |
| team3 | `PASSWORD` / `admin_only` | 管理者のみ | `COGNITO_DEFAULT` / — | — / — |
| team4 | `PASSWORD` / `admin_only` | 管理者のみ | `COGNITO_DEFAULT` / — | — / — |
| team5 | `PASSWORD` / `admin_only` | 管理者のみ | `COGNITO_DEFAULT` / — | — / — |
| team6 | `PASSWORD` / `admin_only` | 管理者のみ | `COGNITO_DEFAULT` / — | — / — |

#### ECS Application Auto Scaling（東京）

| チーム | サービス | ポリシー・方式 | 追跡指標・目標 | 冷却時間（縮小／拡張） |
| --- | --- | --- | --- | --- |
| team1 | `service/tp-team1/api` | `tp-team1-api-cpu` / `TargetTrackingScaling` | `ECSServiceAverageCPUUtilization` / `60.0` | `120` / `30` 秒 |
| team2 | `service/tp-team2/api` | `tp-team2-api-cpu` / `TargetTrackingScaling` | `ECSServiceAverageCPUUtilization` / `60.0` | `120` / `30` 秒 |
| team3 | `service/tp-team3/api` | `tp-team3-api-cpu` / `TargetTrackingScaling` | `ECSServiceAverageCPUUtilization` / `60.0` | `120` / `30` 秒 |
| team4 | `service/tp-team4/api` | `tp-team4-api-cpu` / `TargetTrackingScaling` | `ECSServiceAverageCPUUtilization` / `60.0` | `120` / `30` 秒 |
| team5 | `service/tp-team5/api` | `tp-team5-api-cpu` / `TargetTrackingScaling` | `ECSServiceAverageCPUUtilization` / `60.0` | `120` / `30` 秒 |
| team6 | `service/tp-team6/api` | `tp-team6-api-cpu` / `TargetTrackingScaling` | `ECSServiceAverageCPUUtilization` / `60.0` | `120` / `30` 秒 |

取得元は `rds describe-db-instances`、`cognito-idp describe-user-pool`、`cognito-idp list-user-pool-clients --max-results 60`、`application-autoscaling describe-scaling-policies --service-namespace ecs`。2026-12-11 09:52:56 〜 2026-12-11 09:53:04（JST）に東京で確認し、24 項目中 24 項目を取得しました。

### チームアカウントの東京以外の確認

照会期間は `2026-12-11T09:46:38+09:00` から `2026-12-11T09:49:20+09:00`。各アカウントの有効リージョンを `ec2 describe-regions --all-regions` で取得し、東京以外の有効リージョンをタグ API で照会しました。タグ API の照会は 96 件、うちエラー本文で確認した SCP 拒否は 90 件です。

| リージョン一覧 | team1 | team2 | team3 | team4 | team5 | team6 |
| --- | --- | --- | --- | --- | --- | --- |
| 有効リージョン数（東京を含む） | 17 | 17 | 17 | 17 | 17 | 17 |

| リージョン（タグ API） | team1 | team2 | team3 | team4 | team5 | team6 |
| --- | --- | --- | --- | --- | --- | --- |
| `ap-northeast-2` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `ap-northeast-3` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `ap-south-1` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `ap-southeast-1` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `ap-southeast-2` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `ca-central-1` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `eu-central-1` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `eu-north-1` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `eu-west-1` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `eu-west-2` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `eu-west-3` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `sa-east-1` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `us-east-1` | 3 | 3 | 3 | 3 | 3 | 3 |
| `us-east-2` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `us-west-1` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |
| `us-west-2` | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 | SCP 拒否 |

タグ API の件数は同APIが返したリソースの数です。タグ API の応答範囲外のリソースは個別照会が必要です。

**`us-east-1` のサービス別追加確認**

| 項目 | team1 | team2 | team3 | team4 | team5 | team6 |
| --- | --- | --- | --- | --- | --- | --- |
| ECS クラスター | 0 | 0 | 0 | 0 | 0 | 0 |
| 非デフォルト VPC | 0 | 0 | 0 | 0 | 0 | 0 |
| ECR リポジトリ | 0 | 0 | 0 | 0 | 0 | 0 |
| RDS DB インスタンス | 0 | 0 | 0 | 0 | 0 | 0 |
| SQS キュー | 0 | 0 | 0 | 0 | 0 | 0 |
| Cognito ユーザープール | 0 | 0 | 0 | 0 | 0 | 0 |
| ALB / NLB / GWLB | 0 | 0 | 0 | 0 | 0 | 0 |
| ACM 証明書 | 0 | 0 | 0 | 0 | 0 | 0 |
| CloudFront 用 WAF Web ACL | 0 | 0 | 0 | 0 | 0 | 0 |

| 環境 | タグ API が返したリソース ARN |
| --- | --- |
| `team1` | `arn:aws:cloudfront::<team1アカウントID>:function/tp-team1-edge-auth`、`arn:aws:cloudfront::<team1アカウントID>:key-value-store/6c376958-21e2-44b7-bf76-00d0358a7a5e`、`arn:aws:cloudfront::<team1アカウントID>:distribution/E3N6OSJGZB5QXB` |
| `team2` | `arn:aws:cloudfront::<team2アカウントID>:function/tp-team2-edge-auth`、`arn:aws:cloudfront::<team2アカウントID>:distribution/E3KHS3VOGEFGW2`、`arn:aws:cloudfront::<team2アカウントID>:key-value-store/c14ca74e-9fb2-4cbb-8148-f7c393e7590c` |
| `team3` | `arn:aws:cloudfront::<team3アカウントID>:key-value-store/1f7c28f6-9362-4385-bd7d-75f2b4943837`、`arn:aws:cloudfront::<team3アカウントID>:function/tp-team3-edge-auth`、`arn:aws:cloudfront::<team3アカウントID>:distribution/E47NONDKB9U78` |
| `team4` | `arn:aws:cloudfront::<team4アカウントID>:distribution/ECS8FMSRYDMZY`、`arn:aws:cloudfront::<team4アカウントID>:function/tp-team4-edge-auth`、`arn:aws:cloudfront::<team4アカウントID>:key-value-store/828ce7a6-0767-4294-9f83-5427d049825c` |
| `team5` | `arn:aws:cloudfront::<team5アカウントID>:distribution/E1FUT6UMO9YOBJ`、`arn:aws:cloudfront::<team5アカウントID>:function/tp-team5-edge-auth`、`arn:aws:cloudfront::<team5アカウントID>:key-value-store/5313c3f0-2ed0-463f-9b61-efdf31d67a26` |
| `team6` | `arn:aws:cloudfront::<team6アカウントID>:function/tp-team6-edge-auth`、`arn:aws:cloudfront::<team6アカウントID>:key-value-store/4900f7c1-cc00-4788-8b31-33a8c16d50ff`、`arn:aws:cloudfront::<team6アカウントID>:distribution/E15S6YBJXXUZKZ` |

<a id="collection-notes"></a>

## 取得方法と記載の見方

- CLIのプロファイルを明示し、管理環境は `techcon`、各チームは運営資料に記載のアカウントと既存のSSOセッションを使いました。チームのプロファイル設定は調査用の一時ファイルを使いました。
- 一覧APIは原則としてCLIの自動ページングで取得しました。件数に独自の上限を設けた項目や、APIが特定の状態・履歴だけを対象とする項目は各章に記載しています。 [AWS CLI のページネーション](https://docs.aws.amazon.com/cli/latest/userguide/cli-usage-pagination.html)
- `0 件` は、記載のAPIと呼び出し範囲で正常応答を得た件数です。`SCP 拒否` は Organizations サービスコントロールポリシーによる拒否を応答から確認した項目で、権限不足や照会エラーは該当する表・注記に記載しています。 [AWS EC2 DescribeRegions](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeRegions.html)
- AWSアカウントID、個人識別情報、認証情報をマスクしました。環境変数やシークレットの値、CloudFrontの認証用ヘッダー値とKeyValueStoreの内容、ログ本文、S3オブジェクト本文、アプリケーションDBのデータは収録対象外です。
- チームのAWSリソースは照会時点の状態です。12月11日の予定にはアプリケーションデータの再初期化、疎通、採点、負荷の確認も含まれており、これらの実施記録は未確認です。
