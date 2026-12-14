# 判定（運営専用・配らない）

設計は docs/contest-catalog.md の C.（各問題の「判定」）と E.（判定の道具）。共通の部品は `lib.ts`（組2）、画面の判定の部品は `ui.ts`（組3）。
`judge.ts prepare/run/table`（判定の土台）は組4が作り、`checks/*.ts` を同じ形（`export const check`）で読む。

| ファイル | 中身 |
|---|---|
| `lib.ts` | 共通：ログイン（`ops/.out/judge/<チーム>/login.json`）・API（ALB 直）・判定の予約と取り消し・合否（Judge）・後片付け（Cleanup）。形は頭の説明。**戻す記録（X9・12/10）**：在庫は変える直前にその回が変える値だけを `snapshotInventory` で `ops/.out/judge/<チーム>/restore-pending.json` に書き、その値へ戻す（戻せたら消す）。判定の予約も同じ記録に載る。`prepared.json` は最初に見た値の記録（戻す先ではない）。記録が残っている間は、同じものを触る判定（`Check.touches`）だけを判定不能にする。**お問い合わせ（biz-03・p2-dup・p2-mix）**：判定の行はメール `example.org`＋本文の「参考番号」で見分け、送る前に戻す記録へ載せて後片付けで本部のログインで対応済みにする。回数制限（1分5件・IP ごと）は `inquirySlots` で同じプロセスの判定の間で分け合い、429 は判定不能 |
| `ui.ts` | 画面の判定（管理画面 biz-06・07・09・12・14／お客様の画面 biz-01・02・03。お客様の画面はログインなし＝`customerPage`・画面の中の移動＝`spaNavigate`）：ブラウザで Cognito にログインしたページ・施設の切り替え・月送り。`ctx.ui`（`uiAccess(<チーム>)`）。画面の保存・送信の確かめ（`uiWrite`：応答なし・通信の失敗・5xx は判定不能、送られなければ null）・alert の文（`dialogs`）。在庫の読み書き（`inventoryDay`・`putInventory`）は lib.ts へ移した |
| `checks/<ID>.ts` | 問題ごとの判定（`run(ctx)` と、運営の試験が当てる `variants`＝正解・隠すだけの置き換え） |
| `run-checks.ts` | 仮の入口：`node ops/judge/run-checks.ts <チーム> [--only biz-06,biz-07] [--out <結果の JSON>]`。`--restore`＝残った戻す記録を戻す（失敗なら終了コード 4）。`--wait-stable <秒> <最大の分>`＝集計の未処理の数が落ち着くまで待つだけ（まとめての採点 `ops/score-all.sh` が判定の前に使う。0 なら終了コード 0・0 でないまま変わらないなら 5＝呼んだ側が処理のキューの数で「DLQ などの残り」か「集計が止まっている」かを決める・時間切れは 3） |
| `proof/run.mjs`・`proof/mock-team.mjs` | 画面の判定の手元の証明（下） |

## 画面の判定を流す（チーム環境）
```bash
npm install --prefix /tmp/judge playwright-core        # 依存に入れない（screen-check と同じ）
NODE_PATH=/tmp/judge/node_modules node ops/judge/run-checks.ts team1 --only biz-01,biz-02,biz-03,biz-06,biz-07,biz-09,biz-12,biz-14
node ops/judge/run-checks.ts team1 --only p2-dup,p2-mix     # API だけ（ブラウザ不要・約4分。1分5件の枠で待つ）
```
- ブラウザは既定で Edge（`JUDGE_BROWSER=chromium` で Playwright の Chromium）。画面は既定で login.json の `base`（ALB 直・運営の IP から）を開く。
  入口のパスワード（CloudFront）を通すときは login.json に `"edge": { "base": "https://xxxx.cloudfront.net", "user": "…", "password": "…" }` を足す（API は ALB 直のまま）。
- ログインは審査用ユーザー（`judge-hq`・`judge-veltoria`・`judge-miora`・`judge-pockestay`。参加者のログインは締め切りに止まるので別にした＝docs/watch.md 13.）。`bash ops/judge-logins.sh <チーム>` が作り、login.json に `users`・`passwords`・運営用のクライアント（`clientId`・`clientSecret`。秘密つき・トークン60分。切れる2分前にログインし直す）を書く。判定の事業者は POCKESTAY。事業者別の画面（partner_portal）が on の環境が前提（決定 F9：team1〜5 は on）。
- 判定の予約・在庫の変更は判定の宿泊日（2027-03-22〜31）だけ。最後に元に戻す・取り消す。biz-14 の連絡・biz-03／P2 のお問い合わせは本部のログインで対応済みにする。P2 とお問い合わせの判定は、見張りの送り手が送る夜の窓（0:00〜2:30）の外で流す（同じ IP だと回数制限を取り合う）。

## 画面が変わって判定不能のとき（12/11 決定）
参加者は画面（app/web）を自由に作り直してよい（ボタンの名前を残せ等の制約は課さない。藤原さん 12/11）。画面の判定（biz-01・02・03・06・07・09・12・14）は、
目印（クラス名・ボタンの文字・欄）が見つからなければ**不合格にせず判定不能**にし、理由の種類 `skipKind: "ui_changed"`（画面が変わった）を付ける。ほかの判定不能は `env`（環境の不調・前提。流し直す）。
- **見分け方**（`ui.ts` の `uiStopped`）：`UiChanged`（判定が「目印が無い」と決めたもの）と、Playwright の要素の待ちの時間切れ（`waiting for locator(…)`）＝画面が変わった。ページの読み込み（goto）の時間切れ・保存の 5xx（`uiWrite`）・API の失敗＝環境（env）。
- **残すもの**：開いていたページごとに `ops/.out/judge/<チーム>/<判定>/<時刻>/screen*.png`（全体の写真）と `page*.json`（URL・見出し・押せるもの〔ボタン・リンクの文字と行き先〕・入力欄の名前・見えている文字 4,000 字・HTML 20,000 字。script・style は除く）。git に入らない。
  ログインの欄（ユーザー名・パスワード）は写真で塗り、パスワードの欄が出ている画面は入力欄を全部塗る。記録からは審査用・入口のパスワード、JWT・Bearer・`token=` 等の値、入力欄の値、40字以上の英数字を伏せる（`redact`）。
- **結果**：`result-*.json` の各判定に `skipKind`・`evidence`（写真と記録の置き場）。`run-checks.ts` の画面に「SKIP biz-01（画面が変わった（写真を見て人が決める））」。まとめての採点の表（`table.md`）は「判定不能（画面が変わった・写真）」と、表の下に写真の場所を出し、**流し直さない**（同じ画面なら同じ結果）。
- **人が決める手順（1問 3〜5分）**：docs/scoring-runbook.md「画面が変わって判定不能のとき」。
- **目印**（変わりにくいものへ寄せた。合否の基準は変えていない）：管理画面のログイン（autocomplete・type）・施設の選択欄（`TP-` の選択肢を持つ select）・月送り（aria-label「次の月」）・在庫（カレンダーの aria-label「〈部屋〉の在庫」・その日の aria-label・label「販売室数」「料金」・タブの aria-label「部屋タイプ」）・
  ダッシュボードの数字（見出しの文字「純売上」などのすぐ次）・表（table）・「表示方法」（aria-label。文字「表」が無ければ押されていない方）・お知らせ（`role=status`・`role=alert`）・
  問い合わせのリンク（行き先 `/contact?hotel=`）・受付番号と予約番号（API の応答の番号が画面に出るか）・確認の画面の「予約を確定する」（同意を入れると押せるようになるボタン）・本部への連絡の欄（aria-label か label「件名」）。
  残るクラス名・文字（作り直すと判定不能になるもの）：biz-01 の検索結果・お部屋のカード（`article.hotel-card`・`#rooms article.room-card`）と見出し、biz-02 のお部屋のカードの「この部屋を予約」と「ほかのお部屋を選ぶ」（文字が無くても満室の後に新しいボタンが出ていれば判定不能・何も出なければ不合格のまま）。課題台帳 L-124。
- **「画面はあるのにその機能が無い」（隠すだけの直し）は不合格のまま**：例 biz-03 のホテルの画面に施設の名前は出ているのに `/contact?hotel=` へのリンクが無い・biz-02 の満室の後に押せるものが何も増えない・biz-14 の送る欄が無い（一覧に届かない）・biz-01 のカードに ¥ が無い。
  逆に「目印は無いが中身は出ている」（カードに ¥ はあるのに料金の目印が無い）は判定不能。
- **試験**：下の手元の証明の `redesign`（正解を全部重ねた版のクラス名を全部 `rd-` 付きにし、主なボタン・リンクの文字を変えた）→ PASS か判定不能（画面が変わった＋写真が実際に残る）、
  `redesign-shipped`（配るコードを同じく作り直した）→ FAIL か判定不能（画面）。`fault`（保存の 503）は判定不能の種類が `env` であることも見る。12/11 の結果は全 57 組が期待どおり（redesign で PASS：biz-03・06・07・09・12・14、判定不能：biz-01・02）。
- タイムセールの判定（見張り）も同じ考え方：入れ物・帯の目印が無い回は「測れていない」（0点の証拠にしない）で、理由に「画面が変わって目印が見つからない：…」と写しの置き場を残し、
  判定できないで決まったら `undeterminedKind: "ui_changed"`（docs/watch.md）。

## 手元の証明（AWS・Docker なし）
```bash
npm ci --prefix app/web && npm ci --prefix app/api
NODE_PATH=/tmp/judge/node_modules node ops/judge/proof/run.mjs            # 8問 × 版（配るコード・正解・隠すだけ・全部の正解・画面を作り直した版2つ）＋画面の保存・送信が 503（biz-02・03・07・09・14 → 判定不能 env）
NODE_PATH=/tmp/judge/node_modules node ops/judge/proof/run.mjs --variants redesign,redesign-shipped   # 画面を作り直した版だけ（写真は OS の一時フォルダ tp-judge-proof/evidence/）
NODE_PATH=/tmp/judge/node_modules node ops/judge/proof/run.mjs biz-07 --variants shipped,answer
```
画面は本物（各判定の `variants` を app/web/src に当てて版ごとに vite build）、API・入口・Cognito はまね（`proof/mock-team.mjs`：ALB 直と入口〔Basic〕の2つの口・worker の遅れ・負荷配信のまね）。
判定は本番と同じ `check.run(ctx)`。まねの API は本物（app/api/src）の形に合わせたが、**本物の API・DB・worker では流していない**（12/13 team6 の通し。設計 G.）。
仕込みのコードを変えて置き換え元が見つからなくなると、証明が止まる（場所のずれに気づける）。
**この証明は CI に入っていない**（ブラウザと playwright-core が要る。課題台帳 L-81）。P2（p2-dup・p2-mix）は API の判定なので、本物の Postgres の CI（`ops/test/judge-g2.test.ts`）で見る。まねに無いもの：予約・お問い合わせの回数制限（IP ごと。判定の予約は負荷配信と同じ IP から出すと 429 で判定不能になりうる）。
