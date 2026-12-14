# 画面の点検（撮影＋自動検査）

手元の Docker で動かした画面を Edge で開き、写真を撮りながら崩れと動きを自動で点検する。
UI を変えたら PR の前に両方回し、最後の行が「問題なし」になることを確かめる。

| ファイル | 点検するもの |
|---|---|
| `customer.cjs` | お客様向け（トップ→検索→詳細→写真拡大→予約→予約確認・タイムセール・スマホ・ダーク）。**実際に1件予約する** |
| `admin.cjs` | 管理画面（ダッシュボード・予約一覧・在庫カレンダー・スマホ・ダーク）。**在庫の料金を1日だけ変えて元に戻す** |
| `survey.cjs` | **棚卸し**：全26画面×（PC・スマホ）×（明るい・ダーク）を撮り、横はみ出し・文字のコントラスト（WCAG AA）・押せる大きさ（スマホ 24px）・12px 未満の文字・ダークで白く光る箱・一覧を押して詳細が見えるか を数えて `report.md` に出す。**データは変えない**。第3引数で画面名を絞れる（例 `inbox`）。customer/admin の後に流す（問い合わせ等のデータを使う） |
| `errors.cjs` | **空・エラー時の表示**：ブラウザの中で通信をわざと失敗させる（回線切れ／API が 503 を HTML で返す／壊れたデータ／写真が読めない）。お客様9画面・管理5画面で、真っ白にならない・英語の「Failed to fetch」を出さない・日本語の案内（読み上げ対象 role="alert"）が出る・壊れたデータで受け皿「表示できませんでした」が出て別ページで戻る・写真は代わりの絵になる、を見る。**データは変えない** |
| `photos.cjs` | **写真の重さと粗さ**：スマホ（2倍・3倍密度・横持ち667）・タブレット（幅744・820）・PC（等倍・2倍）×9画面（予約確認は API の応答をブラウザの中で差し替え）で、読んだ写真が必要な画素に足りているか（粗くないか）・大きすぎないか、ページごとの写真の通信量（`report.md`）。始めに `make-small.cjs --check` も流す。**データは変えない** |
| `aws.cjs` | **AWS に載せたアプリ**（イメージを置き換えたら流す）：お客様11画面×（スマホ3倍・PC）・予約→予約確認を画面で通す・管理画面に Cognito でログインして5画面。エラー・読めない写真・横はみ出し・エラー画面・警告表示を数える。**予約が1件増える**。手順は下の「AWS」 |

## 使い方
```bash
# 依存には入れていない（点検の時だけ使う）。作業用フォルダに入れて NODE_PATH で渡す
npm install --prefix /tmp/screen-check playwright-core
cd app && docker compose up -d --build --wait && cd web
NODE_PATH=/tmp/screen-check/node_modules node --env-file=../.env scripts/screen-check/admin.cjs /tmp/shots-admin
NODE_PATH=/tmp/screen-check/node_modules node --env-file=../.env scripts/screen-check/customer.cjs /tmp/shots-customer
cd .. && docker compose down
```
- 管理画面のトークンは `app/.env` から読むだけで、画面にもログにも出さない
- 宛先は手元の Docker に固定（AWS などに向けない。予約や料金の変更が本物のデータに入るため）。`customer.cjs` は 127.0.0.1 を `tp.test` という名前で開く（127.0.0.1・localhost だとブラウザが HTTPS 扱いにし、AWS の HTTP の画面では使えない機能が動いてしまう。11/30 に予約画面の不具合を見逃した）
- ブラウザはインストール済みの Edge を使う（`channel: 'msedge'`）

## AWS（aws.cjs）
`infra/master`（チームは `infra/teams/teamN`）で apply してアプリが動いてから。`$TF` は terraform の場所（docs/master-runbook.md の冒頭 `TF=`）。管理ユーザーは使い捨てで作って消す（パスワードは乱数を環境変数に入れるだけ・表示しない）。
```bash
export BASE=$($TF output -raw url); POOL=$($TF output -raw user_pool_id)   # infra/master（または infra/teams/teamN）の中で
export ADMIN_USER=smoke-$(date +%s); export ADMIN_PASS="Sm-$(node -e "process.stdout.write(require('crypto').randomBytes(18).toString('base64url'))")-9a"
aws cognito-idp admin-create-user --user-pool-id $POOL --username $ADMIN_USER --message-action SUPPRESS >/dev/null
aws cognito-idp admin-set-user-password --user-pool-id $POOL --username $ADMIN_USER --password "$ADMIN_PASS" --permanent
aws cognito-idp admin-add-user-to-group --user-pool-id $POOL --username $ADMIN_USER --group-name staff
cd "$(git rev-parse --show-toplevel)/app/web" && NODE_PATH=/tmp/screen-check/node_modules node scripts/screen-check/aws.cjs /tmp/shots-aws
aws cognito-idp admin-delete-user --user-pool-id $POOL --username $ADMIN_USER; unset ADMIN_PASS
```

## 自動で見ていること（見つけた不具合ごとに足していく）
- HTTPS でしか使えない機能（crypto.randomUUID・クリップボード等）を画面のコードに入れていないか：`scripts/secure-context-check.cjs` が `npm run build` で止める。AWS は HTTP（要決定 C4）。11/30 に予約画面が AWS でだけ失敗した（手元は HTTPS 扱いで気づけなかった）。`customer.cjs` は HTTP の画面で予約まで通し、HTTPS 扱いで開いていたら問題として出す
- 横のはみ出し・画面のエラー・HTTP エラー・表示されない画像
- 電話番号チェック（文字は弾く・正しい番号は通す）— v フラグで無効な書き方のため効いていなかった（11/27）
- 予約一覧：25件ずつ・ページ送り・金額の並べ替え・Esc で確認ダイアログだけが閉じる（11/27 に閉じない不具合）
- 予約一覧：Enter で詳細が開く・Tab がダイアログの外へ出ない・検索欄の Esc で詳細が閉じない・宿泊日前の予約にチェックインのボタンが出ない・ホテルを替えたら詳細が閉じる（11/27 敵対的レビュー）
- 在庫：料金の変更がカレンダーに出る・不正な室数／空欄／0円は保存前に止まる・9,980円（1円単位）は保存できる（11/27 敵対的レビュー）
- 在庫：部屋タイプを素早く切り替えても前の部屋タイプの数字が出ない（通信をわざと1.5秒遅らせて再現）
- スマホ：指標の数字がカードからはみ出さない
- 段階1（11/28）：エリアの地図→地方ページ、パンくずに階層、エリアで検索するとそのエリアだけ、以前の URL（area=東京）の読み替え、
  種類（旅館）での絞り込み、口コミの件数と旅行の種類での絞り込み、ヘルプの検索（該当なしの案内）、規約・運営会社のページ、
  **全ホテルのページで掲載情報があり写真が全部表示される**（写真の付け忘れ・名前の打ち間違い）、スマホの絞り込みパネルの開閉
- 見た目：ロゴが1行・指標カードの段が欠けない・同じ段で数字の高さがそろう・スマホでグラフの文字が10px以上（11/27）
- 段階2（11/28）：チェックイン済みの予約から口コミを投稿（予約確認からの導線・予約番号の引き継ぎ）、ホテルのページに「投稿」の印で先頭に出る、
  **口コミの HTML は文字のまま表示され実行されない（XSS）**、2件目は断られる、お問い合わせで受付番号、お気に入り（ヘッダーの件数・一覧・外す）、
  管理画面：口コミの返信がお客様側に出る、非表示でお客様側から消える・再表示、受信箱の件数と対応済み、
  まとめて変更で金・土だけ変わる・元に戻せる、予約済みを下回る一括変更は何も変えずに止まる、Esc で閉じる
- 管理画面の点検はお客様の API も使う（口コミ・お問い合わせを自分で用意する）。どちらの点検も、単独で何回流してもよい
- ホバー（11/28）：マウスを乗せた状態で文字と背景のコントラスト比を測る（`hover.cjs`、文字4.5・アイコン3）。
  受信箱で選んだ行・お気に入りのハート・枠なしボタン（「金・土だけ」）が読めること、主ボタンはホバーで色が変わること、
  成功の通知が3件以上重ならないこと（共通ボタンのホバーが部品を濃紺に塗りつぶしていた不具合を受けて追加）
- 保存の完了は「通知が出た」ではなく保存の応答で待つ（前の操作の通知が残っていると、保存前に次へ進んで誤検出する）
- 空・エラー（11/29 ④）：`errors.cjs`。直す前の画面にかけて36件（英語の Failed to fetch・予約画面で案内なし・壊れたデータで真っ白・写真の壊れた印）を検出できることを確かめてから直した
- 管理画面の点検の口コミ用の予約は、選択中のホテルが今日満室なら空いているホテルで作り、表示ホテルを切り替える（手元に負荷試験の予約が残って東京ベイが満室になり、点検が30秒待って落ちた。11/29）
- 写真（11/29 ⑤）：軽い版（sm＝幅800px・md＝幅1200px、元が1200pxより大きい写真だけ）と `manifest.json`（変換の設定・元の幅・指紋）・`widths.json`（画面が読む幅だけ）は `scripts/photos/make-small.cjs` で作る（sharp は依存に入れず `npm install --prefix <作業用> sharp` → `NODE_PATH=<作業用>/node_modules node scripts/photos/make-small.cjs`）。写真を足したら作り直す。`--check`（sharp 不要）は中身の指紋で照合する（ファイルの日時は git の取り出し順で変わるので使わない）。軽い版が無い写真は元のまま出る（黙って重くなる）ので、`--check` は **`npm run build` の最初**（Docker のビルドも）と photos.cjs の冒頭で流れ、揃っていなければビルドが止まる。画質・幅の設定を変えたら作り直す（`--check` が検出する）
