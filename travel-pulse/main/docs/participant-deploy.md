# 参加者の自動デプロイと運営の復旧

> **2026/12/13 20:02:36 JST の運営方針を優先する。** Team01〜06 の `deploy.yml` を先行有効化し、運営が各 `main` に同じ1文字変更を push して実証する。AWS の実変更、予行中の一時制限、初期化、配信の有効化はそれぞれ承認対象。全6組の成功を確認してから、[今回の配備記録](participant-release-20261213.md) と運営限定の `ops/.out/contest/release-20261213.json` を公式版の根拠とする。旧版への一括復旧や開幕時の再有効化は行わない。

2026-12-12 に小鷹さんが正式採用した。通常の Team01〜06 は同じ GitHub Actions と Terraform 構成を使い、各 `main` への push から既存 ECS へ直接自動デプロイする。全6組で正式配信と採点を行い、Team06 は運営のみが扱う参考記録とする。参加者の権限、正式順位と受賞資格は Team01〜05 に限る。最新の本番 Plan と IAM の反映状況は [STATUS.md](../STATUS.md) と [最終確認手順](final-check-1213.md) を確認する。

## 12/13 の運営判断（2026年、日本時間）

参加者のコード反映は自動デプロイだけを使用する。**運営による代理配備・ビルド受付は行わない。** 障害時は共通の自動経路の失敗箇所を特定し、同じ条件で修復・再試験する。参加者のAWS権限を強めたり、既存の時刻制限を独断で解除したりしない。運営SSOの復旧は承認された旧版へ戻す操作に限り、Actionsの成功実績には数えない。

- 12/14 00:00〜03:00は全組の負荷予行。03:00からの一度限りの公式初期化を08:30までに完了し、Team06は以後の比較用に固定する。12/13 21時のPC初期化は中止した旧案。
- 12/14 09:00前に参加5組の権限・設定・画面と初期状態を確認し、6組のワークフローの有効状態と予行中の一時制限の終了を照合する。09:00ちょうどに運営の追加操作を残さない。参加者には既存のリポジトリと画面URLを案内する。ZIPの配布は開幕条件に加えない。
- 12/15 00:00前までの正式k6受入と、12/18 03:00以降の最終採点は別に確認する。Team06に障害があった場合は [採点手順](scoring-runbook.md) で参加5組への影響を判断する。

## 自動デプロイ

| 段階 | 処理 |
|---|---|
| テスト | PR と main 以外への push は `test.yml`、main への push は `deploy.yml` が同じ `test.yml` を呼ぶ。PostgreSQL・Valkey・ElasticMQ を使う API テストと Web ビルドが通ったコミットだけが次へ進む |
| ビルド | AWS 権限のないジョブで API と Web の Docker イメージをビルド。同じワークフロー実行で作った成果物を後段へ渡す |
| 登録 | デプロイジョブが短期の GitHub OIDC 資格情報で、自チームの `participant-teamN/api`・`participant-teamN/web` へ push。タグはコミット・実行・試行ごとに一意にし、デプロイには Digest を使う |
| 反映 | 現行のタスク定義を複製し、各アプリコンテナのイメージと実行ロールを更新。worker は API のイメージを使う。同居コンテナ・起動コマンド・Secrets Manager 参照等を引き継ぎ、全3サービスが新版で安定したことを確認 |
| 受入 | 各組の実稼働タスクとイメージ Digest を照合し、中央ヘルスで Web・API の応答を実測。既存 CloudFront 経由の参加者画面と認証も開幕前に確認 |

通常経路は `main` への push で始まり、デプロイは都度承認なしで進む。候補／承認済み ECR、手動承認の trusted release、運営用 GitHub App と CD 専用の中継は旧方式として廃止。AWS 側に残る旧リソースの整理には別の変更計画と承認が要る。監視・負荷配信・競技通知に使う運営基盤は引き続き使う。

参加者の配備ロールは、自チームの3サービスでタスク定義を更新する。通常の配備とロールバックは `UpdateService` でネットワーク設定を省略する。同じネットワーク設定を明示した場合も IAM で拒否する。2026/12/12 の Team06 隔離サービスでは、省略した更新は HTTP 200、現在値を明示した更新は IAM の明示的拒否となり、両方を CloudTrail で照合した。試験中の起動タスクは0件。本番反映はチーム別の承認済み Plan に従う。

## チームごとの初期設定

1. [対応表](../ops/envs.conf) と実際の AWS アカウント・GitHub のリポジトリ ID／所有者 ID を照合する。AWS は `ap-northeast-1`。旧 CD state と AWS を読み、既存の ECR・IAM・OIDC を確認する。現存するリソースの削除・置換は、影響を確認し承認された移行手順で扱う。
2. 参加者リポジトリの GitHub Environment `teamN-deploy` で許可するブランチを `main` の完全一致だけにする。Required reviewers が空であること、各リポジトリの実効権限と保護規則を確認する。運営ルールでは参加者の書き込みは自チームに限り、Team06 は運営のみ。既存の組織設定を維持する案Bに従い、他組にも書き込めるリスクを記録し、従来の5分間隔の監査を維持する。新しいチーム別権限分離、全PRの運営承認制、追加の監査機構を導入しない。[最終確認手順の9b・9c](final-check-1213.md#9b-参加者の-cicd-の再開を準備する割り当て動作確認の後) に従う。
3. そのリポジトリの `main`・対象 Environment の実行から発行された OIDC の `sub` と `aud` だけを見て、AWS 信頼の完全一致条件に使う。元の JWT は保存しない。GitHub の subject はリポジトリの設定によって所有者とリポジトリの ID を含み得る。`aud` は `sts.amazonaws.com`。[GitHub OIDC のクレーム](https://docs.github.com/en/actions/reference/security/oidc)
4. 現行タスク定義から、コンテナ名・実行ロールとタスクロール・CPU／メモリ・アーキテクチャ・ロググループ・Secret の ARN・暗号鍵・同居コンテナの ECR を照合する。Secret の値は取得しない。ECR と IAM をアプリとは別の state に計画し、運営手順に従い承認された plan を反映する。[専用スタックの手順](../infra/participant-deploy/DEPLOYMENT.md)
5. 運営側で `bash ops/participant/deploy-workflow/setup-github.sh team6` を実行して、リポジトリと Environment を監査する。Terraform の承認・反映後、同じコマンドに `--apply DEPLOY_ROLE_ARN EXECUTION_ROLE_ARN CONFIRMED_OIDC_SUBJECT` を付ける。変数を読み戻し、Terraform 出力と照合する。

| 変数 | 値（Team06 の例） |
|---|---|
| `TP_AWS_ACCOUNT_ID` | Team06 の AWS アカウント ID |
| `TP_APP_NAME` | `tp-team6` |
| `TP_REPO_PREFIX` | `participant-team6` |
| `TP_DEPLOY_ROLE_ARN` | `deploy_role_arn` |
| `TP_EXECUTION_ROLE_ARN` | `execution_role_arn` |
| `TP_DEPLOY_ENVIRONMENT` | `team6-deploy` |

[スターターキットの切り出しと検査](participant-code.md)で作ったキットを配布する。リポジトリが既に存在する場合は、参加者側の履歴と現行ファイルを確認して変更を統合する。運営の Git 履歴を参加者リポジトリに push しない。

## 受入と横展開

2026-12-12 の [受入結果](participant-cd-acceptance-20261212.md) で Team01〜05 のテスト、コンテナビルド、ECR 登録、15タスクの安定稼働と Digest 一致を確認した。12/13 は運営が Team06 の目印追加（Actions 実行 `49065937987`）と目印除去（`49066850312`）の2回、GitHub の main への push から OIDC、ECR、ECS、認証済み実画面の確認まで成功した。13:38 JST に検証用の IAM 変更を原状に戻した。正式開始用の公式版と初期状態は別に照合する。

今回の確認は全6組で行う。運営の名簿・GitHub実効権限、参加者SSO割当、競技データと採点準備は、CI/CDの技術検証とは別に記録する。

1. 正式な origin、最新の `main` の完全SHA、作業場所に未保存の変更がないこと、他の変更との競合がないことを確認する。対象チーム、AWSアカウント・リージョン・ロール、Environmentのmain限定、変数、IAMの時刻制限、待機中・実行中のrunを照合する。既に有効な `deploy.yml` には再度の操作をしない。
2. 各組の `app/web/src/main.tsx` に機能を変えない同一の1文字変更だけを入れ、差分を照合して `main` に通常の push をする。force push、空コミット、手動起動で代替しない。
3. 各完全SHAに対応した `push` イベント、実行ID・URL・試行番号、test・build・deployの成功を記録する。`git-<完全SHA>-<実行ID>-<試行番号>` に対応する自組ECRのapi・webと、ECSの反映前後の完全ARN、安定状態、全稼働タスクのDigestを照合する。workerとapiは同じイメージを使う。中央経路でWebとAPIのHTTP応答を確認する。
4. 全組の成功と配布ソースの同一性がそろったら、各組の完全SHA・ARN・Digestを固定する。コミットSHAは組ごとに異なってよい。夜間は[公式初期化の手順](after-rehearsal-reset.md)に従い、常駐サービスにこの版を維持し、DB用の単発タスクだけを承認済み運営API定義で起動する。判定できない組を旧版の記録で補わない。

## ロールバックと運営による復旧

ECS のサーキットブレーカーは起動失敗を検出するとサービス単位で以前の安定版に戻す。ワークフローは3サービスの切り替え前の ARN を記録し、新版への反映失敗時に旧版への復旧を試みる。別の実行や運営による更新が検出されたサービスの復旧は保留する。Runner の強制終了や期限切れで復旧が中断したら、以下の運営手順を使う。[ECS サーキットブレーカー](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-circuit-breaker.html)

1. 対象チームの新規デプロイを止め、実行中・待機中のランを確認する。誤反映が進行中なら下記の緊急停止を適用する。ECS が受け付けた更新は GitHub のランを取り消しても取り消されない。3サービスの更新が安定してから現行 ARN を再取得する。
2. 対象ランのログまたはジョブ要約から、更新前の api・web・worker のタスク定義 ARN を取得する。記録がそろわなければ CloudTrail の `UpdateService` イベントを最後に確認した正常なランと照合する。3つの ARN のアカウント・リージョン・サービス系列・ACTIVE 状態を確かめ、各アプリのイメージを読み、api と worker が同じリリースの API イメージであることを確認する。
3. 運営 SSO で `aws sts get-caller-identity --profile PROFILE` を実行して対象アカウントを照合する。人の承認後、切り替わったサービスを対応する ARN に向け直す。サービスごとに以下の引数を置き換える。

   ```bash
   aws ecs update-service --profile PROFILE --region ap-northeast-1 \
     --cluster tp-teamN --service SERVICE --task-definition OLD_TASK_DEFINITION_ARN \
     --query 'service.{name:serviceName,taskDefinition:taskDefinition}'
   aws ecs wait services-stable --profile PROFILE --region ap-northeast-1 \
     --cluster tp-teamN --services api web worker
   aws ecs describe-services --profile PROFILE --region ap-northeast-1 \
     --cluster tp-teamN --services api web worker \
     --query 'services[].{service:serviceName,task:taskDefinition,desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].{task:taskDefinition,state:rolloutState}}'
   ```

4. 全3サービスが承認した ARN を向き、稼働数と要求数が一致し、保留タスクがなく、デプロイが1件で `COMPLETED` か確認する。稼働タスクの Digest、認証付き URL、既知の予約と売上を照合する。復旧対象はアプリの版。適用済みの DB マイグレーション、書き込まれたデータ、処理済みキューはそのまま残る（L-49・L-50）。DB の調査・復旧は運営が判断し、デプロイ復旧中に `ops/reset.sh` を流さない。

12/13 昼の[復旧記録](participant-cd-recovery-20261213.md)は過去の対応を記録したもの。今回の予行前にその復旧を再実行しない。12/14の予行後の公式初期化、障害条件、画面確認、SSOと自動配備の照合は[最終確認](final-check-1213.md)に従う。

### 運営 Terraform と同時に作業するとき

**今回の開催準備では、`ops/teams.sh` の計画が3サービスのいずれかを旧運営版に戻す場合、または反映先の完全ARNを確定できない場合は適用しない。** `--replace-participant-release` は今回の承認に含まれない。CD専用の `infra/participant-deploy` とアプリ全体の state を分けて扱う。

運営用 `ops/teams.sh` は保存した `plan.bin` をローカルで JSON 化し、参加者が反映した `task_definition` を上書きする差分を検査する。反映後に決まる `task_definition` も検査対象。意図的に運営版へ戻す場合は、対象チームの自動デプロイを止め、更新が落ち着くまで待つ。対象チーム・版・理由を明示して人の承認を取り、`ops/teams.sh apply --replace-participant-release teamN=<plan-ID>` で1チームずつ反映する。稼働版が計画時から変わった場合は plan を作り直す。`--fault-only` はコンテナ名で障害用サイドカーとアプリの版を照合し、参加者の Digest 版が動いている場合は計画を止める。競技中の例外的な変更には、稼働する版を保全する個別の承認済み計画を用意する。[計画の検査と保存](ops-tool.md#計画の検査plan-の表)

## 競技時間と緊急時の停止

- [日程正本](../ops/contest/schedule.json) の `deployStart` は12/13 20:02:36 JST。GitHub OIDCの信頼と発行済みセッションの両方で照合する。参加者SSOの `participantStart`、正式開幕、Watchは12/14 09:00 JSTを維持する。
- 予行の競合を防ぐため、別承認の上で12/13 23:45以上12/14 08:30未満だけ `DenyAllDuringRehearsal` を両方に適用する。事前に実行中・待機中のデプロイがなく、全組の版が安定していることを照合する。`deploy.yml` は有効なままとし、朝の手動再開は不要。未完了や競合が判明したら、個別の復旧判断まで新しい操作を止める。
- 12/15・16・17 は各 00:00 から拒否して 03:00 に再開する。12/18 00:00 JST から参加者の操作を拒否し、12/18 03:00 の競技終了後も拒否を続ける。参加者デプロイ用ロールの信頼は停止中の GitHub OIDC の引き受けを拒否し、同じロールの権限は発行済みセッションにも拒否を適用する。運営ロールと ECS タスク実行ロールは監視・最終負荷配信・採点・復旧に使う。[IAM の時刻条件](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html#condition-keys-currenttime)
- Team01〜05 の新設ロールと Team06 の既存ロールについて、Plan の時刻条件と AWS へ反映した信頼・権限を照合する。各一時停止の開始1秒前と開始時、終了1秒前と終了時、最終締め切りと競技終了時を確認する。運営は既存セッションに対する拒否、通常時のリポジトリ・Environment の信頼条件、チーム専用資源への権限も確認する。[最終確認の手順9b](final-check-1213.md#9b-参加者の-cicd-の再開を準備する割り当て動作確認の後)
- 各停止の前に運営が待機中・実行中のランと ECS の配置状態を確認する。停止前に受理された ECS 更新は AWS 側で進む場合がある。一部のサービスだけが更新された場合は運営 SSO の復旧手順で3サービスの版をそろえる。ECR イメージと旧タスク定義は復旧が終わるまで保持する。
- 緊急時は運営が対象リポジトリのデプロイワークフローを無効化し、待機中ランを取り消す。Terraform の信頼設定で新規引き受けを止める。既存セッションの停止を急ぐときは、運営が対象デプロイロールへ `Action: "*"`／`Resource: "*"` の無条件の明示的 Deny を独立したインラインポリシーとして追加し、適用を確認する。AWS 側の拒否を確認してから実行中ランを取り消し、ロールバックの要否を判断する。稼働中のアプリの実行ロールは保持する。[IAM ロールの既存セッションの停止](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_revoke-sessions.html)
- 競技終了後は各チームの CloudTrail で `AssumeRoleWithWebIdentity`・`RegisterTaskDefinition`・`UpdateService` を実行時刻とロール名で確認し、締め切り時点の版と照合する。予算通知、ECS タスク数のアラームと Fargate の利用枠で異常を監視する。AWS Budgets の通知は強制的な支出上限ではない。枠が通常のローリング更新に必要な台数を収容するか、Team06 の予行で確認する。

IAM はサービス・タスク定義系列・PassRole・チーム ECR を絞る。ワークフロー改変による自チーム内のタスク台数・構成の変更は、競技ルールと CloudTrail で管理する。通常のアプリのデプロイでは、運営が設定した台数・CPU／メモリ・ネットワーク・障害用同居コンテナを維持する。残存リスクは [課題台帳 L-48](contest-ledger.md) を参照。[ECS の IAM アクションと条件キー](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ecs.html)

## 運営による手動配備（Team06 の開始前予行・復旧）

<details>
<summary>以前の検証・手動配備案の控え。参加者の代理配備、障害時の代替受付、公式初期化後の参考組の更新には使用しない</summary>


競技開始前の Team06 予行では、運営 SSO の既存の権限で承認済みの運営 ECR イメージを配備して確認する。参加者デプロイロールの信頼と許可は全6チーム共通の競技時間に従う。

現在が参加者 ECR の Digest 版である場合は、デプロイを止め、稼働中の3サービスとタスク定義を記録する。必要な承認を得て、事前に照合した運営版の完全なタスク定義 ARN へ戻して安定を確認してから、手動配備の手順へ進む。復旧先は対象サービスと同じ系列で `ACTIVE`、実行ロールが対象イメージを取得できるものを使う。

運営用 `techcon` と `tp-team6` の SSO を使い、`AWS_PROFILE=techcon` を設定する。Terraform と `TP_OPS_OUT` は [運営ツールの手順](ops-tool.md#計画の検査plan-の表) に従い、保存先は同期されない Git 管理外のローカル専用領域にする。この手順で扱うのはアプリの版の変更。

```bash
# 1. 検査（参加者用の自動テストのうち API の型検査と画面の build。API のテストは参加者の Actions が緑かを人が見る）。落ちたら止まる
ops/participant-deploy.sh check <提出物の git フォルダ> <コミット> --base <配ったコミット> --env team6
#    Docker の中だけで動かす（入れるのは書き出した提出物 /w だけ。AWS・git・Docker の認証は入れない）。
#    --host（この PC で直接）は道具の自己試験用で、実提出には使わない（TP_ALLOW_HOST_BUILD=1 が無ければ止まる。12/9 GPT の再レビュー⑨：
#    参加者は npm の scripts・build の設定を書き換えられ、運営のユーザーの権限で動いてしまう）
# 2. イメージを作って運営の置き場へ（タグ p-team6-<コミット7桁>）。--run を付けなければ手順を出すだけ
ops/participant-deploy.sh build <提出物> <コミット> --env team6 --run        # 【承認】Docker
# 3. 計画（今の版を記録 → 今の入口の許可 IP を全部渡して ops/teams.sh plan → 計画の中身を検査）
ops/participant-deploy.sh plan team6 --tag p-team6-<7桁>
ops/teams.sh apply team6=<表の番号>                                         # 【承認】藤原さんか小鷹さんに表と検査を見せて OK の後
# 4. 確かめ（3つのサービスが同じ版・入れ替えの完了・入口の /api/health と / が 200。最大10分待つ）
ops/participant-deploy.sh verify team6 --tag p-team6-<7桁>
# 5. 戻す（最後に反映した〔apply を始めた〕計画の、反映の前の向け先へ。3. と同じ流れ。版が混ざっていても同じ記録から決める）
ops/participant-deploy.sh rollback team6        # または --to a9a4445（反映の前の向け先は ops/.out/team6/pdeploy/before-<計画の番号>.txt）
ops/teams.sh apply team6=<表の番号>                                         # 【承認】
ops/participant-deploy.sh verify team6 --tag <戻した版>
```

### 道具が止めるもの
| どこで | 止めるもの | 理由 |
|---|---|---|
| check | 配ったコミットの子孫でない・コミットをブランチ名で渡す | 後から動く名前で、検査したものと入れるものがずれない |
| check | Dockerfile・.dockerignore・nginx/ の変更 | イメージの作り方・入口の設定は運営の PC の Docker で動く。変えてよいかは**要決定** |
| check | 移行（migrations/）を足す（`--allow-migrations` が無ければ）・適用済みの移行の書き換えや削除（指定があっても） | 下の「DB の移行」 |
| check | 型検査・build が落ちる | 記録（`check-<コミット>.ok`）を残さない＝build に進めない |
| check | 変えたファイルを読めない（git diff の失敗） | 「変えたファイル0件」で進まない（12/9 GPT の再レビュー⑩） |
| build | 検査の記録が無い・検査したときと中身（tree）が違う・置き場に api と web の片方だけある・**検査の記録が Docker の中の検査でない**（`where=host` は TP_ALLOW_HOST_BUILD=1 の自己試験だけ。12/9 ⑩） | |
| plan | team6 のアカウントに入っていない・3つのサービスの版がそろっていない | |
| plan | 入口の許可に /32・80 番でない規則がある・規則が無い | `teams.sh plan` は並べた IP 以外を外す。**今の許可を AWS で読んで全部渡す**（12/8 の team6 は4つ） |
| plan | **計画が「タスク定義3つの入れ替え（イメージだけ）とサービス3つの向け先の更新」以外を含む** | `ops/lib/check-deploy-plan.cjs` が計画の JSON の中身を見る：タスク定義はイメージ以外（環境変数・役割・CPU・ログ）が1つも変わらないこと、サービスは向け先以外が変わらないこと、他の資源（DB・キャッシュ・ユーザープール・入口の許可…）は1つも動かないこと。NG なら計画を消す（反映できない） |
| plan | 計画の検査そのものが動かない | 12/8 本物の計画で、node がパスを読めずに落ちたのを「要確認」と取り違えて進んだ（直した。検査を足した） |
| plan | **計画の形が欠けている・確かめられない**（12/9 GPT の再レビュー⑨で直した） | 変更の行に actions が無い・before/after/after_unknown が無い・ECS の6つの資源が計画に無い・設定（configuration）でサービスの向け先が自分の系列のタスク定義（`aws_ecs_task_definition.<名前>.arn`）でない → NG（「変更なし」にしない）。反映まで決まらない値（after_unknown）は、タスク定義の ARN・番号など provider が計算する項目と、サービスの向け先だけ許す（ネットワーク・台数などが未確定なら NG）。サービスの向け先は「同じ計画で作り直す自分の系列のタスク定義」でなければ NG（無関係な定義の ARN を直接書く計画を止める） |
| plan | **許可した未確定の値でブロックごと隠す・「変更なし」でサービスの向け先を見ない・正しい一部だけの戻しを止める**（12/9 GPT の再レビュー⑩で直した） | 未確定は許可した葉の項目（例 `volume[].configure_at_launch`）だけを比べずに、同じブロックのほかの値（ボリュームの名前・パス）は比べる。no-op の行も形（after・ARN・向け先）を確かめる。サービスは1つずつ、計画の後に指定の版のタスク定義を向くかで見る：入れ替え（作り直すタスク定義に付いていく）／向け直し（作り直さない Terraform のタスク定義へ戻す＝要確認）／そのまま（no-op で、もう指定の版のタスク定義を向いている）。3つとも「そのまま」なら変更なし。途中で止まった後に api だけ戻す計画も通る |
| plan | イメージが承認した置き場のものでない | `<運営アカウント>.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/<api\|web>:<タグ>` と完全に一致しなければ NG（タグの末尾だけでは判定しない。12/9） |
| teams.sh plan | 参加者の版（p-teamN-…）を別のチームに入れる | タグの形で止める（12/8 に足した） |

- 事業者別の管理画面（partner_portal）は、今のタスク定義の値に合わせて渡す（版だけ替えて、ほかを変えない）。
- 台数が自動で増えている最中は、計画が「台数が戻る」を含む（判定 要確認）。負荷の最中なら待つ。
- 記録は `ops/.out/team6/pdeploy/`（git に入らない）：`history`（いつ・どの版からどの版へ・判定）、`check-*.ok`、`plan.json`（計画の中身。画面・git に出さない）。
- 戻り先は「**最後に反映した（apply を始めた）計画**の、反映の前の向け先」（12/9 GPT の再レビュー⑩。前は「最後に作った計画」の前の版で、作っただけの計画が実際の記録を覆えた）。反映した計画は `ops/teams.sh` が残すファイル（反映中は `ops/.out/<環境>/plan.inuse.bin`・反映の後は `plan.used`）の指紋＝計画の番号で分かり、その番号の `before-<番号>.txt` を読む。次のときは当て推量せず `--to` を求める：反映した計画が無い・その番号の `before-` が無い・`history` に同じ番号の行が無い・最後に反映したのが戻しの計画（2回目の rollback が参加者の版へ「進める」のを防ぐ。12/8）・`before-` の見出しの番号が合わない・3行（api・web・worker、それぞれ自分の系列 `tp-<環境>-<api|web|worker>` のタスク定義、運営の置き場のイメージ）でない＝壊れている・反映の前から版が混ざっていた・**記録どうしが食い違う**（`history` の計画の行の反映前の版と `before-` の版が違う、`history` の state の行のサービス別の ARN と `before-` の ARN が違う、state の行が無い。12/9 GPT の再レビュー⑪）。
- **反映中の印（`plan.inuse.bin`）が残っているとき**は自動では戻り先を選ばない（12/9 ⑪）。反映がまだ動いているのか、途中で止まったのかが確定しないため。道具は記録を突き合わせたうえで「記録の戻り先は --to <版>」と案内して止まる。人が `apply` の画面・プロセスが終わっていること（`ops/teams.sh status <環境>` で入れ替えが進んでいないこと）を確かめてから、`rollback <環境> --to <案内の版>` で戻す。
- **一部だけ入れ替わったとき**（api だけ新しい版、web・worker が前の版など。反映が途中で止まった・ECS が一部だけ自動で戻した）：入れる計画（plan）は止める。rollback は、反映を始めた計画の前の向け先を記録から割り出して案内する。反映が途中で止まった場合は反映中の印が残るので、人が止まったことを確かめて `--to` で戻す（12/9 ⑪）。もう前の版のサービスはそのまま、残り1〜3つだけ戻す計画も検査が通す（12/9 ⑩）。計画のたびに、反映の前の向け先（サービスごとのタスク定義の ARN とイメージ）を `before-<計画の番号>.txt` と `history` の state の行に残す（12/9 GPT の再レビュー⑨）。
- **版を戻しても戻らないもの**：入れていた間に書かれた予約・取り消し・問い合わせ・口コミ（DB の行）、処理済みのキュー（支払いの後処理・売上の集計など worker が済ませたもの）、足した DB の移行（下の「DB の移行」）。戻すのはアプリの版だけで、DB・キューはそのまま。参加者の版が壊したデータを直すなら、初期化（`ops/reset.sh`。全部消える）かどうかを人が決める。
- verify は置き場まで比べる（運営の置き場の travel-pulse/api・web の指定のタグか）。手動配備の参加者版は `p-team6-<7桁>`。

### 12/8 に手元で確かめたこと（Docker と apply を除く）
- `ops/participant-deploy.sh plan team6 --tag 712e0e1`（運営の前の版を参加者の版の代わりに使った）を本物の team6 で流した：
  今の版 a9a4445・入口の許可4つを読んで計画し、`ops/teams.sh` の表（作る3・変える3・消す3・要確認）と、中身の検査で「イメージだけ」を確かめた。
  計画は反映せずに消した。
- 偽物の AWS での検査：`bash ops/test/participant-deploy-test.sh`（CI の ledger-check でも回る）。

</details>
