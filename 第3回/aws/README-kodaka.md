# TRAVEL-PULSE AWS 開催準備の棚卸し

運営用の読み取り専用ツール。master と team1〜6 の AWS 構成、GitHub の配布・CI/CD、ローカルの設計・実装を収集し、開催準備をチーム別に判定する。全体判定は本番の team1〜5 と master の運営共通項目を集計する。team6 の検証結果もアカウント別に表示する。

## 実行

Python 3.10 以降と AWS CLI v2 を使用する。運営リポジトリと関連 worktree を探索し、同じソースにある `ops/envs.conf` と `ops/acct-confirmed.conf` を照合する。対応表の競合や読み取り不能は事前確認に記録する。`aws configure list-profiles` で既存プロファイルを調べ、運営の IAM Identity Center 設定を使って不足分だけ一時ファイルに作る。新旧の SSO 設定形式に対応する。master・team1〜6 で個別に `aws sts get-caller-identity --profile <実際のプロファイル>` を実行し、正式アカウント ID と一致した対象を収集する。 [AWS CLI の SSO 設定](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sso.html) [STS の接続先確認](https://docs.aws.amazon.com/cli/latest/reference/sts/get-caller-identity.html)

GitHub は `gh auth status --hostname github.com` と各 Private リポジトリの API アクセスを確認する。既存の Git Credential Manager の認証を利用できる場合は、今回の子プロセスだけで `gh` に渡す。配布先の HEAD はリモート `main` を正本とし、Actions の同一 SHA の push、対象試行と ECR の登録、ECS タスク定義と稼働コンテナを照合する。運営の通常設定と参加者 CI/CD では、用途に合うブランチのコミットを使う。レポートに選択理由と SHA を記録する。 [GitHub CLI の認証状態](https://cli.github.com/manual/gh_auth_status) [試行別の Actions ジョブ](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt)

漏えい検査には正式 CI/CD ソースの `ops/participant/check.sh` と、その実行環境が必要。スターターの再現には Node.js とロックファイルに対応する TypeScript も使う。別のディレクトリに用意した場合、`TP_TS_DIR` に `node_modules/typescript` を持つ親を指定できる。

PowerShell で `第3回/aws` から実行する。

```powershell
python .\aws.py --no-pause
python .\aws.py --operator-repository $OperatorRepo --output-dir .\reports --workers 6 --no-pause
```

| 引数 | 既定値・動作 |
|---|---|
| `--output-dir` | `aws.py` と同じディレクトリ |
| `--mapping` | 正式な `ops/envs.conf` の明示。省略時は運営リポジトリと関連 worktree を探索 |
| `--source-root` | 追加のソース探索先。複数指定可 |
| `--operator-repository` | 運営リポジトリの明示。省略時は自動探索 |
| `--workers` | 12。実行時に 1〜16 に収める |
| `--no-pause` | 終了時の Enter 待ちを省略 |
| `--skip-github` | GitHub リモートへの読み取りを省略。配布や実行履歴が未確認の項目は UNKNOWN |

## 結果の読み方

team6 のローカルには、PUSH から直接配備する経路と、運営が起動する trusted release の設計がある。各経路の対象、条件、リモート実行証跡を個別に確認する。チーム1〜5への同一経路の配布・有効化は、チームごとの証跡に基づく。

同一時刻の `.md` と `.json` を日本語の曜日を含む既存の日付形式で保存する。Markdown は三つの準備判定、接続・認証、UNKNOWN の根本原因、チーム別の必須項目と AWS との差分を先頭に示す。JSON の `preflight` に認証、`required_status_counts` に必須判定の件数、`unresolved_causes` に取得不能などの原因を記録する。原因別件数は一つの項目に複数の独立した原因がある場合に重複する。

起動時に暫定Markdownを作成し、照会の結果が確定するたびに同じファイルを更新する。外部プロセスのロックで更新できない間も取得を続け、次に保存できる時点で蓄積した結果をまとめて反映する。正常終了時と Ctrl+C による中断時は Markdown と JSON の両方の保存を試みる。終了コードは正常終了が 0、保存エラーが 1、部分レポートを保存できた中断が 130。

| 判定 | 意味 |
|---|---|
| `PASS` | 必須の証跡が揃い、確認した設定・実行結果が期待値に一致 |
| `FAIL` | 確定した期待値への不一致、または完全な取得から必須の対象が存在しないと確認 |
| `UNKNOWN` | 権限、認証、未照会、保持期間、部分取得、期待値の未確定などで判定に必要な証跡が不足 |
| `NOT_APPLICABLE` | ソースで対象外と確認できる |

証跡には取得の成否、取得日時、試行回数、依存関係、完全性を記録する。P0 の必須項目に FAIL または UNKNOWN がある評価軸は開催準備完了にならない。`collection.complete: false` は取得や必須証跡に穴があることを示す。照会が未実施または権限拒否の場合も、その状態を記録する。

AWS CLI が対応する API では JSON 出力の自動ページネーションを利用する。未処理の継続トークン、履歴の取得上限や一部リソースの失敗は判定時に考慮する。CLI が内部で消費したページ数や、サービスの保持期限より古い結果はレポートから復元できない。 [AWS CLI のページネーション](https://docs.aws.amazon.com/cli/latest/userguide/cli-usage-pagination.html) [ECS の停止タスク](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/stopped-task-errors.html)

レポートの用途は運営の内部確認。環境変数、ポリシー、Scheduler の入力、実行履歴などは安全な許可リスト・要約・マスキングを通す。テスト用データによる出力は実測と区別する。実効権限、DB 内部のスキーマや初期データ、参加者本人のログインは、構成情報だけで準備完了と判定しない。

## 運営用の作業判断

各判定の `operational_state` と必須件数の `required_operational_counts` を追加した。従来の `status`、必須件数、全体判定は維持する。運営の開催承認には別途、手順書に沿った確認が必要になる。

- `VERIFIED` は照合済み、`NOT_APPLICABLE` は対象外。直接デプロイの信頼条件と発行済みセッションの時刻制限がともに一致した場合、参加者の開始前はその2項目を `READY_FOR_START` とする。デプロイ実績、SSO 割当、開催承認は別に確認する。
- `INTENTIONAL_HOLD` は、開始前に直接デプロイの手動停止を GitHub で確認し、対象 main に実行証跡がない場合、または Terraform の緊急停止用 Deny に一致する場合。緊急停止時の稼働判定は FAIL のまま。GitHub 取得失敗から手動停止は推測しない。
- `PENDING_EXECUTION` は確定日程で将来の予約登録や実行を待つ項目。`PENDING_APPROVAL` は将来分の有効化を要する無効な予定。予約の対象・設定が正しいか、有効化の承認が出たかは別々に確認する。
- `EVIDENCE_MISSING` は証跡不足、`CONFIG_MISMATCH` は設定や実測の不一致、`BLOCKED` は認証や権限の問題。開始後も実行証跡が得られない場合は将来の実行待ちとして扱わない。

## ローカルテスト

```powershell
python -m unittest discover -s tests -v
```

照会やリモート結果はモック・フィクスチャで検証する。目的・照会・比較の対応は [AWS取得項目対応表](./取得項目対応表.md) を参照。
