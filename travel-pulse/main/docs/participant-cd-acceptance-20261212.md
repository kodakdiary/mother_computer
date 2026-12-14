# TRAVEL-PULSE Team01〜05 CI/CD 受入結果

2026年12月12日 JST・運営内部用。以下は統合前の実機照会の記録。開始前の新しい IAM 制限を AWS で検証した記録は、[最終確認の手順9b](final-check-1213.md#9b-参加者の-cicd-の再開を準備する割り当て動作確認の後)で確認する。

初回スターターの `main` への push で、全5チームがテスト、Docker ビルド、ECR 登録、ECS 反映まで完了した。AWS の実稼働15タスクは、すべて対応する ECR の Digest と一致した。認証済み画面と、参加者の実効権限を確認するまで総合受入は保留する。

## チーム別の受入

| チーム | PUSH | CI・Docker | ECR | ECS | Digest一致 | 実画面 | 参加者権限 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Team01 | 合格 | 合格 | 合格 | 合格 | 3/3 | 未確認 | 要確認 |
| Team02 | 合格 | 合格 | 合格 | 合格 | 3/3 | 未確認 | 要確認 |
| Team03 | 合格 | 合格 | 合格 | 合格 | 3/3 | 未確認 | 要確認 |
| Team04 | 合格 | 合格 | 合格 | 合格 | 3/3 | 未確認 | 要確認 |
| Team05 | 合格 | 合格 | 合格 | 合格 | 3/3 | 未確認 | 要確認 |

## PUSH、CI、ECR、ECS の証跡

最終の実機照会は 00:18:52 JST に完了。すべて `push`／`main` の成功実行で、実行番号1・デプロイ試行1・ビルド試行1。APIテスト、Webの型チェックとビルド、Dockerビルド、イメージ取得およびECR/ECS反映ステップが成功した。実行ログで API と Web 各1件の ECR 登録、api・web・worker の ECS 更新を確認した。照会の前後で各 `main` と3サービスの配置は同一だった。

| チーム／リポジトリ | `main` SHA | Actions |
| --- | --- | --- |
| [Team01](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team01) | `088ed38e1768b33c56e1d8cadba9490eab783989` | [実行 48775770974](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team01/actions/runs/48775770974) |
| [Team02](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team02) | `088ed38e1768b33c56e1d8cadba9490eab783989` | [実行 48775772727](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team02/actions/runs/48775772727) |
| [Team03](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team03) | `5f0344720bff4d0597917e15a0113e49c52d15df` | [実行 48775769949](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team03/actions/runs/48775769949) |
| [Team04](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team04) | `d9d262ed4b174b76986dab154464d4d6eff898c2` | [実行 48775771064](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team04/actions/runs/48775771064) |
| [Team05](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team05) | `d3312884f25c4bfd107340108e975031a3f3240e` | [実行 48775771143](https://github.com/mother-computer/techcon-2026-MothCom-Travel-team05/actions/runs/48775771143) |

ECR タグは各行の SHA と Actions 実行 ID を使った `git-<SHA>-<実行ID>-1`。全サービスで、タスク定義は `ACTIVE`、実行ロールはチーム専用、`ParticipantDeployRunNumber=1`。要求1・稼働1・保留0、単一の `PRIMARY`／`COMPLETED` を確認した。各欄の Digest は ECR、タスク定義と実タスクの3か所で一致。Worker のイメージは API と共通。

| チーム | サービス | 稼働タスク定義 ARN | ECR と実稼働の Digest |
| --- | --- | --- | --- |
| Team01 | api | `arn:aws:ecs:ap-northeast-1:800946753883:task-definition/tp-team1-api:4` | `sha256:935c7c078e15cf0274294cb8c19c933d7d2e77f970abeb538ac936296df7e409` |
| Team01 | web | `arn:aws:ecs:ap-northeast-1:800946753883:task-definition/tp-team1-web:3` | `sha256:57dd89163e2cf15eccc47231601819042bee48c2f3986ffec09fc94acf947537` |
| Team01 | worker | `arn:aws:ecs:ap-northeast-1:800946753883:task-definition/tp-team1-worker:4` | `sha256:935c7c078e15cf0274294cb8c19c933d7d2e77f970abeb538ac936296df7e409` |
| Team02 | api | `arn:aws:ecs:ap-northeast-1:591542268389:task-definition/tp-team2-api:8` | `sha256:cfc04f2d65be592dc4d6a4b5174ffb3916f3005d7259ba42b33a402339e36f72` |
| Team02 | web | `arn:aws:ecs:ap-northeast-1:591542268389:task-definition/tp-team2-web:5` | `sha256:fe7a17d11b68a7f772435dd13b7660b4833aa1c20245def5a8fa5c574b30c04c` |
| Team02 | worker | `arn:aws:ecs:ap-northeast-1:591542268389:task-definition/tp-team2-worker:8` | `sha256:cfc04f2d65be592dc4d6a4b5174ffb3916f3005d7259ba42b33a402339e36f72` |
| Team03 | api | `arn:aws:ecs:ap-northeast-1:496365232094:task-definition/tp-team3-api:4` | `sha256:f976e142e5f72d32d37def65f82d3cb101e46c2064be000723ccc10d050dbe44` |
| Team03 | web | `arn:aws:ecs:ap-northeast-1:496365232094:task-definition/tp-team3-web:3` | `sha256:576dc78021317f9e6f8620a8876617b3861f81e727f35aae234a6aa3276a1819` |
| Team03 | worker | `arn:aws:ecs:ap-northeast-1:496365232094:task-definition/tp-team3-worker:4` | `sha256:f976e142e5f72d32d37def65f82d3cb101e46c2064be000723ccc10d050dbe44` |
| Team04 | api | `arn:aws:ecs:ap-northeast-1:754361433276:task-definition/tp-team4-api:4` | `sha256:3c09a096ef548d8021e2854008525fbadab91c330a068701b806edea67f418fe` |
| Team04 | web | `arn:aws:ecs:ap-northeast-1:754361433276:task-definition/tp-team4-web:3` | `sha256:2b1dacb539d0cf69b930ced617f43814ad8d0224c9917e5d2fbcb3f7fc773f3a` |
| Team04 | worker | `arn:aws:ecs:ap-northeast-1:754361433276:task-definition/tp-team4-worker:4` | `sha256:3c09a096ef548d8021e2854008525fbadab91c330a068701b806edea67f418fe` |
| Team05 | api | `arn:aws:ecs:ap-northeast-1:248778160121:task-definition/tp-team5-api:4` | `sha256:a44d236d849dbff0384d7dcbf1eed0083e2df105da238d5113427ddd3a059f2a` |
| Team05 | web | `arn:aws:ecs:ap-northeast-1:248778160121:task-definition/tp-team5-web:3` | `sha256:c84a114226262215d5d37f9161ec2ec27d1291c1412ebb0f0cc74a9aa8ed7901` |
| Team05 | worker | `arn:aws:ecs:ap-northeast-1:248778160121:task-definition/tp-team5-worker:4` | `sha256:a44d236d849dbff0384d7dcbf1eed0083e2df105da238d5113427ddd3a059f2a` |

検証には新設の運営用 `ops/verify-team-cd.py all` を使用した。部分再実行で前のビルドを使用するケース、最新試行のデプロイなし・スキップ・失敗、稼働 Digest 不一致を模擬検証した。 [GitHub の試行別ジョブ API](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt) [AWS の ECR 照会](https://docs.aws.amazon.com/AmazonECR/latest/APIReference/API_DescribeImages.html) [AWS の稼働タスク照会](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_DescribeTasks.html)

## 認証済み CloudFront

| チーム | 正式 URL | 認証なし `/` | 認証なし `/api/health` | 認証済み画面と API |
| --- | --- | ---: | ---: | --- |
| Team01 | `https://d1nei5cjdkl2hh.cloudfront.net` | 401 | 401 | 未確認 |
| Team02 | `https://d1j7tph6cvfyr9.cloudfront.net` | 401 | 401 | 未確認 |
| Team03 | `https://dcn7c9gij5wke.cloudfront.net` | 401 | 401 | 未確認 |
| Team04 | `https://d8cqa3nwxiye2.cloudfront.net` | 401 | 401 | 未確認 |
| Team05 | `https://d3eaigcmzcy094.cloudfront.net` | 401 | 401 | 未確認 |

正式 URL は運営の AWS 構成記録から確認した。全5チームの現行 `app/` の検索で、Team06 の確認に使った表示マーカーは0件だった。
指定された運営リポジトリで Git 管理外と隠しファイルを確認した。手順書記載の `ops/.out/logins-all.tsv` と既存の認証済みセッションは見つからず、トップ、ホテル検索・詳細、認証済み API ヘルス、静的資産、JavaScript エラーの確認は保留。全チームの認証なしでの HTTP 401 は入口の応答として記録した。

## 配布、GitHub 設定と実効権限

- 運営の `f2904a7` を既存の `ops/participant/export.sh` で再切り出しし、同スクリプト内の `ops/participant/check.sh` が成功した。5リポジトリの現行 `main` にある306ファイルは、配布元のツリー `6cbf5e4e4a8cdaf6049461ad369f7ff000c13d30` と一致。README、2つのワークフロー、Docker Compose、環境変数サンプルと、許可済みバイナリ210件を照合した。配布先は OIDC 確認コミットとスターターの2件。先行の確認ワークフローは現行ツリーから削除済みで、履歴内のそのファイルでも認証情報のパターンや固定アカウント ID は検出されなかった。ローカル Docker CLI が使えず、Compose の起動試験は未実施。
- `setup-github.sh teamN` の読み取り確認は全チーム合格。Private、デフォルト `main`、`teamN-deploy`、`main` のブランチのみデプロイ可、必須レビュアー・待機時間なし、6変数一致。GitHub の変更されない組織・リポジトリ ID を含む OIDC subject は AWS 信頼ポリシーと完全一致。成功したデプロイは OIDC を使用した。
- 全5リポジトリとも、同じ組織メンバー14アカウントに実効 `write`、同じ3アカウントに `admin` がある。各リポジトリに直接付与されたのは管理者1名。リポジトリ登録チーム・外部コラボレーター・保留中の招待・`main` に適用される保護ルールは0件だった。現在の権限では、`write` の14アカウントが5リポジトリすべての `main` へ push できる。正式な参加者 GitHub ログインと所属チームの対応が確認できていないため、参加者別の自チーム push と相互アクセス制限の合格は保留。別所有者の運営用リポジトリの照会では運営者2名のみ確認した。
- 組織のベース権限の実設定は現在のメンバー権限では取得できなかった。開催前に組織 owner がベース権限と組織・企業から継承される付与元を確認する。広域の権限が原因の場合は、影響範囲と運営アクセスの維持を確認して広域付与を解消し、正式な割り当てに基づき、決められた時刻に自チームだけへ `Write` を付与する。各参加者の実効権限を自チーム・他4チーム・運営リポジトリで再照合する。 [GitHub の組織ベース権限](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/setting-base-permissions-for-an-organization)

## 先行試験時の締切設定、費用監視、緊急停止

- 実機 IAM の照合は 00:13:51–00:14:16 JST。全5ロールで OIDC は信頼ポリシーの `DateLessThan` により 2026年12月18日 00:00:00 JST（2026-12-17 15:00:00 UTC）から新規引き受けを拒否。発行済みセッションにも、同時刻からデプロイロールの `DenyAllAfterContestEnd` が全操作・全リソースに適用される設定だった。Audience は `sts.amazonaws.com`。
- IAM Simulator の `ecr:PutImage` と `ecs:UpdateService` は、全5チームで締切1秒前が `allowed`、締切時刻と1秒後が `explicitDeny`。時刻を指定した模擬ポリシー評価で、実際の締切後セッションの観測は開催終了時に行う。 [IAM Policy Simulator](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_testing-policies.html)
- CloudTrail の東京リージョンで、12/11 20:45–20:46 JST 頃の各チームについて、対象デプロイロールの OIDC 引き受け1件、タスク定義登録3件、対象サービス更新3件を確認した。ECS の現在の ARN と成功した更新先が一致する。
- Team01〜05 と運営アカウント自身の AWS Budgets は照会成功・各0件。別の組織支払アカウントは現在の SSO 権限で閲覧できず、集約予算と通知先・確認担当者は未確認。運営記録には、岩田さんによる7アカウント合算の予算設定と、実績 $625・$750・$875、予測 $940 の通知条件がある。Fargate の東京リージョンの適用枠は、全5アカウントで On-Demand 64 vCPU・Spot 64 vCPU。 [AWS Budgets](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html)
- 緊急時は承認後に対象の `deploy.yml` を停止して待機中の run を取り消し、対象デプロイロールの新規引き受けと必要に応じた既存セッションを運営が止める。その後 ECS と CloudTrail を照合し、必要なら承認された運営版へ戻す。 [IAM セッションの停止](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_revoke-sessions.html)

## 12月13日の復旧準備

運営版 `86922bb` の候補 ARN 15件を読み取り照会で確認した。API／Web／Worker のリビジョンは Team02 が `7 / 4 / 7`、ほか4チームが `3 / 2 / 3`。全件 `ACTIVE` で、共有 ECR のマニフェスト、取得を許可された実行ロール、アプリ設定と照合済み。完全 ARN、更新前の再照合、失敗時の分岐、安定確認からデプロイ再開までを [開催前の復旧計画](participant-cd-recovery-20261213.md) に記録した。

実施時刻と対象の最終承認、一時停止、運営版の復旧、データ初期化、競技用障害設定、開始版の照合、自動デプロイ再開、参加者権限の付与は開催前の運営作業。今回の GitHub・AWS 確認は読み取り操作で実施した。
