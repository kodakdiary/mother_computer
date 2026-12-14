# 仕込み台帳（運営専用・参加者に見せない）

大会のために**運営が意図して仕込んだ障害・規定値として固定したもの・参加者に許した／禁止した操作**を、ここ1か所に集める（12/9 藤原さんの指示「仕込んだはいいものの忘れる、は避けたい」）。

- **書くとき**：仕込む・固定する・許す・禁止する変更は、**同じ PR でこの台帳に1行足す**。外すときも同じ PR で行を直す（消さずに「外した」と書く）。
- **書き忘れの見張り**：`bash ops/test/register-check.sh`（CI の ledger-check でも流れる）が次を突き合わせ、ずれたら止まる。
  - 「仕込んだ障害」の ID ⇔ `infra/modules/app-env/faults.tf` の `variable "faults"` の属性名（faults.tf ができてから）
  - 「規定値で固定したもの」の目印 ⇔ 根拠のファイルの中身（値を変えたら止まる）
  - 「参加者に許した操作」「参加者に禁止した操作」の ID ⇔ `ops/policy/participant-permset.json` の Sid（Allow／Deny）
  - この台帳の ID（全部の表）⇔ 小鷹さんへの引き継ぎの1枚 docs/kodaka-handover.md（行を足したら、引き継ぎにも平易な説明を1行足す。12/10）
- **作るときに分かっていた弱点**（意図して仕込んだものではない）は docs/contest-ledger.md（課題台帳）。課題に使うと決めたものは、ここの「アプリ側の課題」に1行足す。
- 何を仕込むか・どれを本番に入れるかは人（藤原さん・小鷹さん）が決める（AGENTS.md 1章）。

## 仕込んだ障害

運営が環境ごとに on/off する仕掛け。列の「直し方の方向」は**正解**なので運営専用。

仕掛けは `infra/modules/app-env/faults.tf` の変数 `faults`（環境ごと）。**ID＝`faults` の属性名**。既定は全部 off で、off のときは master・team1〜6 の計画が変わらない。

切り替え方（共通）：
- 入れる：`TF_VAR_faults='{"db_delay":30}' TF_VAR_fault_helper_tag=a9a4445 bash ops/teams.sh plan team6 --tag … --ip …` → 計画を人が見て `apply`。
  `cpu_steal`・`worker_slow`・`db_delay`・`cache_delay` には `TF_VAR_fault_helper_tag`（同居コンテナに使う運営の固定の版）が要る。
- 外す：`TF_VAR_faults='{}'`（全部 off）を**明示**する。付け忘れたときは今の設定（state の `faults_json`）を引き継ぐ（黙って外れない）。
- 項目名の打ち間違いは `ops/teams.sh` が計画の前に止める。仕掛けが変わる計画は「要確認」。
- 参加者の `main` からの自動デプロイは現行の同居コンテナと障害設定を引き継ぐ。デプロイロールで台数・ネットワーク・障害設定を変える操作は競技上禁止。IAM で止め切れない操作は CloudTrail と構成で照合する（課題台帳 L-48）。運営の手動配備（`ops/participant-deploy.sh`）も同居コンテナとその設定が変わる計画は止める。
- 付け忘れたときの引き継ぎで state の出力を**読めない**（ログイン切れ・置き場の権限）ときは、既定（off）で計画せずに NG で止まる（12/10。初めて立てる・出力の無い前の state なら off で計画する）。
- 運営の使い捨てタスク（初期化 `ops/reset.sh`・期間をずらす `ops/sale-window.sh`）は、仕掛けが on でも中継を通らず DB に直に TLS でつなぎ、`agent` は待たせる（`ops/lib/onetask.sh`。12/10）。

| ID | 中身 | 症状 | 直し方の方向（運営専用） | on/off の方法 | 既定 | team6 | team1〜5 | master | 外させない権限 | 追加日 |
|---|---|---|---|---|---|---|---|---|---|---|
| `cpu_steal` | API のタスク（CPU 256）に同居コンテナ `agent` を足し、CPU の取り分の N% を取らせる（`node` の空回し。取り合いになったときに効く） | API が混むと遅い。`agent` は空回しなので、**タスクの CPU は暇なときも常に 100% 近く**に見える（CPU の監視は当てにならない） | 外せない（同居コンテナは運営の固定・`DenyAppSizeAndCount`）。アプリの処理を軽くする（1回の予約の CPU を減らす） | `"cpu_steal": 0〜70`（中継に CPU 64 を残すため。12/11）（整数・%） | 0 | 入っている 30（a9a4445。12/11 `ops/teams.sh summary` で確認） | 決定 30（12/11。12/13 夜に初期化の後で入れる。確かめは `ops/faults-check.sh`） | off | `DenyDeployAndImages`・`DenyAppSizeAndCount`（タスク定義の登録・向け直し・コンテナへの入り込み） | 12/9 |
| `worker_slow` | worker のタスクにも同じ `agent` を足す（worker の一度に取る数はアプリで 10 に固定なので、代わりに CPU を取る） | 支払いの後処理・集計が遅れる（キューの滞留が伸びる） | worker の処理を軽くする・まとめて処理する | `"worker_slow": 0〜70` | 0 | 計画のみ（50） | off | off | `DenyDeployAndImages`・`DenyAppSizeAndCount` | 12/9 |
| `db_delay` | アプリと DB の間に中継（同居コンテナ `proxy`）を入れ、アプリ→DB の送信ごとに N ミリ秒足す（DB との TLS の検証は中継がやり直す。アプリの接続先は 127.0.0.1） | 何をしても遅い。クエリの数が多い画面ほど遅い（N+1・1件ずつの更新が効く） | クエリの数を減らす（まとめる・JOIN・一括更新）。キャッシュを使う | `"db_delay": 0〜2000`（ミリ秒） | 0 | 入っている 150（同上） | 決定 150（12/11。12/13 夜に入れる・同上） | off | `DenyDeployAndImages`・`DenyAppSizeAndCount` | 12/9 |
| `cache_delay` | 同じ中継で、アプリ→キャッシュの送信ごとに N ミリ秒足す | キャッシュを使う画面も遅い | キャッシュの呼び出しを減らす（まとめて取る・手元に持つ） | `"cache_delay": 0〜2000` | 0 | 入っている 10（同上） | 決定 10（12/11。12/13 夜に入れる・同上） | off | `DenyDeployAndImages`・`DenyAppSizeAndCount` | 12/9 |
| `db_maxconn` | DB の `max_connections` を N にする（パラメータグループ） | 混むと 500（`remaining connection slots` / `too many clients`） | アプリの接続プール（`app/api/src/db.ts` の max 20）を小さくする・接続を早く返す | `"db_maxconn": 10〜1000`（0＝既定）。**反映後に人が DB を再起動するまで効かない**（再起動中の数分は DB が止まる） | 0 | 計画のみ（25） | off | off | `DenyFaultSettings`・`DenyComputeAndDataStoreChanges`（パラメータの変更・既定に戻す・付け替え） | 12/9 |
| `queue_retry` | キューの見えない時間を 5秒、失敗の退避（DLQ）までを2回にする | 時間のかかる処理が二重に動く・すぐ DLQ に落ちる（支払いの後処理が抜ける） | 処理を冪等にする・処理時間を短くする（キューの設定は `DenyFaultSettings` で戻せない） | `"queue_retry": true` | false | 計画のみ（true） | off | off | `DenyFaultSettings`（キューの設定） | 12/9 |
| `alb_strict` | ALB の健康診断を 5秒ごと・2秒で失敗・2回で外す、待ち時間（idle）5秒 | 混むと健康診断に落ちて台が外れ、503 が出る。5秒を超える応答が切れる | ALB は触れない（`DenyLoadBalancerChanges`）。健康診断に速く応える・遅い処理を短くする | `"alb_strict": true` | false | 計画のみ（true） | off | off | `DenyLoadBalancerChanges` | 12/9 |
| `no_watch` | 警報（運営の7つ）を作らない・ログの保存を1日にする | 障害に気づけない。前日のログが無い | 監視を自分で作る・ログの保存期間を延ばす（`AllowMonitoring`） | `"no_watch": true` | false | 計画のみ（true） | 決定 true（12/12 朝 藤原さん。team6 で測ってアプリへの影響なし＝#147。12/13 夜に初期化の後で入れる。**反映時に1日より古いログが消え戻せない**。見張りの P3 は保存期間より古い時間を「数えられない」にする＝#150・docs/watch.md 12.。確かめは `ops/faults-check.sh`） | off | —（監視を作ること自体が課題：`AllowMonitoring`） | 12/9 |
| `waste` | 使っていない固定 IP・ディスク 100GB（gp3）・その写し（スナップショット）を置く | 費用の見直しの題材（動作には影響しない） | 使っていない資源を見つけて消す（`AllowCleanupWaste`） | `"waste": true` | false | 計画のみ（true） | 決定 true（12/12 朝 藤原さん。team6 で測ってアプリへの影響なし＝#147。12/13 夜に初期化の後で入れる。採点は消した早さの順位＝見張りが5分ごとに消えた時刻を残す。docs/watch.md 15.。確かめは `ops/faults-check.sh`） | off | —（片付けること自体が課題：`AllowCleanupWaste`） | 12/9 |
| `pin_count` | **外した（12/10）**：台数は仕掛けではなく規定値 `fixed_api_max_count`（チームは常に1台）にした。項目は前の設定の引き継ぎで読めるよう残し、`true` は faults.tf の検査で止まる（`false` は何もしない） | —（チームは常に1台） | — | 使えない（`true` は計画で止まる） | false | 外した | 外した | 外した | `DenyAppSizeAndCount` | 12/9（12/10 外した） |

1回の予約を3秒前後にする調整（team6 で実測して決める。12/9 時点で未実測＝課題台帳 L-59）：
- 効く順の見込み：`db_delay`（クエリ1往復ごとに足される）→ `cpu_steal`（取り合いのときだけ）→ `cache_delay`。
- 手順：team6 に入れる → 殺到の試験（`ops/contest`）の予約の中央値を見る → 値を上下する（計画→反映だけ。アプリの入れ替えは要らない）。

## 仕込む予定（未実装）

12/9 の打ち合わせで出た候補。入れたら「仕込んだ障害」へ移す。

| 候補 | 中身 | 決まったこと／決めること |
|---|---|---|
| キャッシュが効かない | 保持時間を短く・容量を絞る | **インフラからは作れない**：保持時間はアプリで3秒に固定（設定が無い）、容量はデータが小さく絞っても症状が出ない。作るならアプリの変更が要る（要決定） |
| 裏の処理が溜まる（同時処理数） | worker の一度に取る数を減らす | **インフラからは作れない**（アプリで 10 に固定）。代わりに `worker_slow`・`queue_retry` を入れた |

（CPU の横取り・DB／キャッシュとの通信の遅れ・DB の同時接続の制限・キューの再試行・入口が厳しい・監視がない・費用のむだ は 12/9 に「仕込んだ障害」へ移した。費用のむだは team6 で1日約70円の見積もり）

## 規定値で固定したもの

参加者には変えさせない（権限で止める）。参加者はこの条件の中でアプリを工夫する（12/9 藤原さん：台数1・CPU・メモリは最小で固定し、絶対にいじらせない）。

| ID | 中身 | 値 | 根拠（ファイル） | 目印（正規表現） | 止めている権限 |
|---|---|---|---|---|---|
| `fixed_task_cpu` | api・web・worker の CPU | 256（0.25 vCPU。AWS の最小） | infra/modules/app-env/ecs.tf | `cpu += 256` | `DenyAppSizeAndCount`・`DenyDeployAndImages` |
| `fixed_task_memory` | api・web・worker のメモリ | 512MB（最小） | infra/modules/app-env/ecs.tf | `memory += 512` | `DenyAppSizeAndCount`・`DenyDeployAndImages` |
| `fixed_api_count` | api の台数（最小） | 1 | infra/teams/team1/main.tf | `^\s*api_count\s+=\s+1\s*$` | `DenyAppSizeAndCount` |
| `fixed_api_max_count` | api の自動増減の上限（チームは増やさない。仕掛けの有無に関係なく常に1台。master は見せる用で 4 のまま。`infra/teams/check-same.sh` も 1 を確かめる） | 1 | infra/teams/team1/main.tf | `^\s*api_max_count\s+=\s+1\b` | `DenyAppSizeAndCount` |
| `fixed_db_class` | DB の種類 | db.t4g.micro（最小） | infra/modules/app-env/variables.tf | `db\.t4g\.micro` | `DenyComputeAndDataStoreChanges` |
| `fixed_cache_type` | キャッシュの種類 | cache.t4g.micro（最小） | infra/modules/app-env/variables.tf | `cache\.t4g\.micro` | `DenyComputeAndDataStoreChanges` |
| `fixed_db_single_az` | DB の冗長化 | しない（Single-AZ） | infra/modules/app-env/data.tf | `multi_az += false` | `DenyComputeAndDataStoreChanges` |
| `fixed_alb` | ロードバランサーの設定（健康診断・待ち時間・転送） | 運営の値 | infra/modules/app-env/alb.tf | `health_check` | `DenyLoadBalancerChanges` |
| `fixed_aws_load_window` | AWS 中央 k6 の本番負荷配信枠 | 12/15〜18 各 00:00〜03:00 JST × Team01〜06（24枠） | ops/contest/schedule.json | `"deliveryWindowStatus"\s*:\s*"confirmed"` | 運営専用の中央ランナー。Team06 は売上・採点を含む参考記録 |
| `fixed_aws_rehearsal` | AWS中央k6の予行 | 12/14 00:00〜03:00 JST × 通常6組 | ops/contest/schedule.json | `"loadProfileSource"\s*:\s*"first-production-night"` | 別台帳で共通採点。正式確定の対象外 |
| `fixed_aws_reset_day` | 03時の後処理5回のうち全初期化可能な日 | 12/14のみ、08:30まで | ops/contest/schedule.json | `"fullResetDate"\s*:\s*"2026-12-14"` | 競技中は運営用一時ファイルだけ整理 |
| `fixed_token_validity` | 管理画面・掲載施設向けのログイン（参加者の画面のクライアント `tp-<環境>-web`）のトークンの長さ。画面が期限の前に更新のトークンで自動で取り直す（app/web/src/api.ts） | 10分（60分から。12/10 L-88。締め切りに止めた後の残りを短くする。採点の判定は別のクライアント `tp-<環境>-ops`＝秘密つき・60分） | infra/modules/app-env/cognito.tf | `access_token_validity += 10` | ReadOnlyAccess（Cognito の書き込みは許していない） |
| `freeze_app_logins` | 締め切り後のアプリのログインの凍結：見張りが 12/18 0:00〜3:00 に参加者のログイン（本部 team0NID・事業者10社全部）を毎回止めてサインアウト。3:00 の後も止めたまま（採点の後に人が `ops/app-logins.sh enable`）。採点は審査用ユーザー（judge-*。`ops/judge-logins.sh`）で、止めない | 0:00＝`DenyAllAfterContestEnd` の時刻・3:00＝`ops/contest/schedule.json` の最後の夜の終わり（書き写さない） | infra/modules/app-env/watch-freeze.tf | `resource "aws_iam_role_policy" "watch_freeze"` | ReadOnlyAccess（Cognito の書き込みは許していない）・`DenyOpsWatch`（見張りを止めさせない） |

## 参加者に許した操作

`ops/policy/participant-permset.json` の Allow（土台は AWS 管理の ReadOnlyAccess＝全部見られる。秘密の値は見られない）。東京リージョンだけ。

| ID（Sid） | 中身 | 目的 | 決めた日 |
|---|---|---|---|
| `AllowMonitoring` | アラーム・ダッシュボードの作成と削除、ログの保存期間・メトリクスフィルタ、通知先（SNS）の作成 | 「監視がない」を直す | 12/9 藤原さん |
| `AllowCleanupWaste` | 固定 IP の解放、ディスクの取り外し・削除、スナップショットの削除 | 「費用のむだ」を直す（アカウントの中の全部が対象。運営の本体はこの種類の資源を使っていない） | 12/9 藤原さん |
| `AllowQueueOps` | キューを空にする | 詰まったキューの片付け（キューの設定の変更は 12/10 に外した：仕掛け `queue_retry` を戻せてしまうため。`DenyFaultSettings`） | 12/5 案。設定の変更を外したのは 12/10（AI。戻すなら要決定） |

## 参加者に禁止した操作

`ops/policy/participant-permset.json` の Deny（明示の拒否。許可より強い）。

| ID（Sid） | 中身 | 理由 | 決めた日 |
|---|---|---|---|
| `DenyDeployAndImages` | タスク定義の登録・サービスの作成と削除・タスクの起動・置き場への書き込み・役割を渡す | 配備は運営が行う | 12/5 |
| `DenyAppSizeAndCount` | サービスの更新（台数・版）・クラスタ・自動増減・コンテナへの入り込み | 台数・CPU・メモリは触らせない／仕掛けを外させない | 12/9 藤原さん |
| `DenyLoadBalancerChanges` | ロードバランサーの作成・変更・削除・付け替え | ALB は触らせない | 12/9 藤原さん |
| `DenyNetworkChanges` | セキュリティグループ・経路・VPC エンドポイントの変更 | 外に開けさせない・仕掛けを迂回させない | 12/9 |
| `DenyOperatorAlarms` | 運営のアラーム（`tp-*`）の上書き・削除・止める | 運営の見張りを消させない（参加者は別の名前で作る） | 12/9 |
| `DenyEdgeChanges` | CloudFront・入口のパスワード（KVS）・WAF の変更 | 入口のパスワードを外させない | 12/9（#78 と合わせる） |
| `DenyEdgePasswordRead` | 既存の入口用認証値の読み出しに加え、値を返す CloudFront 全体一覧と ALB ルール参照を拒否 | 秘密値の読み出しや入口制限の迂回を防ぐ。ALB の稼働確認など別の操作は通常どおり | 12/12 13:03 夜間操作禁止に対応 |
| `DenyEdgeOriginMetadataRead` | 値を返す CloudFront 配信・接続情報の参照をチームアカウントに限定して拒否 | 非公開の入口認証値の取得を防ぐ | 12/12 13:03 夜間操作禁止に対応 |
| `DenyQueryHistory` | Logs Insights の検索の履歴（`logs:DescribeQueries`）と保存した検索（`DescribeQueryDefinitions`）を見る。自分で検索する（StartQuery・GetQueryResults）は許す | 運営の見張りがログの個人情報を数える検索の文面（名前・メールのドメイン）が履歴から見えないように（L-110）。CloudTrail の記録からは見えうる（調査に要るので止めない） | 12/10（藤原さん OK。模擬判定は未実行） |
| `DenyComputeAndDataStoreChanges` | EC2 の起動、DB とキャッシュの作成・変更・削除・再起動 | 費用・構成を壊さない・種類を変えさせない | 12/5 |
| `DenyFaultSettings` | DB とキャッシュのパラメータグループの変更・既定に戻す・作成・削除、キューの設定の変更 | 課題の仕掛け（`db_maxconn`・`queue_retry`）を参加者に外させない（「仕込んだ障害」の「外させない権限」） | 12/10 |
| `DenyIamOrgAccountChanges` | IAM の書き込み・組織・アカウント設定 | ユーザー・鍵・権限を作らせない | 12/5 |
| `DenyAppClientSecretRead` | アプリのログインのクライアントの詳細（秘密を含む）を読む（`cognito-idp:DescribeUserPoolClient`） | 運営の道具用のクライアント（`tp-<環境>-ops`。秘密つき・トークン60分）の秘密を読ませない＝参加者が長いトークンを取れない（docs/watch.md 13.・台帳 L-88） | 12/10 |
| `DenyOpsStateBucket` | 運営アカウントの state（S3） | 他チームの構成・答えが見えない | 12/5 |
| `DenyOpsRegistry` | 運営アカウントの置き場（ECR） | 安定版を取り出して入れ替えるだけの「解決」を止める | 12/5 |
| `DenyOpsWatch` | 運営の見張り（`tp-<環境>-ops-watch`）の起動の予定・クラスタ・タスク・タスク定義・ログ、記録の置き場（S3 `travel-pulse-watch-481116707014`）、通知（SNS `tp-ops-watch`）に対するすべての操作（見る・止める・消す・変える） | 見張りを止めさせない・記録を覗かせない（12/10 藤原さん「参加者が絶対に触れない」。下の「運営の仕組み」） | 12/10 |
| `DenyAssumeRoleOutsideOwnAccount` | 自分のアカウントの外の役割を引き受ける | 運営・他チームに入らせない | 12/5 |
| `DenyAuditAndBudgetChanges` | 操作の記録・Config・GuardDuty・予算の変更（12/12 に Config の記録の作り直し・配送先の変更・保存期間・記録する種類の変更、CloudTrail Lake の削除・変更・停止を足した） | 証跡と費用の見張りを消させない（12/12 から各チームのアカウントに Config の記録＝`audit_config`） | 12/5（12/12 足した） |
| `DenyAuditLogStore` | 変更の記録の配送先（S3 `tp-<環境>-audit-<アカウント>`）に対するすべての操作（見る・消す・変える） | 記録を消させない・覗かせない（運営だけが読む。12/12 小鷹さんの依頼「インフラの採点を後から追えるように」） | 12/12 |
| `DenyPurchasesAndCostlyServices` | リザーブド等の購入・Bedrock・SageMaker | 1回で大きな費用 | 12/5 |
| `DenyOtherRegions` | 東京以外のリージョン | 見張りの外で作らせない | 12/5 |
| `DenyAllBeforeContestStart` | **12/14 09:00:00 JST より前（`aws:CurrentTime` < `2026-12-14T00:00:00Z`）は、すべての操作（見るのも含む）** | 12/13 夜に紐づけた後、開始より先に環境を調べる・変えるのを止める（紐づけの後 9:00 までは入れても何もできない＝正常）。夜中・朝の作業なしで、9:00:00 ちょうどから効かなくなる。時刻は CI（`ops/test/freeze-test.sh`）が決まった値と突き合わせる。予行の許可セット `tp-participant-rehearsal` からは外す。手順は docs/sso-runbook.md「締め切り後の凍結」 | 12/11 夜 藤原さん（D6 の変更・GPT ⑮） |
| `DenyAllDuringNight1` | **12/15 00:00〜03:00 JST（終了を含まない）の AWS 操作** | 正式配信と参加者操作の重なりを止め、03:00から再開する。既に受理済みの配備がある場合は枠の前に安定を確認 | 12/12 13:03 小鷹さん |
| `DenyAllDuringNight2` | **12/16 00:00〜03:00 JST（終了を含まない）の AWS 操作** | 正式配信と参加者操作の重なりを止め、03:00から再開する。既に受理済みの配備がある場合は枠の前に安定を確認 | 12/12 13:03 小鷹さん |
| `DenyAllDuringNight3` | **12/17 00:00〜03:00 JST（終了を含まない）の AWS 操作** | 正式配信と参加者操作の重なりを止め、03:00から再開する。既に受理済みの配備がある場合は枠の前に安定を確認 | 12/12 13:03 小鷹さん |
| `DenyAllAfterContestEnd` | **12/18 00:00:00 JST（`aws:CurrentTime` ≥ `2026-12-17T15:00:00Z`）から、すべての操作（見るのも含む）** | 締め切りの後、最後の売上の流し込み（12/18 0:00〜3:00）の間に変えさせない。夜中の作業なしで、開いたままの画面・鍵にも効く。時刻は CI（`ops/test/freeze-test.sh`）が決まった値と突き合わせる。手順は docs/sso-runbook.md「締め切り後の凍結」。アプリのログイン（Cognito）はこの拒否では止まらず、見張りが止める（規定値 `freeze_app_logins`・台帳 L-88）。組織の管理者は止まらない（L-89） | 12/10 藤原さん（D5） |

### GitHub Actions による参加者デプロイ

通常の経路では、チームの `main` への push から自チームの ECR への登録と ECS の版更新を自動で行う。配備ロールの信頼は当該リポジトリの OIDC `sub` と `aud` の完全一致に限定する。SSO と同じ上記2文から時刻を読んで、開始前・終了以降の OIDC 新規引き受けと発行済みデプロイセッションの操作を拒否する。全6チームに同じ競技時刻を適用する。Team06 は全6組共通の処理で採点し、順位と表彰の対象外とする。開始前の一時検証は個別承認の期限内で完了し、IAM を原状復帰した。参加者 ECS 実行ロールによる運営共有 ECR からの取得は `travel-pulse/api` に限る。 [参加者 CI/CD の手順](participant-deploy.md)

配備ロールの `DenyServiceNetworkConfiguration` は、自チームの api・web・worker の `UpdateService` でネットワークを明示した場合を拒否する。参加者の配備経路でも既存のネットワークを保護する。

### GitHub：他チームのリポジトリへの書き込み

**禁止**：他チームの参加者リポジトリ（`mother-computer/techcon-2026-MothCom-Travel-teamNN`）への書き込み（どのブランチへの push・force push・ブランチやタグの作成と削除・PR のマージ・リリース・Issue/PR・コメント）。組織の設定では全員が全チームに `write` を持つため、権限では止めない（12/12 藤原さん 案B。`main` のルールセットは小鷹さんに相談中）。運営が `ops/github-push-audit.sh` で見つけて運営の部屋へ知らせ、扱いは人が決める（docs/final-check-1213.md 9c・課題台帳 L-140）。12/12 足した。

## 運営の仕組み（参加者に触らせない）

大会中に運営が各チームのアカウントで動かす仕組み。参加者は止める・消す・変える・中を覗くことができない（12/10 藤原さん「絶対に忘れない」）。
`bash ops/test/register-check.sh` が、行の ID ⇔ 検査の一覧（`OPS_GUARD`）、目印（名前の約束を変えたら止まる）、参加者のそれぞれの操作が「止めている権限」の Deny で止まるか、を突き合わせる。
説明（小鷹さん向け）は docs/watch.md。止められない「見る」もの（タスク定義の中身・CloudTrail の記録）は課題台帳 L-70・L-71。

| ID | 中身 | 資源の名前 | 根拠（ファイル） | 目印（正規表現） | 止めている権限 | 追加日 |
|---|---|---|---|---|---|---|
| `watch_schedule` | 5分ごとの起動（EventBridge Scheduler。大会の期間だけ） | `tp-<環境>-ops-watch` | infra/modules/app-env/watch.tf | `resource "aws_scheduler_schedule" "watch"` | `DenyOpsWatch` | 12/10 |
| `watch_task` | 見張りのタスク定義・専用のクラスタ・動いているタスク | `tp-<環境>-ops-watch` | infra/modules/app-env/watch.tf | `watch_name += "\$\{var\.name\}-ops-watch"` | `DenyOpsWatch`・`DenyDeployAndImages` | 12/10 |
| `watch_roles` | 見張りのタスクの役割・起動の役割 | `tp-<環境>-ops-watch`・`tp-<環境>-ops-watch-scheduler` | infra/modules/app-env/watch.tf | `name += "\$\{local\.watch_name\}-scheduler"` | `DenyIamOrgAccountChanges`・`DenyDeployAndImages` | 12/10 |
| `watch_logs` | 見張りのログ（参加者は読めない） | `/tp-<環境>/ops-watch` | infra/modules/app-env/watch.tf | `name += "/\$\{var\.name\}/ops-watch"` | `DenyOpsWatch` | 12/10 |
| `watch_network` | 見張りの SG と、ALB（80）・DB（5432）へ入る規則 | `tp-<環境>-ops-watch` | infra/modules/app-env/watch.tf | `resource "aws_vpc_security_group_ingress_rule" "alb_from_watch"` | `DenyNetworkChanges` | 12/10 |
| `watch_evidence` | 記録の置き場（運営アカウントの S3。チームの役割は自分の場所に置くだけ） | `travel-pulse-watch-481116707014` | infra/shared/watch.tf | `travel-pulse-watch-\$\{local\.ops_account\}` | `DenyOpsWatch` | 12/10 |
| `watch_notify` | 運営への通知（運営アカウントの SNS） | `tp-ops-watch` | infra/shared/watch.tf | `name += "tp-ops-watch"` | `DenyOpsWatch` | 12/10 |
| `watch_image` | 見張りのイメージ（運営アカウントの ECR） | `travel-pulse/watch` | infra/shared/main.tf | `"api", "web", "watch"` | `DenyOpsRegistry` | 12/10 |
| `audit_config` | AWS 上の変更の記録（AWS Config の記録・配送・その役割。ENI のほかの全資源・東京だけ）。年表は `ops/infra-timeline.sh` | `tp-<環境>-audit`・`AWSServiceRoleForConfig` | infra/modules/audit-log/main.tf | `name += "\$\{var\.name\}-audit"` | `DenyAuditAndBudgetChanges`・`DenyIamOrgAccountChanges` | 12/12 |
| `audit_store` | 変更の記録の配送先（チームのアカウントの S3。運営だけが読む） | `tp-<環境>-audit-<アカウント>` | infra/modules/audit-log/main.tf | `bucket += "\$\{var\.name\}-audit-\$\{local\.account\}"` | `DenyAuditLogStore` | 12/12 |

## アプリ側の課題（コードの中・運営が意図して出すもの）

| ID | 中身 | 出し方 | 状態 |
|---|---|---|---|
| `001` | 予約画面がなかなか切り替わらない（タイムセールに200人同時で中央値 1.79秒・遅い方から5% 2.02秒＝12/9 未明 team6） | 問題文で出す（合格条件は要決定） | 小鷹さん OK（12/8） |
| `sale-button` | **タイムセールの予約のボタンが開始前にも押せて、押すと本当にセール価格で予約できる**。見える方：セールのページ `app/web/src/pages/Sale.tsx` の SaleCard が開始前も「このセールで予約する」を押せる（「開始前」の印とカウントダウンは出たまま。12/10 藤原さん）。裏口：ホテル詳細 `app/web/src/pages/Hotel.tsx` の RoomCard が「セール価格で予約」を状態を見ずに出す（終了後も）。配るコードに仕込みと分かるコメントは書かない。予約の API `app/api/src/reservations.ts` の reserveCampaignSlot がセールの期間を見ない。室数の上限 sold <= quota は守る。セールの室数は3つとも100・題は【数量限定】・カードに残りの室数を出さない＝セールの枠は完売しない。12/10 藤原さん。台帳 L-78）。正解：両方のページで、ボタンは開催中だけ押せる・出す（サーバー側でも期間外を断るとなお良い）。負荷配信（`ops/contest`）のセールの需要は期間の中だけ送る（12/10）＝サーバー側で期間外を断っても採点の売上は減らない（運営の PC の時計と数秒ずれると開始直後の数件が断られうる＝台帳 L-63）。判定と答えは docs/exercises/time-sale/answer.md | 掲載施設（湯宿 静瀬 箱根）からの苦情で出す（docs/exercises/time-sale/participant.md。「セールのページで始まる前に申し込めてしまう。非表示にしてもらえますか？」だけ。「開催中に出し直して」とは書かない）。見張りが「施設からの連絡」として、書き込みを on にした後の最初の回に送る（藤原さんは初日 12/14 に届けたい）。**判定は見張りが自動で：開始前の最後の確認（開始−10分より前）で両方のページとも予約できない、かつ開始後の最初の確認（開始＋10分から）で両方とも予約できる、なら合格。ほかは 0点**（12/10 藤原さん。小鷹さんの確認待ち）。数えるのはセールの枠の中の「予約」を含むボタン・リンク（`disabled`・`aria-disabled` は押せない）。測れていない回（ページが 2xx でない・API の失敗・欄や帯が無い）は使わない。枠は `/api/sale` のお部屋の題・値段の文字から探す。開始後に枠はあるのに押せる候補が無い（消しただけ）は 0点。開始後に予約できるページはボタンを押して予約の画面へ進み、`/api/sale` のセールの値段が出ていなければ（予約の画面に着いて値段が違う・エラー）0点（予約は確定しない。進まない・押せなかった回は次の回を待ち、30分ずっとなら判定できない。12/10 feat/watch-p3-sale-click・台帳 L-112）。枠そのものが見つからない・開始＋10分から30分の間に測れない・完売の枠しかないは「判定できない」（人が画面の写しで確かめる）。`ops/watch-status.sh sale-verdict <環境>` | 12/9 藤原さん決定。12/10 実装（feat/time-sale）。12/10 セールのページへ移す・判定（feat/sale-page-trap） |
| `sale-clock` | **サーバーの時刻帯：期間を日本時間の壁時計（`time_sales` の `timestamp` 列）で持ち、API は node-pg が API の時刻帯で読んだ時刻と今を比べる**（`app/api/src/sale.ts` の saleState）。ECS（UTC）では帯・印・ボタンの状態が**9時間遅れる**（日本時間 12/17 06:00 に開催中へ、12/18 09:00 に終了へ切り替わる＝08:59:59 までは開催中のまま）。期間の文字は正しいまま。API を日本時間の PC で直接動かすと正しく見える（手元の Docker・Actions・ECS は UTC なので9時間遅れが見える）。予約の API には効かない（負荷配信・採点の予約はいつでも通る） | sale-button を直したチームが、サーバーの状態でボタンを出すと開始時刻に出ない（2段構え）。判定は 12/18 0:00 以降に `ops/sale-window.sh` で期間を「今＋N 分」に動かし、日本時間の開始ちょうどにボタンが出るかを見る | 同上 |
| `002` | **管理画面に全施設まとめての表示が無い**（本部・掲載施設の両方。左の一覧の「全施設」「自社の全施設」を消し、予約一覧の `hotel=ALL`・ダッシュボードの `/api/admin/dashboard/all` もサーバーから消した＝隠れた手がかりを残さない）。1施設ずつしか見られない（`app/web/src/admin/Admin.tsx`・`app/api/src/admin.ts`） | 意地悪の仕様として置く（問題文で触れるか・作らせるかは要決定） | 12/9 藤原さん決定（feat/reviews-db） |
| `003` | **管理画面の口コミ一覧はページ分けなし**（1施設の口コミを全部1回で返し、画面も全部描く。口コミの見本で1施設 55〜154件。0.25 vCPU では遅くなる）（`app/api/src/feedback.ts` の adminListReviews）。お客様のホテル詳細は20件ずつのまま（負荷試験も変わらない） | 意地悪の仕様として置く（問題文で出すかは要決定） | 12/9 藤原さん決定（feat/reviews-db） |
| `004` | **口コミの見本 2000件に、仕掛けの症状を書いたお客様の声を混ぜた**（症状ごとに 20〜24件・総合 1 点〔項目別はふつうの値〕・直接／間接／取り違え／時刻の手がかりで言い回しを変え、全施設に薄く均等に。総合 1 点には関係ない不満・ホテルの不満も混ぜ、1点のうち仕掛けは6割以下〔点の順に並べるだけでは答えにならない〕。仕掛けと関係ない不満も全施設に薄く、ホテルそのものの不満〔朝食・清潔さ・音〕は特定の施設に集中）。アプリに入るのは中身だけ（`app/api/src/data/reviews.json`）。答え（1件ずつの分類）は `ops/contest-data/review-key.tsv`、件数と施設ごとの平均は `docs/review-set.md`（どちらも配らない）。作り直しは `node ops/contest-data/gen-reviews.mjs`（CI が作り直して一致を見る） | 口コミから仕掛けを推理させる材料（どう使うか・問題文で触れるかは要決定） | 12/9 藤原さん決定（feat/reviews-db） |
| `inbox-50` | **受信箱（お問い合わせ・施設からの連絡）は新しい順に50件だけ・ページ送りなし・検索なし**（`app/web/src/admin/Inbox.tsx` の `limit=50`・`app/web/src/admin/Messages.tsx` も50件）。夜の窓で P2 の送り手のお問い合わせが1晩 約650件届くので、古い分は画面から見えない＝**数の圧力（意図）**。仕分けの道具（API・DB で絞る・一覧を作る）は参加者の工夫。台本はお問い合わせで届く苦情を窓の 2:40〜2:55（送り手は 2:30 までに終える）に置き、朝に最新の50件に入るようにする（docs/scenario-script.md） | 直させる問題ではない（意地悪の仕様として置く）。採点に入れない | 12/10 藤原さん（取りまとめ役経由）決定 |
| `biz-04` | **予約一覧の「有効」（確定＋チェックイン済み）に他の施設・他社の予約が混ざる**（`app/api/src/admin.ts` の listReservations の `status=active` が `r.status = 'confirmed' OR r.status = 'checked_in'` を括弧なしで AND に並べる＝チェックイン済みは全施設が返る。画面 `app/web/src/admin/Reservations.tsx` の最初のタブ「有効」が使う）。正解：`IN (...)`／括弧。加点：SQL でも触ってよい施設で絞る。判定 `ops/judge/checks/biz-04.ts`・答え docs/exercises/biz-04/answer.md | 施設からの連絡（VELTORIA。docs/exercises/biz-04/participant.md）。12/15 の案。事業者別の画面 on が前提（F9 で on に決定・12/10） | 12/10 実装（feat/biz-api-worker・AI。出すかは要決定 F2） |
| `biz-05` | **ダッシュボードのキャンセル率を、選んだ施設でなく「触ってよい施設」全部（本部は全施設）で数える**（`app/api/src/admin.ts` の summarize のキャンセル率のクエリが `hotelIds` を使う）。正解：選んだ施設 `ids`。判定 `ops/judge/checks/biz-05.ts`・答え docs/exercises/biz-05/answer.md | 施設からの連絡（VELTORIA）。12/15 の案 | 同上 |
| `biz-08` | **在庫の「まとめて変更」が1日ずれる**（`app/api/src/admin.ts` の bulkUpdateInventory の SELECT・UPDATE が `stay_date > from AND <= to`。予約済みより少なくできない日の検査もずれる）。正解：`>= from AND < to`（両方）。配る試験の「409 で何も変えない」は落ちるので判定へ移した。判定 `ops/judge/checks/biz-08.ts`・答え docs/exercises/biz-08/answer.md | 施設からの連絡（VELTORIA）。12/16 の案 | 同上 |
| `biz-10` | **取り消しの返金が日別の売上に入らず、純売上が減らない**（`app/api/src/worker.ts` の applyEvent の ON CONFLICT DO UPDATE から refunds の足し込みを抜いた。取消件数は数える）。正解：refunds も足す。配る試験の「純売上＝charge−refund」は判定へ移した。判定 `ops/judge/checks/biz-10.ts`・答え docs/exercises/biz-10/answer.md | 施設からの連絡（VELTORIA）。12/16 の案 | 同上 |
| `biz-11` | **日本時間 0:00〜8:59 の予約・取り消しが日別の売上で前の日に入る**（`app/api/src/worker.ts` の applyEvent の計上日が `created_at::date`＝DB の時刻帯〔UTC〕）。正解：`AT TIME ZONE 'Asia/Tokyo'`。判定は日本時間 0:00〜8:57 だけ（`ops/judge/checks/biz-11.ts`）・答え docs/exercises/biz-11/answer.md | 本部の社内の問い合わせ（窓口は要決定 F6）。12/17 の案 | 同上 |
| `biz-13` | **稼働率が部屋タイプごとの率の単純平均**（`app/api/src/admin.ts` の summarize。RevPAR も連動）。正解：Σ予約済み ÷ Σ全室。判定 `ops/judge/checks/biz-13.ts`・答え docs/exercises/biz-13/answer.md | 本部の社内の問い合わせ（窓口は要決定 F6）。12/17 の案 | 同上 |
| `biz-06` | **ダッシュボードの自動更新（10秒ごと）が、画面を開いたときの施設を読み続ける**（`app/web/src/admin/Dashboard.tsx`：更新の予定を別の useEffect に分けて施設が変わっても作り直さない・応答の施設と選んだ施設の照合を外した・見出しは選んだ施設の名前）。施設を切り替えると一度は正しく、10秒後から前の施設の数字に戻る。答え・判定は docs/exercises/biz-06/answer.md | 施設からの連絡（docs/exercises/biz-06/participant.md）。判定 `ops/judge/checks/biz-06.ts`（画面・POCKESTAY） | 12/10 実装（feat/biz-admin-screens）。設計 docs/contest-catalog.md |
| `biz-07` | **在庫で部屋タイプのタブを切り替えた後の1日ずつの保存が、施設を選んだときの部屋タイプ（最初のタブ）に入る**（`app/web/src/admin/Inventory.tsx`：save が使う部屋タイプを、施設・施設の一覧が変わったときだけ更新する ref から取る）。表示と編集欄は新しい部屋タイプ・「更新しました」も出る。答え・判定は docs/exercises/biz-07/answer.md | 施設からの連絡（docs/exercises/biz-07/participant.md）。判定 `ops/judge/checks/biz-07.ts`（画面＋API・TP-NAHA の 2027-03-24） | 同上 |
| `biz-09` | **在庫の1日ずつの保存で、先に画面の数字を変えて「更新しました」を出し、API の失敗（409 予約済みより少ない・通信の失敗）を表示も巻き戻しもしない**（`app/web/src/admin/Inventory.tsx` の save）。読み直すと元の値。答え・判定は docs/exercises/biz-09/answer.md | 施設からの連絡（docs/exercises/biz-09/participant.md）。判定 `ops/judge/checks/biz-09.ts`（画面＋API・TP-NAHA の最初の部屋タイプの 2027-03-25） | 同上 |
| `biz-12` | **日別の純売上の並び（表・グラフ）で、売上の行が無い日に直前の日の値を入れる**（`app/web/src/admin/Dashboard.tsx` の series）。朝の「今日」・大会前の抜けた日に前の日の数字が出る。指標（純売上・予約件数）はサーバーの値のまま（設計からの変更：biz-06 の判定と干渉させない）。答え・判定は docs/exercises/biz-12/answer.md | 本部の社内（docs/exercises/biz-12/participant.md）。判定 `ops/judge/checks/biz-12.ts`（画面・ブラウザの時計だけ動かす） | 同上 |
| `biz-14` | **施設からの連絡（本部への連絡）の送る欄が、送る施設を画面を開いたときの施設で持ち、左で施設を選び直しても変えない**（`app/web/src/admin/Messages.tsx` の Compose：入力の状態の初期値に施設を入れ、送るときもそれを使う。欄の見出しは選び直した施設の名前）。答え・判定は docs/exercises/biz-14/answer.md | 施設からの連絡（docs/exercises/biz-14/participant.md）。判定 `ops/judge/checks/biz-14.ts`（画面＋API） | 同上 |
| `biz-01` | **検索のし直しで、前の条件の遅い応答が新しい結果を上書きする**（`app/web/src/pages/Results.tsx` の search・`app/web/src/pages/Hotel.tsx` の loadRooms から、古い応答を捨てる仕組みを外した）。見出しは新しい日付・料金と並ぶホテルは前の日付。答え・判定は docs/exercises/biz-01/answer.md | お問い合わせ（台本 B0-2。docs/exercises/biz-01/participant.md）。判定 `ops/judge/checks/biz-01.ts`（画面・読むだけ・A の空室を4秒遅らせる） | 12/10 実装（feat/biz-customer-p2） |
| `biz-02` | **確定の直前に満室になり「ほかのお部屋を選ぶ」で選び直すと、入力したお名前・メール・電話が消える**（`app/web/src/pages/Book.tsx`：409 sold_out で同じ日程のホテルの画面へ移るボタンを出すが、入力は画面の中にしか無い）。答え・判定は docs/exercises/biz-02/answer.md | お問い合わせ（台本 B0-3。docs/exercises/biz-02/participant.md）。判定 `ops/judge/checks/biz-02.ts`（画面＋API・TP-NAHA の 2027-03-29） | 同上 |
| `biz-03` | **ホテルの画面の「この施設に問い合わせる」から送ると、ホテルなしで届く**（`app/web/src/pages/Hotel.tsx` にリンクを足し、`app/web/src/pages/Contact.tsx` は URL の `?hotel=` を選択欄に見せるだけで送る値に入れない）。ホテルの事業者の受信箱に入らない。答え・判定は docs/exercises/biz-03/answer.md | 施設からの連絡（台本 N1-1。前置き B0-4 は初期化で「施設なし」で入る。docs/exercises/biz-03/participant.md）。判定 `ops/judge/checks/biz-03.ts`（画面＋API・4件送る） | 同上 |
| `p2-dup` | **お問い合わせが送り直しで二重に入る**（`app/web/src/pages/Contact.tsx` は送信の ID を付けて6秒で1回だけ送り直す・`app/api/src/feedback.ts` の postInquiry は ID を使わない。見張りの送り手は1晩の約30分の1を同じ ID で2回同時に送る＝課題台帳 L-96）。答え・判定は docs/exercises/p2-inquiry/answer.md | 施設からの連絡（台本 N2-3。docs/exercises/p2-inquiry/participant.md）。判定 `ops/judge/checks/p2-dup.ts`（API） | 同上 |
| `p2-mix` | **同時に送ったお問い合わせで、名前・メールが別の人のものになる**（`app/api/src/feedback.ts` の postInquiry：送り主をモジュールの共有の状態に入れ、DB を待ってから登録する。本文・ホテル・種類は取り違えない。電話の欄は無い）。配ったままの API は個人情報をログに出さない（受付番号だけ）。答え・判定は docs/exercises/p2-inquiry/answer.md | お問い合わせ（台本 N2-6。見張りが N1 で2人分を同じ時刻に送る種）。判定 `ops/judge/checks/p2-mix.ts`（API・確率に頼る＝課題台帳 L-97） | 同上 |

## 入口（つなげる相手）

| 中身 | 今 | 予定 |
|---|---|---|
| チームのログイン（入口・管理画面・掲載施設向け） | team6：藤原さんが決めたもの（12/9）。team1〜5：`ops/team-logins.sh` で team0NID・パスワードも番号入りの決まった形。**掲載施設向けは全10事業者分を全環境（team1〜6）に作る：ID＝事業者コードの小文字（veltoria・miora・pockestay…）、パスワード＝そのチームの共通のもの**（12/10 藤原さん。判定用の事業者 POCKESTAY も同じ形＝参加者も入れるが、決め打ちの直し方は判定で落ちるので構わない。12/9 の team0N-hotel は廃止）（12/9 藤原さん。番号から推測できる＝L-55。管理画面の規則を 10文字・記号なしに緩めた＝L-56）。値はリポジトリに置かない | 大会後に規則を戻す |
| 参加者の AWS ログイン（SSO） | 許可セット tp-participant（ReadOnlyAccess＋`ops/policy/participant-permset.json`）とグループ tp-team1〜6 を `ops/sso.sh` で用意する（12/10 時点で未実行・岩田さんの回答待ち） | 本人の登録は 12/13 まで、割り当て（tp-teamN → teamN）は 12/14 の開始直前、大会後に外す（docs/sso-runbook.md） |
| 送信元の IP で制限（ALB の SG） | team1〜6・master。12/9 に 210.170.180.101（藤原さんの打ち合わせ先）と 202.32.215.122（小鷹さん）を master・team6 に足した | 参加者はリモートでばらばら（12/9）→ CloudFront＋チームごとのパスワードへ（#78）。運営の負荷配信・採点は運営の IP から ALB 直 |

## 変更の記録

| 日 | 変更 | PR |
|---|---|---|
| 12/9 | 台帳を作成。参加者の権限を 12/9 の決定に合わせた（台数・CPU・ALB は禁止、監視とむだの片付けは許可） | feat/contest-register |
| 12/9 | チームのログイン（team1〜5 の割り当てと、緩めたパスワード規則）を「入口」に足した | feat/team-logins |
| 12/10 | 掲載施設向けのログインを全10事業者分・全環境に（ID＝事業者コードの小文字）。`ops/team-logins.sh` の表を「ID・パス・会社コード」の3列の繰り返しに | feat/all-operator-logins |
| 12/9 | 「仕込んだ障害」に10行（全部 off。team6 は計画だけ） | feat/infra-faults |
| 12/10 | 「仕込んだ障害」に「外させない権限」の列（register-check が、外す操作が Deny で止まっているかを見る）。`DenyFaultSettings` を足し、`AllowQueueOps` からキューの設定の変更を外した | feat/infra-faults |
| 12/10 | 参加者の AWS ログイン（SSO）の道具 `ops/sso.sh` と手順を「入口」に足した | feat/sso-prep |
| 12/10 | 禁止に `DenyAllAfterContestEnd`（締め切り後の凍結。12/18 00:00:00 JST から全部を拒否）。`ops/sso.sh` の予行（team6 だけ・別の許可セット）と CI の時刻の突き合わせ | feat/participant-freeze |
| 12/11 | 禁止に `DenyAllBeforeContestStart`（開始前の止め具。12/14 09:00:00 JST より前は全部を拒否。D6 の変更）。予行の許可セットからは外す | feat/deny-before-start |
| 12/10 | タイムセール（12/16 21:00〜12/17 23:59 日本時間）を作り、アプリ側の課題 `sale-button`・`sale-clock` を足した。判定用の道具 `ops/sale-window.sh` | feat/time-sale |
| 12/9 | アプリ側の課題に `002`（全施設まとめての表示を消した）・`003`（管理画面の口コミ一覧のページ分けなし）・`004`（口コミの見本に仕掛けの症状を混ぜた）を足した | feat/reviews-db |
| 12/10 | GPT のレビュー⑫：規定値 `fixed_api_max_count`（チームは常に1台。藤原さんの 12/9 の決定）を足し、仕掛け `pin_count` を外した。`fixed_api_count` の根拠をチームの main.tf に。禁止に `DenyEdgePasswordRead`（入口のパスワードの値を読ませない） | fix/review12-ops |
| 12/10 | 運営の見張り（watch。docs/watch.md）を「運営の仕組み」に8行。`DenyOpsWatch` を足し、register-check が参加者の操作ごとに拒否で止まるかを見る（⑥） | feat/watch |
| 12/10 | 小鷹さんへの引き継ぎの1枚 docs/kodaka-handover.md を作り、register-check ⑦で台帳の全部の ID がそこにあるかを見る（仕込みは変えていない） | docs/kodaka-handover |
| 12/10 | `sale-button` のレビューの直し：見張りの判定は測れた回だけを証拠に（応答・API・欄・帯）・リンクと aria-disabled も数える・枠が見つからない／30分を過ぎたら「判定できない」（枠はあるのにボタンが無い＝消しただけは 0点。枠は /api/sale の題・値段で探す）・判定は別のファイル `sale-verdicts.json` に分け、読めない回は書き直さない・通知は送れるまで送り直す。セールの室数を100に（題は【数量限定】・カードの残りの室数の表示を外す。藤原さん） | feat/sale-page-trap |
| 12/10 | `sale-button` の見える方をセールのページ（Sale.tsx の SaleCard。開始前も「このセールで予約する」が押せる）へ移し、ホテル詳細は裏口として残した。苦情の文面を「セールのページで始まる前に申し込めてしまう」に。見張りが両方のページを見て、タイムセールの判定（合格／0点）を自動で決める | feat/sale-page-trap |
| 12/10 | アプリ側の課題に組2の6問 `biz-04`・`biz-05`・`biz-08`・`biz-10`・`biz-11`・`biz-13`（docs/contest-catalog.md C.）を仕込み、判定 `ops/judge/checks/` と判定の試験 `ops/test/judge-g2.test.ts` を足した。配る試験のうち仕込みで落ちる2つを判定へ移した | feat/biz-api-worker |
| 12/10 | アプリ側の課題に管理画面の5問 `biz-06`・`biz-07`・`biz-09`・`biz-12`・`biz-14` を足した（設計 docs/contest-catalog.md の組3）。判定 `ops/judge/checks/`（組2の `ops/judge/lib.ts` の上に画面の部品 `ops/judge/ui.ts`）、手元の証明 `ops/judge/proof/` | feat/biz-admin-screens |
| 12/10 | 規定値に `freeze_app_logins`（締め切り後に見張りがアプリのログイン〔本部・10社〕を止め、採点の後まで止めたまま。採点は審査用ユーザー）と `fixed_token_validity`（参加者の画面のトークン 60→10分・画面が自動で取り直す）を足した。禁止に `DenyAppClientSecretRead`（運営用のクライアントの秘密を読ませない）。台帳 L-88 | feat/freeze-app-logins |
| 12/10 | 仕込みは変えず、運営の判定と道具だけを直した（docs/contest-overview.md 0-1.）：負荷配信は判定の施設（POCKESTAY の3施設）に送らない（X8）・判定は変える直前の値だけを戻す（`biz-07`・`biz-08`・`biz-09`。X9）・`biz-10` の判定は自分の予約・取り消しの分だけを見る（処理されない＝判定不能。X10）・大会中は初期化を止める（X11）・仕掛けだけの計画は今動いている版に固定（X12）。まとめての採点 `ops/score-all.sh` と状態 `ops/contest-status.sh` を足した | feat/ops-hardening-score |
| 12/10 | 見張りの届け物（台本 docs/scenario-script.md の行・P2 の送り手〔1晩 360件・課題台帳 L-91〕・インフラの苦情・昼の口コミ）を `ops/watch/src/deliver.ts` に。開始の便 B0 は大会前の最後の初期化 `ops/reset.sh --seed-b0` で前もって入れる（L-92）。時刻の決まりは `ops/watch/src/schedule.ts` の1か所（夜の窓 仮 0:00〜3:00）。docs/watch.md 11. | feat/watch-delivery |
| 12/10 | アプリ側の課題にお客様の画面の3問 `biz-01`・`biz-02`・`biz-03` と P2 の2問 `p2-dup`・`p2-mix` を足した（症状は台本 B0-2・B0-3・B0-4／N1-1・N2-3・N2-6 に合わせた）。判定 `ops/judge/checks/`（判定の宿泊日・判定のお問い合わせだけを使う）・まとめての採点の judges に追加。見張りの送り手は同じ時刻の行を同時に送り、一部を送り直す。参加者の資料から「回答を書く」「どう確かめたかを書く」を外した | feat/biz-customer-p2 |
| 12/10 | 仕込みは変えず、運営の見張りだけ：① `sale-button` の判定に「押して進む」確かめ（開始後の確認で、予約できるページのボタンを押し、予約の画面にセールの値段が出るか。着いたのに値段が違う・エラー＝0点、進まない・押せなかった回は待つ〔30分ずっとなら判定できない〕。予約は確定しない。課題台帳 L-112）② P3（1時間ごとのログの量・ログの中の個人情報の数を S3 `<環境>/pii/` に。見張りの役割に Logs Insights の権限〔チームのアプリのロググループだけ〕。L-110・L-111）。docs/watch.md 2.・12. | feat/watch-p3-sale-click |
| 12/11 | **参加者に許す：画面（app/web）は自由に作り直してよい**（ボタンの名前・クラス名を残せ等の制約は課さない。藤原さん 12/11 夜）。仕込みは変えず、運営の判定だけ：画面の判定（`biz-01`・`biz-02`・`biz-03`・`biz-06`・`biz-07`・`biz-09`・`biz-12`・`biz-14`）とタイムセールの判定（`sale-button`）は、目印（クラス名・ボタンの文字・欄）が見つからなければ不合格にせず「判定不能（画面が変わった）」＋写真（運営の手元 `ops/.out/judge/<チーム>/<判定>/<時刻>/`・見張りは S3 の写し）で人が決める。目印は role・aria-label・label の文字・URL・API の結果へ寄せた（合否の基準は変えない）。手順 ops/judge/README.md・docs/scoring-runbook.md | feat/judge-ui-redesign |
| 12/12 | `no_watch`・`waste` の team1〜5 の欄を「予定」に（入れるかは team6 の測定の後）。見張りが `waste` の3つの消えた時刻を残し（`waste.json`）、採点は消した早さの順位に。P3 は保存期間より古い時間を「数えられない」にする（仕込みの中身は変えていない） | feat/watch-wave2 |
| 12/12 | `no_watch`・`waste` の team1〜5 の欄を「予定」から**決定 true** に（12/12 朝 藤原さん「両方OK」。team6 の測定〔#147〕でアプリへの影響なし）。`db_maxconn`・`worker_slow` は入れない（off のまま）。決めた値 `ops/contest/faults-expected.conf` に2つを足し、`ops/faults-check.sh`・`ops/contest-status.sh` が入れ忘れを NG に | feat/faults-waste-nowatch |
| 12/12 | SSO と参加者 CI/CD に同じ開始・終了を適用。参加者の通常経路は自チームの main から ECR・ECS への直接配備。共有 API イメージの取得許可は Team01〜06 の参加者 ECS 実行ロールに保持する | PR #132・小鷹さん承認 |

| 12/12 | 4夜の 00:00〜03:00 JST に参加者操作とデプロイを止める。第1〜3夜の後は再開し、12/18 00:00 の締切後は再開しない。公開セールの終了は12/18 00:00、競技の締切は同日03:00。正式売上の通常5点×4枠とセール10点×2枠は固定係数で評価し、機能評価は別の20点 | 小鷹さん 13:03 JST の決定 |
| 12/12 | 「参加者に禁止した操作」に「GitHub：他チームのリポジトリへの書き込み」（権限では止めず、`ops/github-push-audit.sh` で見つける） | feat/github-push-audit |
