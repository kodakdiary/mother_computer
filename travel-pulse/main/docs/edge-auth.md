# 入口のパスワード（edge_auth）

12月13日の変更案では通常環境の時刻判定に `ops/contest/schedule.json` の `teamRoster[].executionEnabled` を使う。参考組を含めた6組に同じ時間を適用し、予行用レーンは対象外とする。参加者権限を付ける対象は変わらない。実環境は各組の差分確認と承認を経て反映する。

> 運営専用。12/9 藤原さん決定：大会の参加者はリモートでばらばらの場所からつなぐため、IP の制限の代わりに
> **CloudFront を入口にして、チームごとの共通パスワード（Basic 認証）**で入れる。

## 形

```
参加者のブラウザ ──HTTPS──▶ CloudFront（https://xxxx.cloudfront.net）──HTTP＋秘密のヘッダ──▶ ALB ──▶ 画面・API
                              └ CloudFront Functions：Basic 認証（正解は KVS に sha256）
運営の PC（allowed_cidrs）──HTTP──────────────────────────────────▶ ALB（採点・管理確認用）
運営 AWS の中央 k6 ──承認された送信元と /api/* の経路────────────────▶ ALB（夜間の本番配信）
```

- 入口の URL は CloudFront が用意する `https://xxxx.cloudfront.net`（ドメインを取らない。HTTPS）。`terraform output edge_url`、または `ops/teams.sh status` の後に infra の output で見る。
- パスワードの正解は CloudFront の KeyValueStore（`tp-<環境>-edge`）のキー `cred` に「ユーザー名:パスワード」の sha256 で置く。**ユーザー名はチーム名**（例 `team6`）。平文はどこにも置かない。
- 正解が無い・読めないときは**誰も入れない**（開かない側に倒す）。
- 例外：管理画面の API（`/api/admin/…`）に `Authorization: Bearer` が付いた要求だけは、入口のパスワードなしで通す（画面の fetch が Bearer で上書きするため。中身は API が Cognito で確かめる。台帳 L-53）。
- 既存の ALB 直アクセスは CloudFront の秘密のヘッダまたは運営の allowed_cidrs で守る。本番中央 k6 には別途承認した送信元と API に限る経路を用意する。[配信手順](contest-delivery.md)
- `edge_auth=false`（既定）のときは何も作らず、ALB も今と1行も変わらない（12/9 team6 で計画して確かめた：資源の変更0・出力が2つ増えるだけ）。

## 作る（環境ごと。反映は人の OK の後）

1. 計画：`TF_VAR_edge_auth=true TF_VAR_partner_portal=<今の値> ops/teams.sh plan <環境> --tag <今の版> --ip <今の許可を全部>`
   - 作る12・変える3・消す0 になること（CloudFront・関数・KVS・ランダムの秘密・SG と規則・ALB の振り分けの規則6つ。変えるのは ALB と既定の行き先と /api/* の規則）。
   - **edge_auth の環境を計画するときは、毎回 `TF_VAR_edge_auth=true` を付ける**。付け忘れると CloudFront と KVS を消す計画になり、`teams.sh` が NG で止める（参加者の URL が変わる・パスワードが消える）。参加者の版の入れ替え（`ops/participant-deploy.sh`）も同じ（付け忘れると計画の検査が NG）。
   - `allowed_cidrs` は12個まで（ALB の規則に4つずつ書くため）。
2. OK → `ops/teams.sh apply <環境>=<番号>`。CloudFront の配備に数分〜15分かかる。
   - 反映の途中、数秒〜数十秒、運営の IP からも 403 になることがある（振り分けの規則を入れ替えるため）。大会中には反映しない。
3. 入口の URL を控える（`cd infra/teams/<環境> && terraform output -raw edge_url`）。

## パスワードを登録する・配る

1. `ops/edge-pass.sh set <環境> [ユーザー名]` → パスワードを2回打つ（画面に出ない。10文字以上・大文字・小文字・数字・「:」は使えない。規則は `ops/lib/pwrule.sh` に1か所）。ユーザー名を省くとチーム名。数秒〜1分で効く。
   - 入口・管理画面・掲載施設向け画面をまとめて設定するなら `ops/team-logins.sh apply <表>`（下の「まとめて設定する」）。
2. `ops/edge-pass.sh check <環境>` → 「登録済み」（値は出さない）。
3. チームに配るもの：入口の URL・ユーザー名・パスワード。**パスワードはチームごとに変える**。配る経路は人が決める（チャットに平文で残さない）。

## まとめて設定する（12/9：team1〜5）

`ops/team-logins.sh apply <表> [環境...]` で、環境ごとに次を順に行い、最後に確かめる。

1. 入口のパスワード（`ops/edge-pass.sh set`。KVS に sha256 だけ）
2. 管理画面のユーザー（Cognito に直接作る・staff グループ。掲載施設のグループに入っていれば止まる）
3. 掲載施設向け画面のユーザー（`ops/partner.sh add`）
4. 2人のパスワードを本パスワードにする（初回の変更を求めない）
5. 確かめる：入口が資格情報ありで 200・なしで 401。CloudFront 経由の `/api/admin/me` で管理画面＝hq、掲載施設＝partner と事業者コード

表はタブ区切りで `環境 入口ID 入口パス 管理ID 管理パス` に続けて `掲載ID 掲載パス 事業者コード` の3列を何社でも（12/10〜）。今の設定を触らない入口・管理画面は「-」（team6 など）。**パスワードが入るので、リポジトリの中なら ops/.out/ の下（git に入らない）か、リポジトリの外に置く**（それ以外は止まる）。`check <表>` は設定せず確かめるだけ。

12/9 の割り当て（藤原さん）：team0N は入口・管理画面とも ID `team0NID`、掲載施設は `team0N-hotel`（事業者 VELTORIA・1チーム1社）、パスワードも番号入りの決まった形（値はここに書かない。L-55）。

12/10 の変更（藤原さん）：掲載施設は**全10事業者分を team1〜6 に**作る。ID＝事業者コードの小文字（veltoria・miora・aokaji・harunagi・hodoke・kuzunoya・lindecross・pockestay・shizuse・sotone）、パスワード＝そのチームの共通のもの。`team0N-hotel` は廃止して消した。表は ops/.out/logins-all.tsv（git に入らない）。

## 確かめる

- ブラウザで入口の URL を開く → ユーザー名・パスワードを聞かれる → 入れる。違うパスワード・別チームの組み合わせでは入れない（401）。
- 管理画面（`/admin`）でログインして、予約一覧などが出る（Bearer の例外が効いている）。
- 運営の PC から ALB の URL（http://tp-<環境>-….elb.amazonaws.com）を開ける。運営の IP 以外から ALB を直接開くと 403（または届かない）。
- 負荷配信・採点・`ops/partner-check.mjs` は ALB 直のまま動く。

## 外す

- `ops/teams.sh plan <環境>` を `TF_VAR_edge_auth` なしで作ると CloudFront・KVS を消す計画になり NG で止まる（付け忘れの事故を止めるため）。本当に外すときは、手順書（docs/master-runbook.md の手元の terraform）で計画を見せて OK をもらってから。外すと入口の URL は使えなくなる（作り直すと別の URL）。

## 費用（見込み・推測）

- CloudFront：要求 100万件あたり約 0.0120 USD（日本・HTTPS）、外向きの転送 1GB あたり約 0.114 USD（日本）。参加者が画面を触るだけなら1チーム1日 数十〜数百円。
- CloudFront Functions：100万回あたり 0.10 USD。KVS：読み出し 100万回あたり 0.03 USD・保存 1KB 未満。
- **負荷配信・採点は ALB 直なので含まない**。参加者が自分で大きな負荷を CloudFront 経由でかけると、転送と要求の分だけ増える。
- 6環境で大会の期間（数日）なら、合わせて数百円〜数千円（推測）。

## 弱点（台帳）

- L-52：チーム共通のパスワード。漏れたら `ops/edge-pass.sh set` で変えて配り直す。
- L-55：team1〜5 のログインは番号から推測できる形（藤原さん承知）。L-56：管理画面のパスワード規則を 10文字・記号なしに緩めた（大会後に戻す）。
- L-53：Bearer＋/api/admin の例外は API 側の検証に頼る（参加者が auth.ts を緩めると入口を素通りできる）。
- L-54：CloudFront 経由では API の見る送信元が CloudFront の IP（回数制限の枠を分け合う）。秘密のヘッダは Terraform の state にある。
- 参加者→CloudFront は HTTPS になるが、CloudFront→ALB は HTTP のまま（秘密のヘッダ・管理画面のトークンもこの区間は暗号化されない。L-01 は edge_auth の環境でも ALB の区間に残る）。
