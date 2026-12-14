# TRAVEL-PULSE（運営専用・非公開）

Mothercomputer 社内テックコンテスト 2026（12/14〜17）の題材アプリと AWS 環境。
**参加者に、このリポジトリの存在も中身も知らせない**（コード・障害・答えを含むため）。

> **★ 最新の決定は [docs/decisions-log.md](docs/decisions-log.md)**（新しいものが下。前回読んだところから下を読む）。ほかの資料と食い違ったら決定ログが正。

## 役割
| 人 | 担当 |
|---|---|
| 藤原 | 土台：正常に動く見本のアプリ・チームごとの環境・運営の道具・手順書 |
| 小鷹 | 大会の中身：競技ルール・採点・参加者の権限・障害と課題の埋め込み |
| AI（Claude ほか） | 土台の構築の実作業。AWS への反映（apply/destroy）は、計画を藤原か小鷹に見せて、その都度 OK をもらってから |

## 何があるか
- **題材**：ホテル予約サイト（お客様向けの画面＋管理画面・経営ダッシュボード＋タイムセール）
- **環境**：master（正常稼働の見本）と、チームごとの環境（**参加5チーム＝team1〜5・team6 は練習／確認用**。チームごとに別の AWS アカウント）。中身は同じで、チーム同士は混ざらない（確認済み）
- **今の状態**：STATUS.md の先頭（立っているか・費用・次の一手）

## 最初に読む（小鷹さん向け、この順で）
| 順 | ファイル | 中身 |
|---|---|---|
| 1 | この README | 全体像 |
| 2 | [docs/decisions-log.md](docs/decisions-log.md) | **決まったこと・変わったことの記録**（時系列・新しいものが下）。これが正 |
| 3 | [docs/kodaka-handover.md](docs/kodaka-handover.md) | 引き継ぎの入口（仕込み・見張り・大会の流れ・困ったとき） |
| 4 | [docs/final-check-1213.md](docs/final-check-1213.md) | 12/13 夜の最終確認（初期化 → 障害を入れる → 確かめ → SSO の割り当て） |
| 5 | [docs/kodaka-agenda.md](docs/kodaka-agenda.md) | **決めること**の一覧。項目ごとに選択肢・AI のおすすめ・期限。決定欄が空のものが未決定 |
| 6 | [docs/contest-ledger.md](docs/contest-ledger.md) | **課題台帳**。作るときに分かっていて残した弱点の一覧で、課題に使える候補。行ごとに「採用（課題にする）・修正・不採用」を決める。**答えなので参加者に見せない** |
| 7 | [docs/design.md](docs/design.md) | アプリの設計（画面・数字・タイムセール） |

## 使うときに読む
| ファイル | いつ |
|---|---|
| [docs/aws-access.md](docs/aws-access.md) | AWS へのログインと反映の流れ |
| [docs/ops-tool.md](docs/ops-tool.md) | 運営の道具 `ops/teams.sh`：環境をまとめて見る・立てる・消す・管理ユーザーを作る |
| [docs/master-runbook.md](docs/master-runbook.md) | master の手順書（イメージの置き方・負荷試験・**途中で失敗したときの復旧**） |
| [docs/teams-runbook.md](docs/teams-runbook.md) | チーム環境の手順書 |
| [app/loadtest/README.md](app/loadtest/README.md) | 負荷試験（閲覧・予約・タイムセールの殺到・在庫と売上の点検） |
| STATUS.md の「ローカル起動」 | アプリを手元（Docker）で動かす |

## 読まなくてよい
- `DEV_MEMO.md`：開発の経緯の記録（なぜそうしたか。困ったときに検索する）
- `AGENTS.md`・`CLAUDE.md`：AI への指示書（守ってほしい決まりは上の「役割」と各手順書に書いてある）

## フォルダ
| パス | 中身 |
|---|---|
| `app/` | アプリ（api・web・負荷試験 loadtest・Docker） |
| `infra/` | AWS の設計図（Terraform）。`master/`・`teams/teamN/`・共通の部品 `modules/`・イメージ置き場 `shared/`・土台 `bootstrap/`（触らない） |
| `ops/` | 運営の道具 |
| `docs/` | 上の資料 |

## 守ること
- 予算は全期間で約15万円（上限）。費用の大きい変更は、見込み額を書いてから
- AWS キー・パスワードをコード・資料・チャットに書かない
- このリポジトリの内容を社内チャット・共有リンクに出さない
