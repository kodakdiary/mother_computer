# 運営用の道具（ops/teams.sh）

master・team1〜6 をまとめて見る・計画する・反映する・消えたか確かめる・管理ユーザーを作る。
Git Bash（Windows）で動かす。反映は [AGENTS.md 第4章](../AGENTS.md) に従う。12/13 夜の包括承認が適用される今回の依頼では、以下の「OK」は承認範囲との照合で確認する。チームごとの保存計画と実際の差分は必ず確認する。

```bash
export AWS_PROFILE=techcon
TF=terraform   # PATH に無い場合は WinGet の terraform.exe を指定（master-runbook と同じ）
export TF
# aws が PATH に無い場合：export PATH="$PATH:/c/Program Files/Amazon/AWSCLIV2"
```
ログインが切れていたら（PowerShell）：`& "C:\Program Files\Amazon\AWSCLIV2\aws.exe" sso login --profile techcon`

## コマンド
| コマンド | すること | AWS を変えるか |
|---|---|---|
| `ops/teams.sh status [環境\|all]` | 状態の表：立っているか・health・台数・イメージ・DB とキャッシュ・直近15分の 5xx と API の CPU・URL | 見るだけ |
| `ops/teams.sh plan <環境...> --tag <タグ>` | 立てる・変える計画を並列で作り、検査して表にする（計画の番号つき） | 見るだけ |
| `ops/teams.sh plan-destroy <環境...>` | 消す計画を作り、検査して表にする | 見るだけ |
| `ops/teams.sh apply <環境=計画の番号...>` | **見せた計画だけ**を並列で反映し、結果を表にする。番号が表と違えば1つも反映しない | **変える（OK の後だけ）** |
| `ops/teams.sh gone <環境\|all>` | 消えたかを25種類（VPC が残っていれば中の ENI も）で直接確かめる。aws が失敗したら NG（DB の控えが消えるまで最大5分待つ） | 見るだけ |
| `ops/teams.sh admin-add <ユーザー名> <環境...>` | 管理ユーザー（staff）を作る。仮パスワードを1回入力（表示しない）、本人が初回ログインで変える | ユーザーだけ |
| `ops/teams.sh admin-list [環境\|all]` | 管理ユーザーの一覧 | 見るだけ |
| `ops/teams.sh admin-remove <ユーザー名> <環境...>` | 管理ユーザーを消す | ユーザーだけ |
| `ops/teams.sh rotation [環境\|all]` | DB パスワードの自動変更が止まっているかを見る（有効なら NG） | 見るだけ |
| `ops/teams.sh rotation-off <環境...>` | DB パスワードの自動変更を止め、止まったことを読み直して確かめる（台帳 L-12） | **変える**（パスワードの設定だけ。all 不可） |

環境は `master team1 team2 team3 team4 team5 team6`。

### 環境とアカウントの対応表（ops/envs.conf）
運営の道具（teams.sh・reset.sh・score.sh・partner.sh）は、どの環境がどのアカウント・リージョン・プロファイルにあるかを
`ops/envs.conf` から読む。各コマンドの頭で「今いるアカウントが表の値か」を確かめ、違えば**何もせずに止まる**
（別のアカウントを調べて「0件＝消えた」と誤らないため）。state とアプリの置き場は `ops` 行のアカウントで見る。
- 現在のプロファイル・アカウントは `ops/envs.conf` で確認する。運営の `ops` 行でプロファイル `-` の場合は現在の `AWS_PROFILE` を使う。
- 計画（plan）にはアカウント・リージョンが記録され、表が変わった後の古い計画は反映（apply）できない。
- 初期化の記録（`ops/.out/<環境>/reset.status`）は「状態 環境 版 実行ID 時刻 アカウントID リージョン」。
  状態は OK（初期化に合格）・INCOMPLETE（途中で終わった）・USED（採点で使った）・DIRTY（`ops/partner-check.mjs` がデータを変えた）。**OK 以外は採点（score.sh）に進めない**。
  `ops/partner-check.mjs`（掲載施設向け画面の確認）は在庫の書き戻しと確認用の予約でデータを変えるので、変える前に DIRTY を書き、終わり方を問わず（合格・NG・通信の失敗でも）最後に「要初期化」を出す。次の確認・採点の前に `ops/reset.sh <環境> --yes=<環境>` → `--check`。大会中の環境では流さない。
  アカウントの無い古い形の記録は `481116707014`・`ap-northeast-1` とみなす（今の環境は初期化し直さなくてよい）。
- **環境のロック（12/9 GPT の再レビュー⑪）**：初期化（reset.sh）・採点（score.sh）・掲載施設向け画面の確認（partner-check.mjs）は、
  同じロック `ops/.out/<環境>/env.lock`（mkdir で作れた者が持ち主。中の `owner` に「pid コマンド 開始時刻 合言葉」）を始める前に取り、終わるまで持つ。
  取れなければ何も変えずに止まり（終了 2）、持ち主を出す。score.sh はロックを取ってから記録を読むので、OK を読んでから USED を書くまでの間に
  ほかの処理が割り込めない。reset.sh が最後に OK を書くのもロックの中。`--check`（見るだけ）はロックを取らない。
  **持ち主が落ちてロックが残っても自動では消さない**：持ち主の処理が終わっていると確かめてから `rm -r ops/.out/<環境>/env.lock` で消し、初期化から流し直す。
  同じ PC の `ops/.out` だけを見る（別の PC で同じ環境に流すのは止められない＝運営の PC は1台で流す）。
  大会の負荷配信（ops/contest）はこのロックを取らない（初期化せずに大会中ずっと流すもの。大会中の環境では初期化・採点の予行・掲載施設向け画面の確認を流さない）。
- 表の書き換え（チーム別アカウント案への切り替え）は、計画を見せて OK をもらってから（docs/plan-accounts.md）。
- 運営アカウントの外の環境（チーム別アカウント案）は、state を `teams-acct/<アカウントID>/<環境>/`（運営アカウントの S3）に置き、
  state 側は ops 行の認証、資源はその環境のプロファイル、アプリは運営アカウントの置き場から取り出す。外に置けるのはチーム環境だけ（プロファイル必須・東京だけ）。
- 新しいアカウントの点検は `ops/acct-check.sh <環境>`、参加者の権限の確認は `ops/participant-check.sh <環境> --profile <参加者> --permset <許可セットの名前>`。
  最初の1件を通す手順は docs/acct-arrival-runbook.md。

## よくある流れ
```bash
# 立てる（例：6チーム）
ops/teams.sh plan team1 team2 team3 team4 team5 team6 --tag a182317   # 表を藤原さんか小鷹さんに見せて OK
ops/teams.sh apply team1=1a2b3c4d team2=…   # 表の最後に出る案内をそのまま使う（番号は計画ごとに違う）
ops/teams.sh status all
ops/teams.sh admin-add ops-fujihara team1 team2 team3 team4 team5 team6
ops/teams.sh rotation-off team1 team2 team3 team4 team5 team6   # 大会用に立てたら毎回（C2）。立て直した環境も
ops/teams.sh rotation all

# アプリを新しい版に入れ替える：新しいタグで plan → 「置き換え」が出る（判定は 要確認）→ OK → apply

# 消す
ops/teams.sh plan-destroy team1 team2 team3 team4 team5 team6          # 表を見せて OK
ops/teams.sh apply team1=… team2=…   # 表の最後の案内のまま
ops/teams.sh gone all
```

## 計画の検査（plan の表）
| 判定 | 意味 |
|---|---|
| OK | そのまま見せてよい |
| 要確認 | 反映はできる。理由を読んで、藤原さんか小鷹さんに説明してから（例：消す・置き換えを含む、指定のタグが計画に見えない） |
| NG | 反映できない（計画を消す）。他の環境の名前が混ざる・NAT を作る・**データが消える**（立てる・変える計画で DB・キャッシュ・ユーザープール＝管理ユーザーごと・キューを消す／置き換える）・消す計画に作るがある・計画を作れない |

- 計画の番号＝計画のファイルの指紋。表を見せた後に同じ環境の計画を作り直すと番号が変わり、古い番号では反映できない
- データが消える変更がどうしても要るときは、道具ではなく手順書（master-runbook・teams-runbook）で、理由を書いて藤原さんか小鷹さんが判断する
- この PC の IP（画面に入れる送信元）は自動で調べる。別の IP・複数にするときは `--ip 1.2.3.4/32,5.6.7.8/32`。**並べなかった IP は画面に入れなくなる**（外れる IP は判定 要確認・理由に出る）
- 計画と記録は通常 `ops/.out/<環境>/`（Git 管理外）。全文は `plan.txt`、反映の記録は `apply.txt`。Terraform の検査用 `plan.json` は保存済み `plan.bin` から生成し、構造を検証できたものだけを採用する。古い検査 JSON は再計画時に消す。計画の承認には件数・対象・必要な変更の要約を使う。PR の Terraform 検査も件数と結果のみを出す。
- **入口のパスワード（edge_auth）の環境**は、計画のたびに `TF_VAR_edge_auth=true` を付ける。付け忘れると CloudFront・KVS を消す・作り直す計画になり NG（参加者の URL が変わる・パスワードが消える）。資源が変わらず出力だけ変わる計画（Plan: の行が無い）は 0/0/0 として読む。詳しくは docs/edge-auth.md
- **運営の見張り（watch。docs/watch.md）**は `TF_VAR_watch` を付けなければ今の設定（state の `watch_json`）を引き継ぐ（課題の仕掛け faults と同じ）。止めるときは `TF_VAR_watch='{}'` を明示。項目名・閾値の名前の打ち間違いは計画の前に止まり、見張りが変わる計画は「要確認」。`gone` は見張りのクラスタ・起動の予定（Scheduler）も見る。今の設定が読めなければ止まり、on なのにその版のイメージ（`travel-pulse/watch:<版>`）が無ければ NG。見張りが動いているかは `ops/watch-status.sh check`（docs/watch.md 7.）

## 保存した計画の取り扱い

- 保存済み計画、JSON、エラー記録には機密値が含まれうるため、利用する運営者だけがアクセスできるローカル領域に置く。Git・PR コメント・CI 成果物・チャットへの計画全量の掲載は禁止。Windows では ACL を確認し、OneDrive などの同期領域の worktree で実行する場合は、非同期の運営用フォルダを `TP_OPS_OUT` で指定する。
- `apply` は Plan ID と保存済み計画を照合し、同じ計画から JSON を生成して、対象 ECS サービスの稼働版を計画時と比較する。JSON や AWS の稼働版が読めない場合は停止する。`--fault-only` ではコンテナ名ごとに検査し、アプリ版が変わる障害計画と参加者 Digest 版での通常の障害計画を拒否する。
- `plan … --tag <版> --fault-change`（12/13 夜の手順4b。`TF_VAR_faults` 必須）は、計画の変更（no-op・read 以外）を1件ずつ仕掛けの許可リスト（`ops/lib/check-fault-plan.cjs`）と照合し、外れた変更が1件でもあれば NG にする。許可するのは、指定した仕掛けに対応する次の変更だけ。
  - `no_watch` の警報7つの削除と、api・web・worker のログ保存期間を1日にする変更。`waste` の3資源の作成。
  - api・worker のタスク定義の置き換えと、同じタスク定義を参照する ECS サービスの版の付け替え。コンテナの版は `check-fault-images.cjs` で確認し、参加者の版を戻す計画を拒否する。
  - `db_maxconn` で指定した接続数への変更。反映方法は再起動待ち（`pending-reboot`）に限る。
  - 判定の回帰試験はリポジトリ直下で `node --test ops/test/check-fault-plan.test.cjs` を実行する。
- 同じ環境の再計画・反映や期限切れの検出後は古い検査 JSON を再利用しない。操作の無い期間には自動清掃が走らないため、120分の承認可能期間を過ぎた不要な検査 JSON と一時ファイルは、運営が対象を確認して削除する。

## 安全のための決まり
- apply は `all` を受け付けない。環境を名前で並べる
- 計画を作ってから120分を過ぎたら反映しない（作り直して見せ直す）。使った計画は二度と反映しない
- 並列のうち1つが失敗しても、他は最後まで進める。最後の表で NG の環境を見る
- 反映を始めた計画は「使用中」（plan.inuse.bin）に移す。途中で止まっても同じ計画は二度と使えない（作り直して見せ直す）
- 反映の途中で Ctrl-C や窓を閉じても、terraform は裏で最後まで動くことがある。`status` で鍵が外れるのを待ってから次へ
- aws・terraform が失敗したとき（ログイン切れ・権限・通信）は「確かめられない（NG）」と出す。「0件」「鍵なし」「立っていない」と取り違えない
- 同じ環境に、道具を2つ同時に流さない（計画のファイルを奪い合う）
- 環境のフォルダに `errored.tfstate` があれば、計画も反映もしない → **master-runbook 7章「消すのが途中で失敗したら」**
- state の鍵が掛かったまま（反映の途中で PC やセッションが切れた等）でも、計画も反映もしない。`status` に「鍵が掛かっている（時刻から）」と出る。terraform が動いていないことを確かめ、藤原さんか小鷹さんの OK を取ってから `force-unlock`（同じく master-runbook 7章）。前回の反映の結果は `apply.txt` を見る（途中で切れた反映の古い結果は、反映の前に消すので残らない）
- 大会用のアカウント（481116707014）以外にログインしていたら止まる

## 道具の検査
`bash ops/test/teams-test.sh`（偽物の terraform・aws を使う。AWS・費用なし。数分かかる）。
道具を直したら流す。検査をわざと壊した写しで NG になることも確かめてある（他チーム名・NAT・古い計画・パスワードの表示・Windows のパス変換・前回の反映の記録の消し忘れ・別チームの計画の反映・消え残りの種類の抜け・Stack タグ・aws の失敗・鍵の確認の失敗・データが消える計画・使用中の計画・計画の番号・パスワードの自動変更を止めたか読み直さない・入口の形）：
`TP_OPS_SRC=<壊した写し> bash ops/test/teams-test.sh`

管理ユーザーの仮パスワードは aws の引数で渡すので、同じ PC のプロセス一覧からは見える（本人が初回ログインで変える前提。共用の PC では使わない）。

## 初期化の道具 `ops/reset.sh`（12/4 追加）
1つの環境の DB を「その版の見本データだけ」に戻す。採点・リハーサルの後や、名前・10社のデータを入れ替えた版を入れた後に使う。**環境のデータを全部消す（参加者の変更も残らない）ので、藤原さんか小鷹さんの OK の後だけ**。
| 使い方 | 中身 |
|---|---|
| `ops/reset.sh team1 --check` | 今の状態と、この版の見本の期待値を数える（見るだけ） |
| `ops/reset.sh team1 --yes=team1` | 初期化する（環境名を2回書く） |
| `ops/reset.sh master --yes=master --allow-master` | master（正常な見本）を初期化する |

- 手順：対象の情報を表示 → 元の台数を `ops/.out/<環境>/reset.orig` に保存 → API と worker を0台 → キューを空にして60秒待つ → DB の全部の表を消して見本データを入れ直す（新しい版は1つのトランザクション）→ 台数を戻す → 直後と3分後に数える。
- 合格：競技のデータ（予約・請求・売上・口コミ・問い合わせ・在庫の予約数・セールの販売数）が0、施設・事業者の数と施設ごとの持ち主がその版の見本どおり、直後と3分後が同じ、API・worker が元の台数で動き、入口の `/api/health` が 200。結果は `ops/.out/<環境>/reset.status` に「OK または INCOMPLETE・環境・配備中の版・実行 ID・時刻」の1行。**INCOMPLETE の環境は採点に進めない**（採点の道具を作るときに、この印を見て止める）。
- 途中で止まったら：もう一度流す（保存した元の台数で戻す）。**DB を消し始めてから合格するまでは `reset.unsafe` を置き、その間に終わったら API と worker を0台のまま止める（空の DB で動かさない）。この印は次の実行にも引き継ぎ、合格して初めて消す**。止める前に控えたタスクが本当に STOPPED になるまで待ってから、キュー・DB に進む（一覧・照会の失敗は空とみなさず止まる）。台数を戻した後の検査で失敗したときも、API と worker を0台に戻して止まったことを確かめる。DB を書き換えるタスクの ID は `reset.dbtask` に残し、次の実行はそれが STOPPED と確かめるまで進まない。
- 時間：約7〜8分。
- 無いもの：「施設・料金などの参加者の変更を残したまま、予約や売上だけを消す」初期化（計画13章の (a)）は作っていない。参加者の変更を残したいときは、初期化の前に別の方法で保存する（要決定）。
- 同じ環境の採点・掲載施設向け画面の確認とは同時に流さない（上の「環境のロック」。前の `reset.lock` は `env.lock` に変えた）。
- 検査：`bash ops/test/reset-test.sh`（偽物の AWS で、成功・途中の失敗・やり直し・前の版の DB・タスクが止まらない場合・前回の DB のタスクの追跡など22通り）。

## 採点の予行の道具 `ops/score.sh`（12/4 追加。採点の方式 A1 は未決定）
`ops/score.sh team1` で、その環境に負荷試験（閲覧・殺到・整合の確認）を流し、結果を `ops/.out/<環境>/score-<実行ID>.txt`（全文）と `.json`（要約：シナリオごとの合否・想定外のエラー数・殺到の p50/p95）に保存する。採点用の管理者は使い捨てで作って、最後に必ず消す。
- **始める条件**（どれかが違えば何もせずに止まる）：`reset.status` が OK、記録の環境名が同じ、記録の版が今配備中の版と同じ、記録の実行 ID がまだ採点に使われていない。INCOMPLETE・記録なし・読めない・古い形の記録は拒否する。
- 採点は予約・セールを作るので、**採点し直すには `ops/reset.sh` で初期化し直す**（使った実行 ID は `scored.ids` に残り、記録は USED になる）。
- terraform の場所は `TF`（`ops/teams.sh` と同じ）。
- 負荷試験の間は環境のロックを持つ（上の「環境のロック」。初期化・掲載施設向け画面の確認は止まる）。
- 検査：`bash ops/test/score-test.sh`（偽物の AWS と負荷試験の代わりで9通り）。

## 運営の手動配備 `ops/participant-deploy.sh`（Team06 の予備手段）
提出物の検査 → イメージ（Docker・人の了承の後）→ `teams.sh plan` を今の入口の許可を全部渡して作り、計画の中身が「タスク定義のイメージとサービスの向け先だけ」かを検査 → 人が `teams.sh apply` → `verify` → `rollback`。DB の初期化はしない。手順・止めるもの・要決定は docs/participant-deploy.md。
- `teams.sh plan` は手動配備のタグ（`p-teamN-<7桁>`）を受け付け、そのチームにだけ入れる。計画に自動デプロイしたサービスを Terraform の版へ戻す差分が出た場合、通常の apply は止まる。承認を受けて意図的に戻す場合は、新規デプロイを停止して `ops/teams.sh apply --replace-participant-release teamN=<plan-ID>` を1チームずつ実行する。参加者 ECR の Digest 版の復旧手順は [参加者の自動デプロイと運営の復旧](participant-deploy.md) を参照。
- 検査：`bash ops/test/participant-deploy-test.sh`。

## 入口のパスワードの道具 `ops/edge-pass.sh`（12/9 追加。docs/edge-auth.md）
- `ops/edge-pass.sh set <環境> [ユーザー名]`：チームの入口のパスワードを登録・変更する（ユーザー名は省くとチーム名。2回打つ・画面に出さない・平文はどこにも置かない。KVS に sha256 だけ）
- `ops/team-logins.sh apply|check <表> [環境...]`：入口・管理画面・掲載施設向け画面のログインをまとめて設定し、CloudFront 経由で確かめる（表の形・置き場所は docs/edge-auth.md の「まとめて設定する」）
- `ops/edge-pass.sh check <環境>`：登録の有無だけ出す（値は出さない。未登録なら誰も入れない）
- 試験：`ops/test/edge-pass-test.sh`（偽物の AWS）、`node ops/test/edge-auth-test.mjs`（入口の判定を偽物の KVS で）
