# 2026年12月14日　予行後の公式初期化

**14日00時26分更新。** 00時の公式予行は未開始。現在の03時予約は日次専用の第2形式で、完全初期化を許可しない。読取確認は `ops/reset/opening-check.mjs` が見本、旧予行・今回予行・正式または不明の予約、見本欠落、在庫、価格、取引、Watchの54件とDB受付番号53件を照合する。競合、旧予行残存、応答不明時には既存タスクと証跡を確認し、DB初期化とB0の再実行は行わない。

以下は、14日の公式予行が正常終了し、売上採点を保全し、日次・配信・完全初期化をすべて許可した第1形式に限る。今回の包括承認は各手順での人的再確認に適用する。復旧点、固定版、時刻、競合と全組の予約帰属検査は省略できない。実機の参加5組ではSSOのポリシー一覧と本文の読取が許可されていないため、この経路には入れない。15〜18日の運営処理はチーム側の変更禁止。

この経路は夜間後処理から呼び出す。対象は通常の Team01〜06。12月13日21時の初期化と重ねない。実行の前に旧予約を保留し、この予行後のデータ削除、在庫版、復旧点とロールの承認対象を照合する。13日夜の手動承認を流用しない。リポジトリへの追加だけでは起動しない。

## 時刻と適用範囲

- 時刻は日本時間。予行は14日00時から03時。全組の停止、台帳・集計結果の保全、参加者操作の制限、復旧点を確認後に、最大3組ずつ初期化する。実行可能な日の正本は ops/contest/schedule.json。
- 14日03時から08時30分までの間だけ受け付ける。承認済みの1組あたり所要時間 estimatedRemainingMs を加味し、残時間不足なら停止する。親は残り組数を含めて判断し、個別処理も台数変更前とDB変更前に再確認する。09時からの参加者作業に重ねない。
- 14日以外の後処理からは呼ばない。正式4夜のDB、キュー、台帳、改修・配備を変更しない。順位確定は初期化の承認にならない。
- 既存の手動制御は維持する。この経路では --during-contest、--seed-b0-only、--check、master と組み合わせられない。ローカルPCのSSO、認証情報ファイル、時刻の差し替えは使用しない。

## 運営タスクと固定入力

親の夜間処理が各組の実行IDを指定して ops/reset.sh を呼ぶ。引数は対象名、--yes=同名、--seed-b0、--central-health、--after-rehearsal=rh-20261214-0000-teamN の5つ。teamN の N は 1〜6。親が送信要求を記録してから起動し、終了コードと保存ファイルを照合する。

運営アカウント 481116707014 の東京リージョンで travel-pulse-nightly-maintenance-rehearsal タスクロールを使用。各組では tp-teamN-nightly-reset の引受セッションを3600秒で要求する。AWS CLI の EcsContainer 認証元から期限前に再取得できる構成にする。プロファイルはタスクの一時ディレクトリに作る。長期キーは使わず、認証キャッシュをEFSや承認ファイルに残さない。STS、環境表、確認済みアカウント表とアカウント名を照合する。

承認・保全・在庫の入力は同一の運営S3バケットの maintenance/2026-12-14/ 配下。各ファイルについて保存版IDとバイト列のSHA-256の両方を照合する。

| ファイル | 指定元と確認事項 |
| --- | --- |
| approval.json | TP_MAINT_BUCKET、TP_MAINT_KEY、TP_MAINT_VERSION、TP_MAINT_SHA256。承認ID、日程、旧予約の保留、運営ロール、全6組のID・アカウント・ロール・DB・復旧点、所要時間、在庫版、中央ヘルス定義を照合 |
| prepared.json | TP_PREPARED_VERSION、TP_PREPARED_SHA256。親が実機状態を照会し、全ランナー停止、各台帳とマニフェストの版・ハッシュ、採点保存、参加者操作制限、全復旧点の利用可能を記録 |
| inventory.json | 承認の inventory にある bucket、key、versionId、sha256。予行前と同じ版の在庫・価格・セール枠を使用 |

全6組の main への1文字変更と自動配備を確認してから、運営の証跡をもとに下表を各組の `teams.teamN` に固定する。後処理中にアプリのタスク定義を切り替えない。

| 項目 | 固定値の根拠 |
| --- | --- |
| `headSha` | 各組の push に対応した deploy.yml 成功時の完全な40桁のコミットSHA。配布ソースの同一性を別途確認する |
| `taskDefinitions` と `imageDigests` | api、web、worker は上記実行の完全ARNと全稼働タスクの Digest。自組の ECR の api と web を照合し、worker は api と同一。watch は既存の運営定義と Digest |
| `resetApi.taskDefinitionArn` と `resetApi.imageDigest` | 配備前に照合した同じ組の運営API。既存の運営用 RunTask と PassRole が許可する単発タスクに固定し、読み取り専用の preview で稼働 Digest を検査してからDBを変更する |

health は [中央確認の手順](../ops/reset/central-health.md) の targets オブジェクト、taskDefinitionArn、definitionHash。Team06を含め全組の見張りの WATCH_START が14日09時、WATCH_WRITES が1、通常起動が5分おきであることを事前に照合する。既に見張りの書き込みが始まっている環境では実行しない。

## 確認の順序

1. 対象と同じDBの手動スナップショット tp-teamN-nightly-20261214 が03時以降に作られ、利用可能であることを確認する。ECSの配備と稼働数、API・WebのALBターゲット、Watchの定義とDB接続先、障害条件、SQS・DLQ、自動増減の範囲を照合する。
2. EFSの個別領域を排他的に確保する。読み取り専用の一時タスクで、全予約が見本または今回の組の予行ID・冪等キーに対応することを照合する。正式予約や他組の予約を見つけたら台数変更前に停止する。
3. 既存の初期化手順でAPIとWorkerを停止し、停止状態とキューの空きを再確認する。予行に限ってキューを初期化する。DBのトランザクション内でも正式予約が無いことを確認し、見本と固定在庫を復元する。
4. 台数を復帰し、直後と180秒後の件数に差がないこと、中央運営タスクからの /api/health 応答が200であることを照合する。
5. DB復帰後に一度だけ Watch の reset-clear、続けて seed-b0 を実行する。通常の見張りによる配信開始前に終了させる。台本4件と背景50件、DBの53件の問い合わせと施設連絡1件、S3の送達状態・受付番号集合、料金・在庫・売上、公式イメージ、全サービスの稼働と障害条件を再検証する。既存分が混じる場合は成功扱いしない。

## 永続記録と中断時

EFSの /ledger/maintenance/2026-12-14/teamN/ は各組専用。事前に別のファイルを置かない。

| 記録 | 意味 |
| --- | --- |
| claim.json、env.lock | 一度きりの処理の識別情報と既存の環境ロック |
| initial.json、reset.orig、original-capacity | 変更前のアプリケーション、課題、キュー、台数。台数は成功後も保存 |
| reset.unsafe、reset.dbtask | DBの復帰が未確認、または書込タスクの停止が未確認 |
| 各工程の .request、.task、.unknown.json | 起動要求、タスクARN、応答不明時の照会結果 |
| preview.json、reset.json、checked.json、post-b0.json、delivery.json | DBの変更前・直後・3分後・B0後の照合結果。delivery.json は受付番号集合のハッシュ |
| reset-health-実行ID/verified.json、verified.json、reset.status | 中央からの確認、全体の確認結果、既存の終了状態 |
| reset.log、実行ID-工程.error | 進行状況や停止理由。タスクの起動前などでは一部ファイルがない場合がある |

親は verified.json の対象・承認・保全版・復旧点・B0・中央確認と reset.status の OK を両方確認する。記録が途切れた場合は自動再送しない。先にECSの稼働・停止タスク、CloudWatch Logs、RDS復旧点、S3送達記録と保存台数を突き合わせる。DB復帰が不明ならAPIとWorkerは停止を維持する。B0だけが未確認ならDB初期化からやり直さない。記録を消して再開せず、運営責任者の判断と別途の復旧承認を得る。

## ローカル確認

次の検査はAWS実機・DBに接続しない。実機での権限、時刻、通信と所要時間は別に確認する。

~~~sh
node --test ops/reset/after-rehearsal.test.mjs ops/reset/central-health.test.mjs
bash ops/test/after-rehearsal-test.sh
bash ops/test/reset-test.sh
~~~
