# AWS 設定棚卸し — mc-techcon-2026

| 項目 | 内容 |
| --- | --- |
| 取得日 | 2026-12-09（日本時間） |
| AWS アカウント | `mc-techcon-2026` |
| 認証 | `techcon` プロファイル、IAM Identity Center、`AdministratorAccess` |
| 確認範囲 | 東京 `ap-northeast-1` の詳細、アカウント全体のサービス、有効リージョンの主要リソース |
| 取得方法 | AWS CLI v2.43.5 による設定・稼働メタデータの読み取り |

## 構成の概要

| 構成 | 取得結果 |
| --- | --- |
| アプリケーション | ECS Fargate クラスター `tp-master`。サービス `web`、`api`、`worker` が各 1 タスクを実行 |
| 入口 | インターネット向け Application Load Balancer `tp-master`。`web` と `api` を別々のターゲットグループに接続 |
| ネットワーク | 非デフォルト VPC `tp-master`（`10.0.0.0/16`）、2 AZ にパブリック 2・プライベート 2 サブネット |
| データベース | RDS PostgreSQL 17.9 `tp-master-db`。非公開、暗号化、Single-AZ |
| キャッシュ | ElastiCache for Valkey 8.0.1 `tp-master-cache`。1 ノード |
| メッセージング | SQS `tp-master-events` とデッドレターキュー `tp-master-events-dlq` |
| 認証基盤 | Cognito ユーザープール `tp-master`、アプリクライアント `tp-master-web` |
| コンテナイメージ | ECR `travel-pulse/web` と `travel-pulse/api` |
| ストレージ | S3 `travel-pulse-tfstate-<アカウントID>`。バージョニング、暗号化、バケットのパブリックアクセスブロック有効 |
| 監視 | CloudWatch Logs 3 ロググループ、CloudWatch メトリクスアラーム 9 件 |

~~~mermaid
flowchart LR
    ALB["ALB tp-master · HTTP 80"] -->|"既定ルール"| TGWeb["tp-master-web · HTTP 8080"]
    ALB -->|"/api/*"| TGApi["tp-master-api · HTTP 3000"]
    TGWeb --> Web["ECS web"]
    TGApi --> Api["ECS api"]
    Worker["ECS worker"]
~~~

## PowerShell の AWS CLI・SSO

| 項目 | 取得値 |
| --- | --- |
| AWS CLI | `2.43.5` |
| プロファイル | `techcon` |
| SSO セッション | `techcon`（自動更新対応の `sso-session` 形式） |
| IAM ロール | `AdministratorAccess` |
| SSO 開始 URL | `https://d-95679deabe.awsapps.com/start` |
| SSO リージョン／既定の AWS リージョン | `ap-northeast-1` |
| スコープ | `sso:account:access` |
| 既定の出力形式 | `json` |
| 実行元の `AWS_PROFILE` | 未設定。取得コマンドごとに `--profile techcon` を指定 |

`aws sts get-caller-identity` で、設定済みアカウントの `AdministratorAccess` ロールであることを確認しました。IAM Identity Center のユーザー対話型セッションの現在値（7 日間かどうかを含む）は未確認です。[AWS CLI の SSO 設定](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sso.html) · [IAM Identity Center の対話型セッション](https://docs.aws.amazon.com/singlesignon/latest/userguide/user-interactive-sessions.html)

本文の `0 件` は記載した API と対象範囲で確認した件数です。AWS アカウント ID と個人を識別する値は伏せ、シークレットや環境変数の値、ログ本文、S3 オブジェクトの内容は収録対象外としました。

## コンテナ・コンピューティング（東京）

### Amazon ECS と Fargate

- `tp-master` クラスターは `ACTIVE`。サービス 3 件、実行中タスク 3 件、保留 0 件、登録済み EC2 コンテナインスタンス 0 件。実行中タスクはすべて Fargate。
- Container Insights は `disabled`。クラスターのキャパシティープロバイダー関連付けと既定戦略はいずれも 0 件。アカウントのプロバイダー一覧は `FARGATE`、`FARGATE_SPOT`。
- クラスターのタグキーは `Project`、`ManagedBy`、`Stack`。

| サービス | 状態 | タスク定義 | 希望 / 実行 / 保留 | ターゲットグループ | ELB 健全性チェック猶予 |
| --- | --- | --- | --- | --- | --- |
| `web` | `ACTIVE` | `tp-master-web:13` | 1 / 1 / 0 | `tp-master-web` → `web:8080` | 0 秒 |
| `api` | `ACTIVE` | `tp-master-api:13` | 1 / 1 / 0 | `tp-master-api` → `api:3000` | 60 秒 |
| `worker` | `ACTIVE` | `tp-master-worker:13` | 1 / 1 / 0 | — | — |

全サービス共通の構成

- スケジューリングは `REPLICA`、デプロイコントローラーは `ECS`、方式は `ROLLING`。最小正常割合 100%、上限 200%、サーキットブレーカーとロールバックは有効。プライマリーデプロイは 3 件とも `COMPLETED`。 [ECS ローリングデプロイ](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-ecs.html)
- 起動タイプ `FARGATE`、プラットフォーム指定 `LATEST`、稼働時の Linux プラットフォーム `1.4.0`。サブネット `subnet-0c614548a15731b24`、`subnet-059ec53adbaa159f9`、セキュリティグループ `sg-08bdd629705112c2b`、パブリック IP 割り当て `ENABLED`。
- AZ の再分散は `ENABLED`、ECS Exec と ECS マネージドタグは無効、タグの伝播は `NONE`。Service Connect とサービスレジストリの設定は API 応答に存在しない。

#### 稼働中タスク

ECS タスクの `Health` は 3 件とも `UNKNOWN`。スケールイン保護は 3 件とも無効。

| サービス | タスク ID | AZ | プライベート IPv4 | ENI | 開始（JST） |
| --- | --- | --- | --- | --- | --- |
| `web` | `87980a94addc42d898660278fa378a64` | `ap-northeast-1c` | `10.0.1.99` | `eni-0717080efe3a2e959` | 2026-12-07 17:58:27 |
| `api` | `712ff18f4bee4ec1ad636bed128ef75e` | `ap-northeast-1a` | `10.0.0.35` | `eni-03adc4be3823a02fd` | 2026-12-07 17:58:30 |
| `worker` | `124ff9635d084c2ba8f8cf2d9e8639b8` | `ap-northeast-1a` | `10.0.0.180` | `eni-012e4dedd3e7f2536` | 2026-12-07 17:58:07 |

#### タスク定義とコンテナ設定

全 3 定義は `ACTIVE`。Linux `X86_64`、`awsvpc`、256 CPU ユニット（0.25 vCPU）、512 MiB。実行中タスクのエフェメラルストレージは各 20 GiB。各定義は必須コンテナ 1 個で、ボリューム、マウント、コンテナ内ヘルスチェック、環境ファイルの設定はない。

| コンテナ | デプロイ中のイメージ | コンテナポート | CloudWatch Logs グループ / ストリーム接頭辞 | タスクロール |
| --- | --- | --- | --- | --- |
| `web` | `travel-pulse/web:a9a4445` | `8080/tcp` | `/tp-master/web` / `web` | — |
| `api` | `travel-pulse/api:a9a4445` | `3000/tcp` | `/tp-master/api` / `api` | `tp-master-ecs-task` |
| `worker` | `travel-pulse/api:a9a4445` | — | `/tp-master/worker` / `worker` | `tp-master-ecs-task` |

実行ロールは `tp-master-ecs-execution`。ドライバーは `awslogs`、ログリージョンは `ap-northeast-1`。環境変数とシークレットは項目名を記載。

| コンテナ | 環境変数名 | シークレットの環境変数名 |
| --- | --- | --- |
| `web` | `API_UPSTREAM` | — |
| `api` | `AUTH_MODE`、`AWS_REGION`、`COGNITO_CLIENT_ID`、`COGNITO_USER_POOL_ID`、`DB_HOST`、`DB_NAME`、`DB_PORT`、`DB_SSL_ROOT_CERT`、`DB_USER`、`MIGRATE_ON_START`、`NODE_ENV`、`PARTNER_PORTAL`、`PORT`、`REDIS_URL`、`SEED_ON_START`、`SQS_QUEUE_URL`、`TRUST_PROXY_HOPS` | `DB_PASSWORD` |
| `worker` | `AUTH_MODE`、`AWS_REGION`、`COGNITO_CLIENT_ID`、`COGNITO_USER_POOL_ID`、`DB_HOST`、`DB_NAME`、`DB_PORT`、`DB_SSL_ROOT_CERT`、`DB_USER`、`NODE_ENV`、`PARTNER_PORTAL`、`REDIS_URL`、`SQS_QUEUE_URL`、`TRUST_PROXY_HOPS` | `DB_PASSWORD` |

稼働中のイメージダイジェスト

- `web` `sha256:38377179c5e5768dcf9f4d29ae22b6d924ff4f66a262593d4651461d68001875`
- `api` と `worker` `sha256:8571c84035c9ab66a55800970fc9c5d62f89ede5eda67af37aa507cca328101c`

タスク定義一覧は ACTIVE 3 件、INACTIVE 108 リビジョン。INACTIVE の系列別件数は `tp-master` 36 件、`tp-team1` 39 件、`tp-team2` 12 件、`tp-team3` 6 件、`tp-team4` 6 件、`tp-team5` 6 件、`tp-team6` 3 件。

#### Application Auto Scaling

| サービス | 希望タスク数の範囲 | ポリシー | 追跡目標 | 縮小 / 拡大のクールダウン |
| --- | --- | --- | --- | --- |
| `api` | 1～4 | `tp-master-api-cpu` | `ECSServiceAverageCPUUtilization` 60% | 120 秒 / 30 秒 |

動的スケーリングの縮小・拡大とスケジュールスケーリングはいずれも停止されていない。登録済みスケジュールアクションは 0 件。

#### 呼び出し元に適用される ECS アカウント設定

| 値 / 種別 | 設定 |
| --- | --- |
| `disabled / user` | `awsvpcTrunking`、`containerInsights`、`fargateEventWindows` |
| `enabled / user` | `containerInstanceLongArnFormat`、`containerLongArnFormat`、`dualStackIPv6`、`fargateVCPULimit`、`serviceLongArnFormat`、`taskLongArnFormat` |
| `non-blocking / user` | `defaultLogDriverMode` |
| `7 / user` | `fargateTaskRetirementWaitPeriod` |
| `disabled / aws_managed` | `guardDutyActivate` |
| `on / user` | `tagResourceAuthorization` |

### Amazon ECR（プライベート）

| リポジトリ | タグ設定 | プッシュ時スキャン | 暗号化 | イメージ項目 / タグ付き | 作成（JST） |
| --- | --- | --- | --- | --- | --- |
| `travel-pulse/web` | `IMMUTABLE` | 有効 | `AES256` | 29 / 10 | 2026-11-27 11:29:09 |
| `travel-pulse/api` | `IMMUTABLE` | 有効 | `AES256` | 29 / 10 | 2026-11-27 11:29:09 |

- スキャン種別は `BASIC`。レジストリのスキャンルール 0 件、レプリケーション 0 件、プルスルーキャッシュ 0 件。レジストリポリシーは未設定（`RegistryPolicyNotFoundException`）。
- 両リポジトリのライフサイクルはタグの有無を問わず、直近 200 イメージを保持する `imageCountMoreThan` / `expire` ルールを設定。 [ECR ライフサイクルポリシー](https://docs.aws.amazon.com/AmazonECR/latest/userguide/lifecycle_policy_parameters.html)
- 両リポジトリの `TeamExecutionRolesPullOnly` ポリシーは 6 アカウントを対象に、`aws:PrincipalArn` で各チームの ECS 実行ロール（`tp-team1-ecs-execution` ～ `tp-team6-ecs-execution`）を指定し、`ecr:BatchGetImage`、`ecr:GetDownloadUrlForLayer`、`ecr:BatchCheckLayerAvailability` を許可。

#### タグ付きイメージ一覧

取得時点のタグ付きマニフェスト。`a9a4445` は稼働中のデプロイに対応。

| リポジトリ | タグ | プッシュ（JST） | サイズ（MiB） | ダイジェスト |
| --- | --- | --- | --- | --- |
| `travel-pulse/web` | `p-team6-29e9fef` | 2026-12-09 00:46:08 | 46.7 | `sha256:6e85efd22af004d6257e1aced298ca0aaa928bda11cb5d6ff7949d069fb42110` |
| `travel-pulse/web` | `a9a4445` | 2026-12-07 15:11:02 | 46.7 | `sha256:38377179c5e5768dcf9f4d29ae22b6d924ff4f66a262593d4651461d68001875` |
| `travel-pulse/web` | `712e0e1` | 2026-12-07 13:54:29 | 46.7 | `sha256:8c11f4472e92b86444a6edcab9eff432ba2555853effbb2781406493e51126ec` |
| `travel-pulse/web` | `ff61131` | 2026-12-04 18:28:48 | 46.7 | `sha256:0fbbc87126259ff9c118c4d56a5333deb3889d453babfc83dadc67c8926ec0e3` |
| `travel-pulse/web` | `7d9ea3c` | 2026-12-04 15:12:21 | 46.7 | `sha256:b5ad9d7e1f021cdf593c9c0a276740ff12c50ac2a3280f341579b406f9468001` |
| `travel-pulse/web` | `a182317` | 2026-11-30 17:03:18 | 46.7 | `sha256:3d01afebbda8d1e77a4120d4d2c147cb3cefeda594b469964fe73ab9f9572471` |
| `travel-pulse/web` | `4dc1725` | 2026-11-30 16:00:45 | 46.7 | `sha256:450206782d991d0cf04a3b0433463745e4ea1b606400071cee9578b380a9413b` |
| `travel-pulse/web` | `06a6f2f` | 2026-11-27 14:09:33 | 22.1 | `sha256:0e6b4161d8e31691607bb84d177e6a526e4805fca4e7d2ae022e4caae02bc863` |
| `travel-pulse/web` | `679962d` | 2026-11-27 11:55:25 | 22.1 | `sha256:4de6c5d884cb7676f9b872888428d4d50a746edb9c69af334641e51a92e8896d` |
| `travel-pulse/web` | `f7f83bc` | 2026-11-27 11:30:00 | 22.1 | `sha256:46310856c91b24178296a71fd796761a71132128f48aae977516c773471137d0` |
| `travel-pulse/api` | `p-team6-29e9fef` | 2026-12-09 00:46:02 | 81.2 | `sha256:eb266a9f82d6ecc8576e2946354d8c111f4916a764962fb98e7f3c4c1fa21795` |
| `travel-pulse/api` | `a9a4445` | 2026-12-07 15:10:52 | 81.2 | `sha256:8571c84035c9ab66a55800970fc9c5d62f89ede5eda67af37aa507cca328101c` |
| `travel-pulse/api` | `712e0e1` | 2026-12-07 13:54:19 | 81.2 | `sha256:f4105e9f602acc5a99e2503cdbb360e6012f904f20b412676c2e28953596f851` |
| `travel-pulse/api` | `ff61131` | 2026-12-04 18:28:42 | 81.2 | `sha256:6b4c31b81a46ab82b50491e18ebfc289d85dd4997cfd68543fd14179e0c6a950` |
| `travel-pulse/api` | `7d9ea3c` | 2026-12-04 15:12:13 | 81.2 | `sha256:55a6569b7a102b91aecaa5fd44262cfdfadf12ae06d1b454e2ed738dfa0c317d` |
| `travel-pulse/api` | `a182317` | 2026-11-30 17:03:08 | 81.0 | `sha256:c8eb45073d4f85286839845e6294a2da97bbbe6161487444dccc171cfa7f79b5` |
| `travel-pulse/api` | `4dc1725` | 2026-11-30 16:00:30 | 81.0 | `sha256:885e61a1409cfb1fa24ff00b9f50944defa30e819d141910ff120ccff51328e3` |
| `travel-pulse/api` | `06a6f2f` | 2026-11-27 14:09:29 | 81.0 | `sha256:e5b366090ca274f167e28f48352348998134e8c6e5f78e1aa5a566977b1e9c0b` |
| `travel-pulse/api` | `679962d` | 2026-11-27 11:55:21 | 80.9 | `sha256:1e1d6dc03edad530fbb15f7d46355ec47f972818757b922e82534a8ac19202c1` |
| `travel-pulse/api` | `f7f83bc` | 2026-11-27 11:29:57 | 80.9 | `sha256:34d121e4ebceeb92e100e8eda5f0b2bf048f2c92e1ace32681def21f64c1468d` |

### EC2・EBS・その他の実行基盤（東京）

| 確認したリソース | 件数 |
| --- | --- |
| EC2 インスタンス | 0 |
| 自己所有 AMI | 0 |
| EBS ボリューム | 0 |
| 自己所有 EBS スナップショット | 0 |
| EC2 起動テンプレート | 0 |
| EC2 Auto Scaling グループ / 起動設定 | 0 / 0 |
| Lambda 関数 | 0 |
| EKS クラスター | 0 |
| AWS Batch コンピューティング環境 / キュー / 有効なジョブ定義 | 0 / 0 / 0 |
| Elastic Beanstalk アプリケーション | 0 |
| App Runner サービス | 0 |

- EBS のデフォルト暗号化は 無効。EC2 のインスタンスメタデータ既定設定 API が返したフィールドは `ManagedBy = account`。

## ネットワークとロードバランサー（東京）

### VPC とサブネット

| VPC | ID | IPv4 CIDR | 状態 | DNS 解決・ホスト名 | アドレス使用率メトリクス |
| --- | --- | --- | --- | --- | --- |
| `tp-master` | `vpc-066e8ecfd11e1488d` | `10.0.0.0/16` | `available` | 有効・有効 | 無効 |
| デフォルト | `vpc-0c4a460451fa1f48d` | `172.31.0.0/16` | `available` | 有効・有効 | 無効 |

VPC 2 件とも IPv6 CIDR の割り当てはありません。インスタンステナンシーは `default` です。DHCP オプションは共通の `dopt-0d18582ac5aa75a48` で、ドメインは `ap-northeast-1.compute.internal`、DNS サーバーは `AmazonProvidedDNS` です。

| VPC | サブネット | ID | AZ | IPv4 CIDR | 空き IPv4 | パブリック IPv4 自動割り当て |
| --- | --- | --- | --- | --- | --- | --- |
| tp-master | `tp-master-public-1` | `subnet-0c614548a15731b24` | `ap-northeast-1c` | `10.0.1.0/24` | 249 | 無効 |
| tp-master | `tp-master-public-0` | `subnet-059ec53adbaa159f9` | `ap-northeast-1a` | `10.0.0.0/24` | 248 | 無効 |
| tp-master | `tp-master-private-1` | `subnet-095ae236b976fbaf8` | `ap-northeast-1c` | `10.0.11.0/24` | 250 | 無効 |
| tp-master | `tp-master-private-0` | `subnet-0b28faaa6efacf11a` | `ap-northeast-1a` | `10.0.10.0/24` | 250 | 無効 |
| デフォルト VPC | — | `subnet-03cf1e3b30b463c21` | `ap-northeast-1a` | `172.31.32.0/20` | 4091 | 有効 |
| デフォルト VPC | — | `subnet-04b5c48d1ce8b82a5` | `ap-northeast-1c` | `172.31.0.0/20` | 4091 | 有効 |
| デフォルト VPC | — | `subnet-06d6e4686928d58cf` | `ap-northeast-1d` | `172.31.16.0/20` | 4091 | 有効 |

### ルートテーブルとゲートウェイ

| VPC | ルートテーブル | 関連付け | ルート |
| --- | --- | --- | --- |
| tp-master | `rtb-0798cb1036416cea9` `tp-master-public` | `tp-master-public-1` `subnet-0c614548a15731b24`<br>`tp-master-public-0` `subnet-059ec53adbaa159f9` | `10.0.0.0/16` → `local`（`active`）<br>`0.0.0.0/0` → `igw-098ed81ab79d5ad04`（`active`） |
| tp-master | `rtb-0070f134abb7063bf` `tp-master-private` | `tp-master-private-1` `subnet-095ae236b976fbaf8`<br>`tp-master-private-0` `subnet-0b28faaa6efacf11a` | `10.0.0.0/16` → `local`（`active`） |
| tp-master | `rtb-0190e4e05863297e7` | メイン（明示的サブネット関連付けなし） | `10.0.0.0/16` → `local`（`active`） |
| デフォルト VPC | `rtb-0e8f801bd46d5ea46` | メイン（明示的サブネット関連付けなし） | `172.31.0.0/16` → `local`（`active`）<br>`0.0.0.0/0` → `igw-0118afe388a113eaf`（`active`） |

Internet Gateway は `tp-master` 用の `igw-098ed81ab79d5ad04` とデフォルト VPC 用の `igw-0118afe388a113eaf` の 2 件です。`tp-master` のプライベートサブネット用ルートテーブルには VPC 内の `local` ルートが設定されています。

### セキュリティグループとネットワーク ACL

| グループ | ID | 方向 | プロトコル / ポート | 送信元または送信先 |
| --- | --- | --- | --- | --- |
| `default`（tp-master） | `sg-07678d7ae0e823bb3` | 受信 | 全プロトコル | `default` `sg-07678d7ae0e823bb3` |
| `default`（tp-master） | `sg-07678d7ae0e823bb3` | 送信 | 全プロトコル | `0.0.0.0/0` |
| `tp-master-alb` | `sg-0fc1a3037096277bb` | 受信 | `tcp` / `80` | `217.178.133.165/32`<br>`153.240.45.22/32`<br>`133.130.171.25/32`<br>`217.178.162.127/32`<br>`210.170.180.101/32`<br>`202.32.215.122/32` |
| `tp-master-alb` | `sg-0fc1a3037096277bb` | 送信 | 全プロトコル | `10.0.0.0/16` |
| `tp-master-app` | `sg-08bdd629705112c2b` | 受信 | `tcp` / `8080` | `tp-master-alb` `sg-0fc1a3037096277bb` |
| `tp-master-app` | `sg-08bdd629705112c2b` | 受信 | `tcp` / `3000` | `tp-master-alb` `sg-0fc1a3037096277bb` |
| `tp-master-app` | `sg-08bdd629705112c2b` | 送信 | 全プロトコル | `10.0.0.0/16` |
| `tp-master-app` | `sg-08bdd629705112c2b` | 送信 | `tcp` / `443` | `0.0.0.0/0` |
| `tp-master-data` | `sg-0ec93a738ba66d22f` | 受信 | `tcp` / `5432` | `tp-master-app` `sg-08bdd629705112c2b` |
| `tp-master-data` | `sg-0ec93a738ba66d22f` | 受信 | `tcp` / `6379` | `tp-master-app` `sg-08bdd629705112c2b` |
| `tp-master-data` | `sg-0ec93a738ba66d22f` | 送信 | ルールなし | — |
| `default`（デフォルト VPC） | `sg-0e7faa27df2e7fef8` | 受信 | 全プロトコル | `default` `sg-0e7faa27df2e7fef8` |
| `default`（デフォルト VPC） | `sg-0e7faa27df2e7fef8` | 送信 | 全プロトコル | `0.0.0.0/0` |

ネットワーク ACL は `tp-master` の `acl-004c8a0dff4d8668e`（関連付け 4 サブネット）とデフォルト VPC の `acl-06519dad90ae17d99`（3 サブネット）の 2 件です。どちらもデフォルト ACL で、受信・送信それぞれ IPv4 全プロトコルのルール `100` が `0.0.0.0/0` を `allow`、ルール `32767` が `0.0.0.0/0` を `deny` に設定しています。VPC Block Public Access は `off`（`default-state`）です。

### Elastic IP とネットワークインターフェイス

| Elastic IP | Allocation ID | Association ID | 関連付け先 ENI |
| --- | --- | --- | --- |
| `13.159.109.168` | `eipalloc-0af612df6926174e8` | `eipassoc-03ada78399ab24560` | `eni-0cb53497928c7758d` |
| `57.182.123.87` | `eipalloc-07136c3aae2d91f52` | `eipassoc-03b09078683588f33` | `eni-0ae948e83eb6ba38d` |

`tp-master` VPC の ENI は 7 件で、すべて `in-use` かつ AWS サービス管理です。

| ENI | AZ | サブネット | プライベート IPv4 | パブリック IPv4 | SG |
| --- | --- | --- | --- | --- | --- |
| `eni-012e4dedd3e7f2536` | `ap-northeast-1a` | `tp-master-public-0` `subnet-059ec53adbaa159f9` | `10.0.0.180` | `18.183.134.147` | `tp-master-app` `sg-08bdd629705112c2b` |
| `eni-03adc4be3823a02fd` | `ap-northeast-1a` | `tp-master-public-0` `subnet-059ec53adbaa159f9` | `10.0.0.35` | `52.194.205.172` | `tp-master-app` `sg-08bdd629705112c2b` |
| `eni-0ae948e83eb6ba38d` | `ap-northeast-1a` | `tp-master-public-0` `subnet-059ec53adbaa159f9` | `10.0.0.79` | `57.182.123.87` | `tp-master-alb` `sg-0fc1a3037096277bb` |
| `eni-0a574a49c5d3e4e08` | `ap-northeast-1a` | `tp-master-private-0` `subnet-0b28faaa6efacf11a` | `10.0.10.242` | — | `tp-master-data` `sg-0ec93a738ba66d22f` |
| `eni-0ed9045e4bfdafbed` | `ap-northeast-1c` | `tp-master-private-1` `subnet-095ae236b976fbaf8` | `10.0.11.4` | — | `tp-master-data` `sg-0ec93a738ba66d22f` |
| `eni-0cb53497928c7758d` | `ap-northeast-1c` | `tp-master-public-1` `subnet-0c614548a15731b24` | `10.0.1.233` | `13.159.109.168` | `tp-master-alb` `sg-0fc1a3037096277bb` |
| `eni-0717080efe3a2e959` | `ap-northeast-1c` | `tp-master-public-1` `subnet-0c614548a15731b24` | `10.0.1.99` | `54.238.239.82` | `tp-master-app` `sg-08bdd629705112c2b` |

### Application Load Balancer

- `tp-master`（`application`、`internet-facing`、`ipv4`、状態 `active`）。作成日時は 2026/12/04 13:52:32 JST。
- ARN は `arn:aws:elasticloadbalancing:ap-northeast-1:<AWSアカウントID>:loadbalancer/app/tp-master/c19532e269223007`。DNS 名は `tp-master-1448342499.ap-northeast-1.elb.amazonaws.com`。
- AZ とサブネットは `ap-northeast-1a` の `tp-master-public-0` `subnet-059ec53adbaa159f9`、`ap-northeast-1c` の `tp-master-public-1` `subnet-0c614548a15731b24`。セキュリティグループは `tp-master-alb` `sg-0fc1a3037096277bb`。
- リスナーは `HTTP` `80` の 1 件。リスナー ARN は `arn:aws:elasticloadbalancing:ap-northeast-1:<AWSアカウントID>:listener/app/tp-master/c19532e269223007/0d9991fe8a56a3c8`。
- リスナールールは優先度 `10` の `/api/*` が `tp-master-api`、デフォルトが `tp-master-web` に転送。両方とも重み 1。

| ターゲットグループ | プロトコル / ポート | タイプ | ヘルスチェック | 登録ターゲット |
| --- | --- | --- | --- | --- |
| `tp-master-api` | `HTTP` / `3000`（`HTTP1`） | `ip` | `/api/health`（`HTTP` / `traffic-port`、成功 `200`） | `10.0.0.35:3000` `ap-northeast-1a` `healthy` |
| `tp-master-web` | `HTTP` / `8080`（`HTTP1`） | `ip` | `/healthz`（`HTTP` / `traffic-port`、成功 `200`） | `10.0.1.99:8080` `ap-northeast-1c` `healthy` |

- `tp-master-api` と `tp-master-web` のヘルスチェックは間隔 10 秒、タイムアウト 5 秒、正常しきい値 2 回、異常しきい値 3 回です。
- 両ターゲットグループとも `round_robin`、スティッキーセッション無効、スロースタート 0 秒、登録解除の遅延 10 秒です。クロスゾーン負荷分散は ALB 側の設定を使用します。

| ALB 属性 | 現在値 |
| --- | --- |
| `access_logs.s3.enabled` | `false` |
| `client_keep_alive.seconds` | `3600` |
| `connection_logs.s3.enabled` | `false` |
| `deletion_protection.enabled` | `false` |
| `health_check_logs.s3.enabled` | `false` |
| `idle_timeout.timeout_seconds` | `60` |
| `load_balancing.cross_zone.enabled` | `true` |
| `routing.http.desync_mitigation_mode` | `defensive` |
| `routing.http.drop_invalid_header_fields.enabled` | `true` |
| `routing.http.preserve_host_header.enabled` | `false` |
| `routing.http.x_amzn_tls_kx.enabled` | `false` |
| `routing.http.x_amzn_tls_version_and_cipher_suite.enabled` | `false` |
| `routing.http.xff_client_port.enabled` | `false` |
| `routing.http.xff_header_processing.mode` | `append` |
| `routing.http2.enabled` | `true` |
| `waf.fail_open.enabled` | `false` |
| `zonal_shift.config.enabled` | `false` |

### その他のネットワークリソース

| 種類 | 確認結果 |
| --- | --- |
| NAT Gateway / IPv6 Egress-only Internet Gateway | 各 0 件 |
| VPC Endpoint / PrivateLink Endpoint Service | 各 0 件 |
| VPC Peering / Transit Gateway | 各 0 件 |
| Site-to-Site VPN / Virtual Private Gateway / Customer Gateway / Client VPN Endpoint | 各 0 件 |
| VPC Flow Logs / Network Firewall | 各 0 件 |
| VPC Lattice Service Network / VPC IPAM | 各 0 件 |
| カスタマー管理プレフィックスリスト | 0 件 |
| Route 53 Resolver Endpoint | 0 件 |
| Route 53 Resolver Rule | 1 件。`Internet Resolver`、対象 `.`、`RECURSIVE`、状態 `COMPLETE` |
| Classic Load Balancer | 0 件 |

取得元は東京リージョンの EC2、Elastic Load Balancing、Route 53 Resolver、Network Firewall、VPC Lattice の各読み取り API です。

## S3

アカウント内の汎用バケットは 1 件。東京リージョンのアクセスポイント、ディレクトリバケット、S3 Tables バケット、S3 Vectors バケットはいずれも 0 件。

| 項目 | 設定 |
|---|---|
| バケット | `travel-pulse-tfstate-[account-id]` |
| リージョン・作成日時 | `ap-northeast-1`、2026-11-26 18:33:33 JST |
| バージョニング | `Enabled`。MFA Delete の設定値は API 応答に含まれず |
| デフォルト暗号化 | SSE-S3（`AES256`）。S3 バケットキーは無効 |
| オブジェクト所有権 | `BucketOwnerEnforced`。バケット ACL の付与先はバケット所有者のみで `FULL_CONTROL` |
| バケットのパブリックアクセスブロック | `BlockPublicAcls`、`IgnorePublicAcls`、`BlockPublicPolicy`、`RestrictPublicBuckets` がすべて `true` |
| アカウントのパブリックアクセスブロック | API は `NoSuchPublicAccessBlockConfiguration` を返却 |
| バケットポリシーの公開判定 | `IsPublic=false` |
| バケットポリシー | バケットと配下の全オブジェクトに対して、`aws:SecureTransport=false` のとき、全プリンシパルの `s3:*` を拒否 |
| アクセスログ・イベント通知 | サーバーアクセスログの配信先なし。SQS、SNS、Lambda、EventBridge へのバケット通知設定なし |
| ライフサイクル・レプリケーション | 設定なし |
| ウェブサイト・CORS・Object Lock | 設定なし |
| Transfer Acceleration・ABAC | Transfer Acceleration の設定値なし。ABAC は `Disabled` |
| Requester Pays | `BucketOwner` |
| Analytics・Inventory・Metrics・Intelligent-Tiering | バケット個別設定 0 件 |
| タグキー | `Project`、`ManagedBy`、`Stack` |

取得元は `s3api list-buckets`、バケットごとの `get-bucket-*` と `list-bucket-*`、`get-object-lock-configuration`、`s3control get-public-access-block` と `list-access-points`、`s3api list-directory-buckets`、`s3tables list-table-buckets`、`s3vectors list-vector-buckets`。[S3 パブリックアクセスブロックの適用範囲](https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html)

## データベースとキャッシュ

### Amazon RDS for PostgreSQL

東京リージョンの DB インスタンスは 1 台。Aurora / RDS DB クラスター、クラスターのスナップショット、RDS Proxy、RDS イベントサブスクリプションはそれぞれ 0 件。

| 項目 | `tp-master-db` の設定 |
|---|---|
| 状態・作成日時 | `available`、2026-12-04 13:56:32 JST |
| エンジン・クラス | PostgreSQL 17.9、`db.t4g.micro` |
| 接続 | TCP `5432`。パブリックアクセス無効。IAM データベース認証無効。DB パラメーター `rds.force_ssl=1` |
| AZ・Multi-AZ | `ap-northeast-1c`、Multi-AZ 無効 |
| ネットワーク | VPC `vpc-066e8ecfd11e1488d`、SG `sg-0ec93a738ba66d22f` |
| DB サブネットグループ | `tp-master`。サブネット `subnet-0b28faaa6efacf11a`、`subnet-095ae236b976fbaf8` |
| ストレージ | `gp3`、20 GiB、3,000 IOPS、125 MiB/s。最大ストレージの設定値なし |
| ストレージ暗号化 | 有効。AWS マネージドキー `alias/aws/rds`、キー ID `42f4e6ec-b3ed-4057-9629-7710eea448b6`、状態 `Enabled` |
| 自動バックアップ | `active`、保持 1 日。バックアップウィンドウ 02:26–02:56 JST（17:26–17:56 UTC） |
| ポイントインタイム復元可能期間 | 自動バックアップ API 取得時点で 2026-12-08 18:42:23～2026-12-09 18:42:23 JST |
| メンテナンス | 金曜 01:42–02:12 JST（木曜 16:42–17:12 UTC）。マイナーバージョンの自動更新有効 |
| 削除保護 | 無効 |
| DB パラメーターグループ | `tp-master-pg17`、`in-sync`。ユーザー設定は `log_min_duration_statement=500`（ミリ秒）1 件 |
| 監視・ログ | Database Insights `standard`。Performance Insights と拡張モニタリングは無効。CloudWatch Logs エクスポート設定なし |
| CA 証明書 | `rds-ca-rsa2048-g1`、DB 証明書有効期限 2027-12-04 13:54:42 JST |

自動スナップショットは 3 件。すべて `available` かつ暗号化済み。

| スナップショット | 作成日時（JST） |
|---|---|
| `rds:tp-master-db-2026-12-06-17-38` | 2026-12-07 02:38:17 |
| `rds:tp-master-db-2026-12-07-17-38` | 2026-12-08 02:38:10 |
| `rds:tp-master-db-2026-12-08-17-38` | 2026-12-09 02:38:11 |

取得元は `rds describe-db-instances`、`describe-db-clusters`、`describe-db-subnet-groups`、`describe-db-parameters`、`describe-db-instance-automated-backups`、`describe-db-snapshots`、`describe-db-cluster-snapshots`、`describe-db-proxies`、`describe-event-subscriptions`、`kms describe-key` と `list-aliases`。

### Amazon ElastiCache

東京リージョンの Valkey レプリケーショングループは 1 件。Serverless キャッシュとキャッシュスナップショットはそれぞれ 0 件。

| 項目 | `tp-master-cache` の設定 |
|---|---|
| 状態・作成日時 | `available`、2026-12-04 13:57:05 JST |
| エンジン・クラス | Valkey 8.0.1、`cache.t4g.micro` |
| ノード | `tp-master-cache-001`、ノード `0001`、プライマリ 1 台（`ap-northeast-1a`） |
| 高可用性 | クラスターモード、自動フェイルオーバー、Multi-AZ は無効 |
| 接続 | TCP `6379`、IPv4。保存時暗号化有効、転送時暗号化 `required` |
| 認証設定 | AUTH トークン無効。ユーザーグループの関連付けなし |
| ネットワーク | VPC `vpc-066e8ecfd11e1488d`、SG `sg-0ec93a738ba66d22f` |
| サブネットグループ | `tp-master`。サブネット `subnet-0b28faaa6efacf11a`（`1a`）、`subnet-095ae236b976fbaf8`（`1c`） |
| パラメーターグループ | `default.valkey8`、`in-sync` |
| 自動スナップショット・ログ | 保持 0 日、ログ配信設定なし |
| メンテナンス | 木曜 22:00–23:00 JST（木曜 13:00–14:00 UTC）。マイナーバージョンの自動更新有効 |

取得元は `elasticache describe-cache-clusters`、`describe-replication-groups`、`describe-cache-subnet-groups`、`describe-serverless-caches`、`describe-snapshots`。

### その他のデータストアとデータ移動（東京）

| サービス | 取得結果 |
|---|---|
| DynamoDB | テーブル 0 件。バックアップ一覧（`--backup-type ALL`）0 件 |
| OpenSearch Service / Serverless | ドメイン 0 件、コレクション 0 件 |
| Redshift / Redshift Serverless | プロビジョンドクラスター、Serverless 名前空間、ワークグループが各 0 件 |
| DocumentDB、Neptune、MemoryDB、Aurora DSQL | 各クラスター 0 件。MemoryDB スナップショット 0 件 |
| Keyspaces | システムキースペース 4 件。ユーザー作成キースペース 0 件 |
| Timestream for LiveAnalytics | `list-databases` は `AccessDeniedException`。件数未確認 |
| Timestream for InfluxDB | DB インスタンス 0 件 |
| AWS DMS | レプリケーションインスタンス、レプリケーションタスクが各 0 件 |
| EFS、FSx | 各ファイルシステム 0 件 |
| Storage Gateway、DataSync、Transfer Family | ゲートウェイ、タスク、サーバーが各 0 件 |

## AWS Backup（東京）

| 項目 | 取得結果 |
|---|---|
| バックアップボールト | 0 件 |
| バックアッププラン | 0 件 |
| バックアップ済みリソース | AWS Backup の一覧では 0 件 |
| リージョンのサービスオプトイン | API が返した全タイプで有効。S3、RDS、Aurora、EC2、EBS、EFS、DynamoDB などを含む |
| AWS Backup による管理 | `ResourceTypeManagementPreference` で DynamoDB と EFS が `true` |

取得元は `backup list-backup-vaults`、`list-backup-plans`、`list-protected-resources`、`describe-region-settings`。オプトインは対象サービスを AWS Backup のプランやオンデマンドバックアップで保護できるようにする設定。[AWS Backup のリージョン設定](https://docs.aws.amazon.com/cli/latest/reference/backup/describe-region-settings.html)

## CDN、DNS、WAF、証明書

| サービス | 取得範囲 | 結果 |
| --- | --- | --- |
| Amazon CloudFront | グローバル | ディストリビューション 0、CloudFront Functions 0、OAC 0、OAI 0、カスタムキャッシュポリシー 0 |
| Amazon Route 53 | グローバル | ホストゾーン 0、ヘルスチェック 0、Route 53 に登録されたドメイン 0 |
| AWS WAF v2 | 東京 `REGIONAL` / `us-east-1` `CLOUDFRONT` | 両方で Web ACL 0、IP セット 0 |
| AWS Certificate Manager | 東京 / `us-east-1` | 両リージョンで証明書 0 |

## API Gateway、Amplify、CloudFormation（東京）

| サービス | 取得結果 |
| --- | --- |
| Amazon API Gateway | REST API 0、HTTP / WebSocket API 0、両系統のカスタムドメイン 0 |
| AWS Amplify | アプリ 0 |
| AWS CloudFormation | `DELETE_COMPLETE` を除くスタック 0、`ACTIVE` の StackSet 0、エクスポート 0 |

## Amazon Cognito（東京）

ユーザープール 1 件、ID プール 0 件。ユーザープールの設定を取得し、アプリクライアント、グループ、外部 ID プロバイダー、リソースサーバー、ログ配信を確認しました。

### ユーザープール `tp-master`

| 項目 | 値 |
| --- | --- |
| ユーザープール ID・ティア | `ap-northeast-1_L26Q3XmZC`、`LITE` |
| 作成・最終更新（JST） | どちらも 2026-12-04 13:52:27 |
| サインイン | パスワード。ユーザー名の大文字・小文字を区別しない |
| ユーザー作成・復旧 | 管理者による作成のみ、復旧方式 `admin_only` |
| MFA | Cognito ユーザープールで `OFF` |
| パスワードポリシー | 最小 12 文字。大文字、小文字、数字、記号が必須。仮パスワードの有効期間は 3 日 |
| 削除保護 | `INACTIVE` |
| メール送信 | `COGNITO_DEFAULT` |
| 推定ユーザー数 | 2 |
| ドメイン | Cognito ドメイン、カスタムドメインともに設定なし |
| プールのグループ | `staff`、`op-VELTORIA`、`partner`。いずれも関連 IAM ロールなし |
| その他 | 外部 ID プロバイダー 0、リソースサーバー 0、Lambda トリガー 0、Cognito ログ配信設定 0 |

### アプリクライアント `tp-master-web`

| 項目 | 値 |
| --- | --- |
| クライアント ID | `ree1v3e9nddvo58f796ssml6a` |
| クライアントシークレット | 設定なし |
| 認証フロー | `ALLOW_USER_PASSWORD_AUTH`、`ALLOW_REFRESH_TOKEN_AUTH` |
| OAuth フロー | `AllowedOAuthFlowsUserPoolClient=false`。コールバック URL、ログアウト URL ともに設定なし |
| トークン有効期間 | アクセストークン 60 分、ID トークン 60 分、リフレッシュトークン 1 日 |
| 認証セッション | 3 分 |
| トークン失効機能 | 有効 |
| ユーザー存在の秘匿 | `PreventUserExistenceErrors=ENABLED` |

## 監視・ログ（東京）

### CloudWatch Logs

`DescribeLogGroups` で 3 件。全グループで削除保護は無効、KMS キーとアカウント共通の保持ポリシー名は返されませんでした。保持日数は API が返した値です。[AWS CLI のロググループ仕様](https://docs.aws.amazon.com/cli/latest/reference/logs/describe-log-groups.html)

| ロググループ | クラス | 保持 | 取得時の保存量 |
| --- | --- | ---: | ---: |
| `/tp-master/api` | `STANDARD` | 14 日 | 22,344,048 B |
| `/tp-master/web` | `STANDARD` | 14 日 | 6,572 B |
| `/tp-master/worker` | `STANDARD` | 14 日 | 523 B |

各グループのサブスクリプションフィルターは 0 件。CloudWatch Logs のメトリクスフィルター、転送先、保存済み Logs Insights クエリ、ログ異常検出器、リソースポリシーも各 0 件。アカウントレベルのサブスクリプション、データ保護、フィールドインデックス、変換の各ポリシーは 0 件でした。

### CloudWatch アラーム

`DescribeAlarms` でメトリクスアラーム 9 件、複合アラーム 0 件。次の状態としきい値を取得しました。

| アラーム | 対象とメトリクス | 条件・評価期間 | 状態 |
| --- | --- | --- | --- |
| Target Tracking の CPU 上限 | ECS `tp-master/api` の `CPUUtilization` 平均 | 60% 超、60 秒 × 3 | `OK` |
| Target Tracking の CPU 下限 | ECS `tp-master/api` の `CPUUtilization` 平均 | 54% 未満、60 秒 × 15 | `ALARM` |
| `tp-master-alb-5xx` | ALB `tp-master` の `HTTPCode_Target_5XX_Count` 合計 | 10 件以上、60 秒 × 2 | `OK` |
| `tp-master-api-latency-p95` | ALB ターゲットグループ `tp-master-api` の `TargetResponseTime` p95 | 1 秒超、60 秒 × 3 | `OK` |
| `tp-master-api-unhealthy` | 同ターゲットグループの `UnHealthyHostCount` 最大 | 0 超、60 秒 × 2 | `OK` |
| `tp-master-db-cpu` | RDS `tp-master-db` の `CPUUtilization` 平均 | 80% 超、60 秒 × 5 | `OK` |
| `tp-master-db-storage` | RDS `tp-master-db` の `FreeStorageSpace` 最小 | 2 GiB 未満、300 秒 × 1 | `OK` |
| `tp-master-events-age` | SQS `tp-master-events` の `ApproximateAgeOfOldestMessage` 最大 | 120 秒超、60 秒 × 2 | `OK` |
| `tp-master-events-dlq` | SQS `tp-master-events-dlq` の `ApproximateNumberOfMessagesVisible` 最大 | 0 超、60 秒 × 1 | `OK` |

アクション有効フラグは 9 件とも有効。CPU 上限・下限のアラームアクションはともに ECS Auto Scaling ポリシー `tp-master-api-cpu` を参照しています。ほかの 7 件では `ALARM`、`OK`、`INSUFFICIENT_DATA` の各アクションの登録は 0 件で、欠損データの扱いは `notBreaching` でした。

CloudWatch ダッシュボード、メトリクスストリーム、Contributor Insights ルール、クロスアカウント監視の OAM リンクとシンク、Synthetics Canary、RUM モニターは各 0 件。X-Ray は `Default` グループ 1 件（Insights 無効）と `Default` サンプリングルール 1 件（優先度 10,000、固定レート 5%、リザーバー 1）を返しました。

## メッセージング・イベント処理（東京）

### Amazon SQS

`ListQueues` と `GetQueueAttributes` で標準キュー 2 件。両方で SQS マネージドのサーバー側暗号化が有効です。

| キュー | 保持期間 | 可視性タイムアウト | 受信待機 | 配信遅延 | 最大メッセージ |
| --- | --- | ---: | ---: | ---: | ---: |
| `tp-master-events` | 4 日（345,600 秒） | 30 秒 | 10 秒 | 0 秒 | 256 KiB |
| `tp-master-events-dlq` | 14 日（1,209,600 秒） | 30 秒 | 0 秒 | 0 秒 | 256 KiB |

`tp-master-events` のデッドレターキューは `tp-master-events-dlq`。最大受信回数は 5 回です。両キューの可視・処理中・遅延メッセージは取得時の概数で各 0 件。両キューで個別のキューポリシーとリドライブ許可ポリシーの属性は返されませんでした。

### EventBridge・連携サービス

- EventBridge は `default` バス 1 件。ルール、アーカイブ、接続、API Destinations、グローバルエンドポイント、Pipes は各 0 件。バス設定から専用 KMS キー、デッドレターキュー、ログレベルは返されませんでした。
- EventBridge Scheduler は `default` グループ 1 件（`ACTIVE`）、スケジュール 0 件。
- SNS トピック、SNS サブスクリプション、Step Functions ステートマシンとアクティビティ、Kinesis Data Streams、Data Firehose、Amazon MQ ブローカー、Amazon MSK クラスター、AppFlow フロー、Transfer Family サーバー、DataSync タスクは各 0 件。

## 開発・分析サービス（東京）

| サービス | 取得結果 |
| --- | --- |
| CodeBuild | プロジェクト、フリート、レポートグループが各 0 件 |
| CodePipeline・CodeDeploy | パイプライン、アプリケーションが各 0 件 |
| CodeArtifact・CodeCommit・CodeConnections | ドメイン、CodeArtifact リポジトリ、CodeCommit リポジトリ、接続が各 0 件 |
| Athena | `primary` 1 件（`ENABLED`）。エンジン選択 `AUTO`、有効バージョンは Athena engine version 3。CloudWatch メトリクス公開は有効、ワークグループ設定の強制と Requester Pays は無効。結果の保存先、暗号化オプション、スキャン量上限、マネージドクエリ結果の有効フラグは応答上未指定 |
| Athena データカタログ | `AwsDataCatalog` 1 件（`GLUE`、`CREATE_COMPLETE`） |
| AWS Glue・Amazon EMR | Glue ジョブ、クローラー、データベースと、EMR クラスター一覧の結果が各 0 件 |
| Amazon Bedrock | カスタムモデル、アプリケーション推論プロファイルが各 0 件 |
| Amazon Q Business | アプリケーションの取得不可。東京のサービスエンドポイントへの接続エラー |

## IAM・組織・IAM Identity Center

### IAM（アカウント全体）

| 項目 | 取得結果 |
| --- | --- |
| IAM ユーザー／グループ | 0／0 |
| IAM ロール | 16（サービスリンクロール 10 を含む） |
| カスタマー管理ポリシー／インスタンスプロファイル／IAM サーバー証明書 | 0／0／0 |
| IAM パスワードポリシー | カスタムポリシーなし（`GetAccountPasswordPolicy` が `NoSuchEntity`） |
| MFA・ルート認証情報の集計 | `MFADevices=0`、`MFADevicesInUse=0`、`AccountMFAEnabled=0`、`AccountAccessKeysPresent=0`、`AccountPasswordPresent=0`、`AccountSigningCertificatesPresent=0` |
| AWS STS グローバルエンドポイントのトークン形式 | `GlobalEndpointTokenVersion=1` |
| OIDC プロバイダー | 1 件。GitHub Actions の `token.actions.githubusercontent.com`。オーディエンス `sts.amazonaws.com`、サムプリント登録 1 件 |
| SAML プロバイダー | 1 件。IAM Identity Center 管理の `AWSSSO_c8cd14ab6de32a4b_DO_NOT_DELETE` |

IAM の集計値と IAM Identity Center ユーザーの MFA 設定は別項目です。Identity Center 側の MFA 設定値は未取得です。[IAM GetAccountSummary](https://docs.aws.amazon.com/IAM/latest/APIReference/API_GetAccountSummary.html)

### アクセスとワークロードのロール

| ロール | 信頼先・最大セッション時間 | 取得した主なポリシー |
| --- | --- | --- |
| `AWSReservedSSO_AdministratorAccess_524c440fde09d27e` | 上記の SAML プロバイダー、IAM ロール上限 12 時間 | AWS 管理 `AdministratorAccess` |
| `OrganizationAccountAccessRole` | Organizations 管理アカウントのルートプリンシパル、1 時間 | AWS 管理 `AdministratorAccess` |
| `github-terraform-plan` | GitHub Actions OIDC、`travel-pulse` の `pull_request` または `refs/heads/main`、1 時間 | AWS 管理 `ReadOnlyAccess`。インライン `terraform-state-lock` は対象バケットの一覧・オブジェクト取得を許可し、書き込み・削除は `*.tflock` に許可 |
| `github-terraform-apply` | GitHub Actions OIDC、`travel-pulse` の `refs/heads/main`、1 時間 | AWS 管理 `AdministratorAccess`。インライン `guardrails` は IAM ユーザー・アクセスキー・ログインプロファイルの作成、Terraform 用 2 ロールと OIDC プロバイダーの所定の変更・削除、および対象の状態管理バケットの削除・ポリシー／バージョニング／ライフサイクルの変更・オブジェクトバージョン削除を明示的に拒否 |
| `tp-master-ecs-execution` | `ecs-tasks.amazonaws.com`、1 時間 | AWS 管理 `AmazonECSTaskExecutionRolePolicy`。インライン `read-app-secrets` は RDS 管理シークレット 1 件への `secretsmanager:GetSecretValue` を許可 |
| `tp-master-ecs-task` | `ecs-tasks.amazonaws.com`、1 時間 | インライン `events-queue` は `tp-master-events` への送信、受信、削除、可視性変更、キュー属性取得を許可 |

サービスリンクロールは ECS、ECS Application Auto Scaling、ElastiCache、Elastic Load Balancing、Organizations、RDS、Service Quotas、IAM Identity Center、AWS Support、Trusted Advisor 向けです。取得した IAM ロール 16 件とも Permissions Boundary の設定はありませんでした。

### AWS Organizations と IAM Identity Center（東京）

AWS Organizations の `FeatureSet` は `ALL` で、`DescribeOrganization` は `SERVICE_CONTROL_POLICY=ENABLED` を返しました。`DescribeAccount` は `AccessDeniedException` で、参加日時などのアカウント詳細は未取得です。

| Identity Center インスタンス | 状態／作成日時（JST） | 取得した設定 |
| --- | --- | --- |
| `ssoins-7758fa73e645351a`（Organizations 管理アカウント所有） | `ACTIVE`／2026-11-26 16:21 | プライマリは東京、許可セット機能は有効。暗号化は有効（`AWS_OWNED_KMS_KEY`）。`ListPermissionSets` は `AccessDeniedException` |
| `ssoins-7758f281acd855db`（アカウントインスタンス） | `ACTIVE`／2026-12-09 18:22 | プライマリは東京。`ListPermissionSets` はアカウントインスタンス非対応（`ValidationException`） |

**許可セットのセッション期間とユーザー対話型セッションの現在値は未取得です。** 上表の 12 時間は IAM ロールの上限です。AWS の文書では、ユーザー対話型セッションの設定は IAM Identity Center の **Settings → Authentication → Session duration** にあります。[IAM Identity Center の DescribeInstance](https://docs.aws.amazon.com/singlesignon/latest/APIReference/API_DescribeInstance.html) · [ユーザー対話型セッション](https://docs.aws.amazon.com/singlesignon/latest/userguide/user-interactive-sessions.html)

## 監査・暗号化・セキュリティサービス（東京）

| サービス／項目 | 取得結果 |
| --- | --- |
| CloudTrail | 表示可能な証跡 0、CloudTrail Lake イベントデータストア 0 |
| AWS Config | レコーダー 0、配信チャネル 0、ルール 0、アグリゲーター 0 |
| GuardDuty | ディテクター 0 |
| IAM Access Analyzer | アナライザー 0 |
| Amazon Inspector | `DISABLED`。EC2、ECR、Lambda、Lambda コード、コードリポジトリはすべて `DISABLED` |
| AWS Security Hub CSPM | `DescribeHub` が未登録を示す `InvalidAccessException` を返却 |
| Amazon Macie | `GetMacieSession` が未有効化を示す `AccessDeniedException` を返却 |
| AWS KMS | 実体のある鍵 2 件。AWS マネージドの `alias/aws/rds` と `alias/aws/secretsmanager`。両方 `Enabled`、対称暗号化・復号用、マルチリージョン設定なし、オリジン `AWS_KMS`。カスタマー管理の鍵は 0 件 |
| Secrets Manager | RDS 管理シークレット 1 件（`rds!db-fec5f6c1-1f66-48d8-8ff6-ccb4d28f81b7`）。`RotationEnabled=false`、保存されたローテーション間隔 7 日、最終ローテーションは 2026-12-04 13:54 JST |
| Systems Manager | Parameter Store 0、マネージドノード 0、State Manager 関連付け 0、自アカウント所有の SSM ドキュメント 0 |
| EC2 のリージョン既定値 | EBS デフォルト暗号化は `false`。デフォルトキーの応答は `alias/aws/ebs`。EC2 Serial Console アクセスは `false`。アカウントレベルの IMDS 既定設定は `ManagedBy=account` を返却し、各 IMDS オプションの値はレスポンスにありませんでした。 |

CloudTrail の証跡・イベントデータストアと、デフォルトで参照できる管理イベント履歴は別項目です。[CloudTrail イベント履歴](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/view-cloudtrail-events.html)

## Service Quotas と AWS Budgets

| 取得項目 | 対象 | 結果 |
| --- | --- | --- |
| EC2-VPC Elastic IPs | 東京 | 適用上限 15。変更可能。クォータコード `L-0263D0A3` |
| VPCs per Region | 東京 | 適用上限 10。変更可能。クォータコード `L-F678F1CE` |
| AWS Budgets | 現在の AWS アカウント | 予算設定 0 件 |

2 件のクォータ変更は 2026-11-26（日本時間）の申請で、履歴のステータスは `APPROVED` でした。適用上限は `service-quotas get-service-quota` で確認しました。

AWS Resource Explorer の `list-indexes` は 0 件、`list-service-indexes` では AWS 管理の `LOCAL` インデックスが返りました。リージョン別の実数は、サービスの照会 API とタグ API を併用して取得しました。[AWS Resource Explorer のインデックス](https://docs.aws.amazon.com/cli/latest/reference/resource-explorer-2/list-indexes.html)

## バージニア北部（`us-east-1`）の追加確認

| サービス | 取得結果 |
| --- | --- |
| Amazon Cognito | ユーザープール 0 |
| Amazon API Gateway | REST API 0、HTTP / WebSocket API 0 |
| Amazon CloudWatch Logs | ロググループ 0 |
| Amazon SNS / Amazon SQS | トピック 0、キュー 0 |
| AWS Secrets Manager | シークレットのメタデータ 0 |
| AWS KMS | キー一覧 0、キーに関連付いたエイリアス 0 |
| Amazon ElastiCache | プロビジョンドクラスター 0、サーバーレスキャッシュ 0 |

タグ情報の検索から、グローバルサービス IAM の GitHub Actions OIDC プロバイダーが 1 件返りました。プロバイダーは `token.actions.githubusercontent.com`、オーディエンスは `sts.amazonaws.com`、作成日時は 2026-11-26 18:33:31 JST です。

## リージョン別リソース確認

AWS CLI の `ec2 describe-regions --all-regions` で有効だった 17 リージョンに照会しました。取得時間は 2026-12-09 18:42:52 +09:00 から 2026-12-09 18:45:49 +09:00 です。

東京とバージニア北部（`us-east-1`）では表の全項目を取得できました。他の 15 リージョンでは組織の SCP により 195 件の照会が拒否されました。ポリシー本文は `organizations describe-policy` でもアクセス拒否でした。

### コンピューティングとネットワーク

| リージョン | EC2 | 非デフォルト VPC | EBS | ECS クラスター | ECR リポジトリ | EKS | Lambda | ALB/NLB/GWLB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ap-northeast-1` | 0 | 1 | 0 | 1 | 2 | 0 | 0 | 1 |
| `ap-northeast-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ap-northeast-3` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ap-south-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ap-southeast-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ap-southeast-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ca-central-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-central-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-north-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-west-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-west-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-west-3` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `sa-east-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `us-east-1` | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `us-east-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `us-west-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `us-west-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |

### データベース、スタック、タグ

| リージョン | RDS インスタンス | RDS クラスター | DynamoDB テーブル | CloudFormation 削除完了以外 | タグ API のリソース |
| --- | --- | --- | --- | --- | --- |
| `ap-northeast-1` | 1 | 0 | 0 | 0 | 201 |
| `ap-northeast-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ap-northeast-3` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ap-south-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ap-southeast-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ap-southeast-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `ca-central-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-central-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-north-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-west-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-west-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `eu-west-3` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `sa-east-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `us-east-1` | 0 | 0 | 0 | 0 | 1 |
| `us-east-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `us-west-1` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |
| `us-west-2` | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 | 権限拒否 |

### タグ API による補足

タグ API は現在または過去にタグが付いていた対応リソースを返します。未タグ付けリソースはサービス個別 API の結果も参照してください。[AWS GetResources](https://docs.aws.amazon.com/resourcegroupstagging/latest/APIReference/API_GetResources.html)

#### ap-northeast-1（201 件）

application-autoscaling 1 件、cloudwatch 9 件、cognito-idp 23 件、ec2 24 件、ecr 2 件、ecs 121 件、elasticache 3 件、elasticloadbalancing 5 件、logs 3 件、rds 6 件、s3 1 件、secretsmanager 1 件、sqs 2 件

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
| `arn:aws:rds:ap-northeast-1:<アカウントID>:snapshot:rds:tp-master-db-2026-12-06-17-38` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:rds:ap-northeast-1:<アカウントID>:snapshot:rds:tp-master-db-2026-12-07-17-38` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:rds:ap-northeast-1:<アカウントID>:snapshot:rds:tp-master-db-2026-12-08-17-38` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:rds:ap-northeast-1:<アカウントID>:subgrp:tp-master` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:s3:::travel-pulse-tfstate-<アカウントID>` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:secretsmanager:ap-northeast-1:<アカウントID>:secret:rds!db-fec5f6c1-1f66-48d8-8ff6-ccb4d28f81b7-Sn3aHp` | `Project`、`aws:rds:primaryDBInstanceArn`、`ManagedBy`、`aws:secretsmanager:owningService`、`Stack` |
| `arn:aws:sqs:ap-northeast-1:<アカウントID>:tp-master-events` | `Project`、`ManagedBy`、`Stack` |
| `arn:aws:sqs:ap-northeast-1:<アカウントID>:tp-master-events-dlq` | `Project`、`ManagedBy`、`Stack` |

#### us-east-1（1 件）

iam 1 件

| リソース ARN | タグキー |
| --- | --- |
| `arn:aws:iam::<アカウントID>:oidc-provider/token.actions.githubusercontent.com` | `Project`、`ManagedBy`、`Stack` |

### 取得できなかったリージョン別項目

| 結果 | 理由 | 対象リージョン | 対象項目 | 照会件数 |
| --- | --- | --- | --- | --- |
| 権限拒否 | AWS Organizations SCP `p-32t6q3ib` の明示的拒否 | `ap-northeast-2`、`ap-northeast-3`、`ap-south-1`、`ap-southeast-1`、`ap-southeast-2`、`ca-central-1`、`eu-central-1`、`eu-north-1`、`eu-west-1`、`eu-west-2`、`eu-west-3`、`sa-east-1`、`us-east-2`、`us-west-1`、`us-west-2` | Tagged、EC2、VPC、EBS、ECS、ECR、EKS、Lambda、ALB/NLB、RDS、RDSClusters、DynamoDB、CloudFormation | 195 |

### このアカウントで未有効のリージョン

`af-south-1`、`ap-east-1`、`ap-east-2`、`ap-south-2`、`ap-southeast-3`、`ap-southeast-4`、`ap-southeast-5`、`ap-southeast-6`、`ap-southeast-7`、`ca-west-1`、`eu-central-2`、`eu-south-1`、`eu-south-2`、`il-central-1`、`me-central-1`、`me-south-1`、`mx-central-1`
