# AWS 中央 k6 を動かすまでの残り（12/12 夜の棚卸し・運営専用）

> **12/13 更新**　以下は12/12時点の履歴。G4 は実装対応済み・実環境確認待ち。共通名簿による6組の台帳取込、固定版の照合、採点、6行の日次報告、競技5組の順位と参考表示を模擬試験で確認した。採点付き予行は別 ID・保管先で正式確定を禁止する。中央配信から実際の保存・取込・得点までの AWS 一貫試験が残る。
>
> G5 は本番24枠が未登録、売上4件は旧設定のまま無効。4c の後、参加者に権限を渡す前に6組の初期在庫を照合。需要・採点係数・台帳参照を確定し、新しい日程、タスク、計画の承認を得る。起動・停止・報告の証跡を含む手順は [最終確認](final-check-1213.md) と [配信](contest-delivery.md) を参照。

小鷹さんの作業を手伝うための棚卸しです。**AWS への書き込み・反映はしていません**（読むだけ・計画だけ）。決めるのは小鷹さん、AWS への反映の OK は藤原さんか小鷹さん（AGENTS.md 4.）。
調べた時刻：2026-12-12 19:15〜20:15 JST。中身は `fujiken-mc/travel-pulse` main（d10cb76）と `mother-computer/kodaka_work` main（1fc1a2a、PR #3〜#10 マージ済み）の `第3回/scenario/`。

## 0. 結論（3行）

- PR #156 本文の「クラスター・Scheduler・state が見つからない」は**古い**。中央の基盤・イメージ・タスク定義・チームへの経路・売上 TSV の4枠（無効）は、もう運営アカウントにある。
- **残りは Scheduler の20枠だけ**。正式な需要がまだ S3 に無いので、無効のまま登録する計画も作れない（下の 2.）。
- 正式な需要の材料（価格・在庫カタログ）は**12/13 夜の初期化の後〜12/14 9:00 の前**にしか読めない。だから 12/13 夜〜12/14 朝にやることが多い（4. の段取り表）。

## 1. 今 AWS にあるもの（12/12 19:20 に読んだもの）

| 何 | 状態 | 確かめ方 |
|---|---|---|
| 中央の基盤 `contest-k6/production-runtime` | **54件**（ECR・CodeBuild・S3・ECS クラスター・EFS・IAM 4ロール・NAT＋固定 IP・Scheduler グループ `travel-pulse-k6`（空）・DLQ・監視 Lambda）。state 更新 15:31 | `terraform output -json runtime` |
| 本番イメージ・タスク定義 | `travel-pulse/scenario-k6-production@sha256:b19f2084…0172`、`travel-pulse-k6-production:5`（1 vCPU／2 GiB） | `aws ecs describe-task-definition --task-definition travel-pulse-k6-production:5` |
| 送信元の固定 IP | `13.197.115.200`（NAT `nat-014c5d0b27a4694c9`） | runtime 出力 `fixed_egress_ip` |
| チームへの経路 `production-target-route/team1〜6` | 各2件（ALB の SG に /32・`/api/*` のルール）。team1〜5 は優先度9（13:42）、team6 は優先度8（13:33） | 各 state の出力 `target_route` |
| 売上 TSV `production-sales-report` | 13件。12/15〜18 各 03:00 の4枠は **DISABLED**。大会 ID は `travel-pulse-20261214` | `aws scheduler list-schedules --group-name travel-pulse-sales-report` |
| Team06 の比較・5レーン環境 | `reference/team6-clean`・`reference/team6-five-lane`（17:40 更新）ほか証明用3つ | S3 `travel-pulse-tfstate-481116707014/contest-k6/reference/` |
| 本番の20枠 `production-scheduler` | **state なし・枠なし** | 下の 2. |
| 正式な入力（需要・マニフェスト・カタログ・係数） | **S3 に無い**（`production/travel-pulse-20261214/inputs/` は売上 TSV の道具1件だけ） | `aws s3 ls s3://travel-pulse-k6-production-481116707014-apne1/production/ --recursive` |
| 実行中 | 19:20 に中央クラスターで Team06 のタスクが1つ動いている（17:33 開始・3時間の持続試験と思われる）。`locks/rehearsal-transactions/team6/active.json` あり | 小鷹さんの作業。触らない |

## 2. 計画（plan）の結果（運営アカウント・読むだけ・`-lock=false`・計画ファイルはリポジトリの外）

| スタック | 入力 | 結果 |
|---|---|---|
| production-runtime（今の値の再現） | 今の state から組み立てた値（`contest_id` は既定 `contest2026`） | 追加0・**変更1**・削除0。変わるのは監視 Lambda のコードの印（`source_code_hash`）だけ。main の `monitor.py` は反映後に変わっていないので、**改行（CRLF/LF）の違い**と思われる（`.gitattributes` に `*.py` が無い）。反映した PC と同じ取り出し方で計画すれば消えるはず |
| production-runtime（大会 ID をそろえた場合） | 上＋`contest_id=travel-pulse-20261214` | 追加0・**変更2**・削除0（監視 Lambda と、その読み取り権限の S3 の場所） |
| production-scheduler（20枠を無効で登録） | runtime の出力・チームの URL と API ID（読み取りで確認）・**需要・係数・カタログは仮の値**・証跡なし | **止まる**：`Resource precondition failed … local.deployment_verified is false`（「実際の本番 revision と同じ構成で取得した読み取り専用の起動検証が必要です」）。**ほかの確かめは全部通った**：20枠と日本時間の照合、Scheduler グループ ACTIVE、クラスター・タスク定義・ロールの分離、Scheduler ロールの信頼条件、開始前の枠の分類 |

止まる理由＝**無効のまま登録するだけでも**、正式な需要・マニフェスト・係数・カタログの S3 固定版と、その需要で本番タスク定義を動かした「起動の証跡（`evidence.deployment`、読み取りだけの preflight）」が要る（`infra/production-scheduler/evidence.tf` の `preflight_passed.deployment`。係数とカタログの SHA-256 も照合する）。

## 3. 動かすまでに要るもの（全部）

### 3-1. 決める・用意する入力

| # | 何 | 中身・置き場 | 今 |
|---|---|---|---|
| I1 | 大会 ID | 需要・台帳・監視・売上 TSV・採点の設定（`ops/.out/contest/contest.json` の `contest`）で同じ値 | **食い違い**（下の 5. の G1） |
| I2 | 承認計画 `--plan` | 承認 ID・seed・件数・夜別の通常件数・セール件数・速度（`ratePerSec`・`maxInFlight`・`timeoutSec`・取消率・取消上限）・宿泊日の範囲 | 未（小鷹さんの承認） |
| I3 | 性能の証跡 `--capacity` | 正常基準・改善参照・中央5チーム同時・3時間持続の4つの SHA-256 と実測上限 | 測定中（S3 `rehearsal-transactions/` に bench-* が13件） |
| I4 | 施設・セールの読み取り | team の `/api/hotels`・`/api/sale` | 12/13 夜の初期化の後 |
| I5 | 価格・在庫カタログ `--catalog` | 運営リポジトリ `node ops/contest/inventory.ts <在庫配分JSON> <新規カタログJSON>`（5チームを読む） | **12/13 夜の初期化の後〜12/14 9:00 の前**（初期化で予約 B0 54件が入り直すため） |
| I6 | 正式需要 | `generate-production-demands.mjs` → `demands.jsonl`（30 MiB 以下）・`demands-manifest.json` | I2〜I5 の後 |
| I7 | 固定係数 | 運営リポジトリ `ops/score-all.sh freeze-sales-factor` | I6 の後・競技開始前 |
| I8 | S3 固定版 | I5〜I7 とソース一式を `production/<大会ID>/inputs/` に `--if-none-match '*'`・`--expected-bucket-owner` で置き、VersionId と SHA-256 を記録 | I7 の後 |
| I9 | チームの宛先 | 5チームの URL（経路の state の出力）と API ID（`/api/auth-config` の `cognito:<web クライアント ID>`） | 読み取りで確認済み。初期化で変わらないことを 12/13 夜にもう一度 |

### 3-2. 証跡（すべて S3 の固定版。`infra/production-scheduler/README.md`）

| 名前 | 何をすれば揃うか | いつから可能 |
|---|---|---|
| `deployment`・`preflights`（team1〜5） | 本番タスク定義 `:5` を正式需要で `-Mode preflight`（読むだけ）。5チーム分 | I8 の後 |
| `stop` | 同じ版・同じ正式需要で Team06 に stop-test（期限後の送信0・二重起動の拒否・台帳の再取得） | I8 の後 |
| `transactions` | Team06 に予約・取消・結果不明の照合を含む取引予行（需要は正式と別＝K 系列） | 今すぐ（下の 6. の予行と同じ） |
| `formal`（11種） | `source`・`capacity`・`baseline`・`improved`・`central`・`endurance`・`budget`・`catalog`・`sales`・`runtime`・`nightlyLock` | 種類による。`nightlyLock` は team1〜5 の本番 SSO・OIDC の読み戻しが要る＝**12/13 夜の割り当て（手順7）の後** |
| `activation`（schemaVersion 2） | 上の全部の SHA-256・20枠の名前・本番 Digest・`runtimeBindings` を結んだ承認記録 | 全部が揃った後 |

### 3-3. 反映（すべて人の OK の後・小鷹さんの担当）

| 順 | スタック | 変えるもの | 見込み |
|---|---|---|---|
| R1 | production-runtime | `contest_id` をそろえる（G1） | 変更2・削除0（上の計画） |
| R2 | production-scheduler | 20枠を `DISABLED` で登録（`enable_production_load=false`）→ 読み戻し | 追加20＋`terraform_data` 1（予想。証跡が揃えば計画で確かめる） |
| R3 | production-scheduler | `enable_production_load=true`。**12/15 00:00 の2分前を過ぎると適用できない**（precondition） | 変更20（未来枠の状態と `ACTIVATION_*`） |
| R4 | production-runtime | `monitored_deadline_runs` に20枠の実行 ID（開始6分後・終了4分後の見張り） | 追加（監視用の単発 Scheduler） |
| R5 | production-sales-report | `release` を指定し `enable_publication=true`（各日 03:00 の TSV 更新） | 変更4 |

### 3-4. 道具・権限

- **PowerShell 7（`pwsh`）が要る**。Windows PowerShell 5.1 では `scripts/plan-production-schedules.ps1` が `$lastEnd … has not been set` で止まる（BOM の無い UTF-8 の日本語コメントを 5.1 が別の文字コードで読み、次の行がコメントに飲まれる。この PC で再現）。同じ形のファイルは `read-past-schedule.ps1`・`package-report.ps1`・`create-schedule.ps1`。さらに **12/15 00:00 を過ぎると Scheduler の計画は `pwsh` を必ず呼ぶ**（過ぎた枠を読む `data.external`）＝緊急で止める計画にも要る。この PC には `pwsh` が無い。
- AWS：`techcon`（運営）・`tp-team1〜6`（チームの読み取り）。Terraform 1.10 以上（この PC は 1.17.2）。Docker は不要（ビルドは CodeBuild）。

### 3-5. 費用（見込み・円は 1ドル155円で概算）

| 項目 | 見込み | 根拠 |
|---|---|---|
| NAT＋固定 IP（7日） | 約 $11（約1,700円） | runtime README の 12/12 価格表の照会 |
| 本番20枠の Fargate（1 vCPU／2 GiB×3時間×20） | 約 $3.7（約600円） | 同上 |
| EFS・S3・ログ・Scheduler・CodeBuild・NAT の通信量 | 数ドル以下 | 1件約300バイト。通信量は $0.062/GB |
| Team06 の5レーン環境（RDS micro×5・Valkey micro×5・ALB・NAT・Fargate 10） | **1時間 約 $0.5（1日 約1,900円）**＝価格表で未確認の概算 | `infra/team6-five-lane` の大きさから。**使い終わったら消す計画**（README の destroy 手順） |

中央配信そのものは合計で数千円。大きいのは比較用の環境を残しておく日数。

## 4. 12/13 夜（実際は 12/14 23:58）までの段取り表

**締め切り**：R3（有効化）は 12/15 00:00 の2分前まで。余裕を見て **12/14 21:00 を目標**。I5（カタログ）は 12/13 夜の初期化（[final-check](final-check-1213.md) 手順4）の後〜12/14 09:00 の前。

| いつ | 誰が | 何を | 確かめ方（OK の見え方） |
|---|---|---|---|
| 12/12 夜 | 小鷹さん | 持続試験（17:33〜）を終えて I3 の4実測を固定 | 4つの SHA-256。`locks/rehearsal-transactions/team6/active.json` が消える |
| 12/12 夜 | 小鷹さん | **G1（大会 ID）を決める** | この文書の G1 に返事 |
| 12/13 午前 | 小鷹さん | I2（承認計画）を決める。速度・件数は I3 の実測上限以下 | `approvedInputs` に schedule・hotels・sale・catalog・capacity・contest-lib の SHA-256 |
| 12/13 午前 | 小鷹さん→藤原さん OK | R1（大会 ID をそろえる）の計画 → 反映 | 変更2・削除0。反映後 `aws lambda get-function-configuration --function-name travel-pulse-k6-production-monitor` の大会 ID |
| 12/13 昼（final-check 前提 (a)〜(f) と並行） | 小鷹さん（こちらは手順の読み合わせ） | **6. の Team06 一周予行**。`transactions` の証跡も兼ねる | 6. の OK |
| 12/13 昼 | 小鷹さん | `formal.nightlyLock` の隔離予行・`budget`・`source`・`sales` | 各証跡の S3 VersionId と SHA-256 |
| 12/13 夜 21:00〜23:00 | 藤原さん | final-check 手順1〜4c（初期化・障害） | final-check のとおり |
| 12/13 夜 手順4c の後 | 小鷹さん | I4・I5：5チームの読み取り（初期化後・障害あり＝遅いのは正常） | 5チームで価格・在庫が一致。手順 6b の OK |
| 同 | 小鷹さん | I6〜I8：正式需要の生成 → 係数 → S3 固定 | 6b の OK。VersionId・SHA-256 を記録 |
| 同 | 小鷹さん | `deployment`・`preflights` を流す（読むだけ） | 5チーム＋起動の manifest が `status=succeeded`・`exitCode=0`・`readOnly=true` |
| 同 | 小鷹さん→藤原さん OK | R2：20枠を無効で登録 → 読み戻し | 計画が追加のみ・`aws scheduler list-schedules --group-name travel-pulse-k6` で20行すべて `DISABLED` |
| 12/13 夜 23:00〜23:30 | 藤原さん | final-check 手順7（割り当て）〜9b | final-check のとおり |
| 12/14 朝（9:00 より前でなくてよい） | 小鷹さん | `stop`（Team06）・`formal.nightlyLock` の本番 SSO／OIDC の読み戻し | stop の manifest で期限後送信0・二重起動の拒否 |
| 12/14 昼 | 小鷹さん | `activation` を作る（schemaVersion 2） | `scripts/production-acceptance.mjs` が通る |
| 12/14 21:00 目標 | 小鷹さん（包括承認の範囲） | R3（有効化）→ R4（期限の見張り）→ R5（TSV） | `load-ops.ps1 schedules` で20枠 `ENABLED`・TSV の4枠 `ENABLED` |
| 12/15 00:06・03:04 | 自動 → 小鷹さん | 開始・終了の見張りの通知 | Teams の運営の部屋に開始・終了。DLQ アラームなし |
| 12/15 03:30 ごろ | 小鷹さん（こちらは読むだけで確認可） | 第1夜の TSV と固定版 | `production/<大会ID>/reports/sales-result.tsv` に5行。空欄があれば原因を追う |

こちら（Claude）ができること：読み取りでの照合（S3 の VersionId・SHA-256、Scheduler の状態、計画の再現）、手順書の読み合わせ、各段の OK の確認。反映・実行はしない。

## 5. 食い違い・抜け

| # | 何 | どこ | 影響 | 扱い |
|---|---|---|---|---|
| G1 | **大会 ID が2つ**。中央の監視は `contest2026`（runtime の既定のまま）、売上 TSV は `travel-pulse-20261214` | runtime の state（監視 Lambda・権限）・sales-report の state | 本番が `travel-pulse-20261214` で動くと、監視 Lambda は `production/contest2026/runs/…` を読みに行き、権限も無い → 開始・終了の通知が誤る／届かない（サイレント失敗） | **要決定（小鷹さん）**：どちらにそろえるか。そろえる計画は上の 2.（変更2） |
| G2 | 監視 Lambda のコードの印のずれ | runtime の計画 | 次の反映で Lambda が毎回更新される（実害は小さい） | 反映した PC と同じ取り出し方で計画。直すなら kodaka_work の `.gitattributes` に `*.py text eol=lf`（小鷹さん） |
| G3 | Windows PowerShell 5.1 で道具が止まる・`pwsh` 必須 | kodaka_work の `.ps1`（BOM なし・日本語） | 12/15 以降に止める計画が作れない PC がある | 当日使う PC に `pwsh` があるか確かめる（小鷹さん・藤原さん） |
| G4 | **Team06 は正式の取り込み道具に入れない**。`import-production-ledgers.mjs` はチームが team1〜5・`scoring=true` に固定 | kodaka_work `scripts/import-production-ledgers.mjs` | 「中央 k6 → S3 固定 → 採点の取り込み」を Team06 で端から端まで流せない。正式の取り込み・`verify-snapshots`・`sales-report` を本物で初めて通すのは **12/15 03:00 の第1夜** | **要決定（小鷹さん）**：(a) 模擬 S3 の試験（#156 で合格）と 12/15 03:30 の確認で受ける（おすすめ・手間なし）／(b) 予行用の取り込み口を足す（コードの変更） |
| G5 | カタログ・需要・preflight・20枠の登録が 12/13 夜の手順に入っていない | final-check 手順 6b（「参加者が編集を始める前に」としか書いていない）・「時間の決まり」 | 夜の持ち時間（23:00〜23:30 は割り当て）に作業の枠が無い。初期化の前に読むと在庫がずれる | **要決定（小鷹さん・藤原さん）**：手順4c の後〜手順7 の前に誰がやるか。0:00 を越えるなら 12/14 9:00 までの早朝 |
| G6 | 有効化（R3）の後の見張り R4・TSV の R5 が手順に無い | final-check 手順11 | 有効化しても期限の見張りが無い・TSV が自動で出ない | 手順11 に R4・R5 を足す（小鷹さん） |
| G7 | 手順 6b は「現行セールは第3夜」だけ。13:03 の決定は第3・4夜（第4夜は通常の予約 API をセールの評価額で測る） | final-check 手順 6b | 読み違いのおそれ | 6b の確かめに「第4夜の別在庫」を足す（小鷹さん） |
| G8 | チームの ALB のルールの優先度 | `infra/modules/app-env/edge.tf`（運営 IP 4つごとに 3・5・7・9…）と中央経路の優先度9 | 運営 IP を13個以上にするとチームの反映が優先度9でぶつかって失敗 | 今は6個で問題なし。IP を増やすときの注意 |
| G9 | 古い記載 | PR #156 本文・STATUS.md 14行目（「50件・中央枠は未登録」） | 状況の読み違い | 次に STATUS を更新する人が直す |
| G10 | 比較用の環境の後片付けの日 | `reference/team6-five-lane` ほか | 1日 約1,900円（概算）が続く | **要決定（小鷹さん）**：証跡を固定したら消す日 |

突き合わせて問題が無かったもの：

- 見張りのセール期間（`watch.sale_start`・`sale_end` の既定 12/16 21:00〜12/18 00:00）＝ `schedule.json` の `publicSaleStart`・`publicSaleEnd` ＝ `score-all.json` の `sale`。
- 凍結：アプリのログインの凍結は 12/18 00:00 から（参加者の許可セットの `DenyAllAfterContestEnd`）、終わりは `schedule.json` の最後の夜の 03:00。中央ランナーは参加者のログインを使わない（API ID の照合と内部の合言葉だけ）ので、凍結の影響を受けない。
- `schedule.json` の SHA-256（760ad0dd…）は計画の `scheduleSourceSha256` と一致。20枠は 12/15〜18 の 00:00〜03:00 JST・team1〜5。
- チームの反映（障害・見張り）は SG のルール・ALB のルールを別の資源で持つので、中央経路の /32 とルールを消さない。
- 採点の取り込み（`ops/score/aws-snapshot.ts`）は `production/<大会ID>/runs/prod-…` を読む。大会 ID は G1 で決めた値を `ops/.out/contest/contest.json` の `contest` にも入れる。

## 6. Team06 で一周する予行（12/13 昼にできる形）

目的：本番と同じタスク定義 `:5` と同じ S3・EFS の流れで、「中央 k6 → 台帳 → S3 固定版 → 運営の集計」を一度通す。`transactions` の証跡も兼ねる。**採点外**（`scoring: false`）。

前提：Team06 のロックが空（持続試験が終わっている）・`pwsh`・`techcon` と `tp-team6` のログイン・kodaka_work と travel-pulse の main。

1. **入力**：Team06 の取引予行の承認（`approvedTeam: "team6"`・`approvedRunId`・`approvedMaxWrites`・`approvedCleanup`・結果不明の照合を試すなら `approvedLostReplyDemandId`）で `generate-production-demands.mjs` を流す（`--sale`・`--catalog`・`--capacity` は付けない。kodaka_work `docs/production-demands.md` の「Team06 の取引予行」）。
   **OK**：`validationMode` が `fixture` でない・件数が承認の上限以下。
2. **S3 に固定**：需要とマニフェストを `rehearsal-transactions/<予行の大会 ID>/inputs/` に `--if-none-match '*'` で置き、VersionId と SHA-256 を記録。
3. **起動**：`prepare-production-task.ps1 -Mode production-rehearsal -Team team6 -RuntimePath <runtime.json> -ContractPath <runtime_contract> -Team6InputsPath <2. の参照>` → 承認の後に起動（kodaka_work `docs/production-runbook.md` 3-4）。
4. **見る**：`load-ops.ps1 running` → `status`。ECS が STOPPED で終了コード 0。監視 Lambda の通知が Teams の運営の部屋に来る（G1 を直した後なら本番と同じ道筋）。
5. **S3 の固定版**：その run の `manifest.json`・`ledger.jsonl`・`delivery-events.jsonl.gz` に VersionId がある。manifest の `transactionProof` で予約・取消・結果不明の照合が各1件以上、`ledgerRoundTripVerified=true`。
6. **運営の集計に通す**：`aws s3api get-object --version-id …` で台帳を取り出し、運営リポジトリで `node ops/contest/contest.ts tally --ledger-dir <取り出した場所>`。**OK**：予約・取消の件数が manifest と一致。
   正式の取り込み（`import-production-ledgers.mjs`→`ops/score-all.sh verify-snapshots`→`sales-report`）は Team06 を受け付けない（G4）。ここは模擬 S3 の試験で代える（G4 の決定しだい）。
7. **後片付け**：承認どおり取り消し、ロック（`locks/rehearsal-transactions/team6/active.json`）が消えたことを見る。結果を docs/decisions-log.md に1行。

この予行は final-check の前提 (a)〜(f)（team1〜5 を触る）と別のチーム・別のアカウントなので並行できる。ただし Team06 の見張り・参加者 CI/CD の予行と時間が重ならないよう、流す前にチャットで声をかける。

## 7. 再現のしかた（読むだけ）

```bash
aws s3 ls s3://travel-pulse-tfstate-481116707014/contest-k6/ --recursive --profile techcon   # state の一覧
aws scheduler list-schedules --profile techcon --region ap-northeast-1 --query 'Schedules[].[GroupName,Name,State]' --output text
aws s3 ls s3://travel-pulse-k6-production-481116707014-apne1/production/ --recursive --profile techcon
```

計画は kodaka_work の各 README のとおり（`TF_DATA_DIR` はリポジトリの外、`-lock=false` で読むだけ）。Scheduler の計画に渡す時刻表は pwsh 7 で `plan-production-schedules.ps1 -SchedulePath <travel-pulse>/ops/contest/schedule.json` の出力を UTF-8 で保存したもの。計画ファイル・変数ファイルはリポジトリに入れない。
