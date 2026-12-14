# 開始・終了の合図（Teams の一般チャネル。運営専用・参加者に見せない）

決めた人：藤原さん（12/11 夜）。「大会の開始・終了の合図を、Teams の一般チャネル（参加者全員）へ、**実際に解禁・ロックできているかを確かめてから**自動で出す。NG なら一般には出さず、運営の部屋へ理由を知らせる（間違った合図を出さないことが最優先）。Teams 担当の別の AI の予約投稿は予備として別に残す」。
作り：feat/contest-signals（`infra/shared/contest-signals.tf`・`infra/shared/files/contest-signals.mjs`・`ops/contest-signals.sh`）。見張りの通知の中継（#116・`infra/shared/watch-teams.tf`）の上に積んでいる。
12/11 夜：外部レビュー（GPT ⑮）の指摘で直した（fix/signals-gpt15）：開始は名簿どおりの全員・本番の手の送信は 9:00 より前に出さない・開始も数回確かめ直す・送信印の見張り・終了は全員の停止とトークンの持ち時間・届いたか分からないときは印を消さない・手の予備の手順。
12/12：2回目の外部レビュー（GPT ⑯）で直した（fix/signals-gpt16）：許可セットの開始前の止め具（`DenyAllBeforeContestStart`）も確かめる・終了は凍結の人ごとの記録（`users`。サインアウトの済んだ時刻）を読む・名簿の食い違いでユーザー名をログ・運営の部屋に出さない・名簿をコマンドの引数に置かない。

## 1. 仕組み

以下は本番設定の仕様。運営は承認済みの Plan・反映状況と通知経路を確認してから本番で使う。採点の確定は固定証跡を使う別手順で行う。[採点手順](scoring-runbook.md)

```
EventBridge Scheduler（一度きりの予定 13件。運営アカウント）
  ├ 12/14 09:00・09:02・09:05・09:10・09:15 JST  開始 ─┐ 最初（9:00）は first、最後（9:15）は final
  ├ 12/18 03:12・15・20・25・30・35 JST           終了 ─┤ 最後（03:35）だけ final
  └ 12/14 09:20・12/18 03:40 JST                  送信印の見張り（watchdog）
                                                        ▼
          Lambda tp-contest-signals（外部の依存なし）
            1. 印（SSM /travel-pulse/ops/contest-signals/prod/<start|end>）があれば何もしない
            2. 確かめる（下の 2.）
            3. NG → 一般には出さない。次の回にもう一度。運営の部屋へ理由を出すのは final の回（と開始の first の回）だけ
            4. OK → 印を「上書きしない」で作る → 一般へ合図 → 印を sent（一般の応答つき）に → 運営の部屋へ「出した」1行 → 印に報告の結果（opsReport）
          見張りの回：印が sent でなければ、運営の部屋へ【要確認】＋見張りの SNS（tp-ops-watch。メール・中継）へ警報
```

- **一般の webhook**：SSM `/travel-pulse/ops/teams-webhook-general`（SecureString。人が置いた。Terraform は値を読まない＝state に入らない）。**運営の部屋**：`/travel-pulse/ops/teams-webhook`（見張りの中継と同じ）。URL はログ・エラー・戻り値に出さない。
- **カードの形**：見張りの中継の部品 `toCard`（`infra/shared/files/teams-relay.mjs`。Adaptive Card 1.2・`$schema`・`contentUrl: null`・UTF-8。12/11 本物で 202）を同じ zip に入れて使う（書き写さない）。一般への合図は題を付けず、本文は決めた文面だけ（運営の名前を参加者に見せない）。
- **二重に出さない**：印は SSM の「上書きしない」作成（`PutParameter Overwrite=false`）。予定と手の呼び出しが同時に来ても、作れた方だけが出す。2回目以降は何も送らない（運営の部屋にも出さない）。
- **時刻**：12/14 09:00 JST の開始から 12/18 00:00 JST の参加者締め切りまで開始通知の条件を評価する。本番の手動終了送信は 12/18 03:00 JST の競技終了以後に受け付ける。終了通知には最後のサインアウトからトークンの有効期間10分と予備2分の経過も必要。自動通知は 03:12 JST から試行する。日程の正本は `ops/contest/schedule.json`。`check` は時刻より前も結果を返す。
- **なぜ開始も数回か**：9:00 の1回だけだと、一時的な読み取りの失敗（Identity Center の混み合い等）で NG になったとき自動で戻らない。9:02・9:05・9:10・9:15 にも確かめ、OK の最初の回だけ出す。運営の部屋へは 9:00 の NG（「まだ出していない・自動で確かめ直す」）と 9:15 の NG（「止めた」）だけ（途中の回は黙る）。
- **終了通知の再確認**：12/18 03:12・03:15・03:20・03:25・03:30・03:35 JST に、アプリの凍結の記録と最後のサインアウト後の経過を確認する。最初に条件がそろった回だけ送信する。
- **送信印の見張り**：09:20 と 03:40 に、送信印が「出した（sent）」でなければ（無い・送っている途中・届いたか分からない）運営の部屋へ【要確認】と、見張りの SNS（`tp-ops-watch`）へ警報。Lambda が動かなかった・全部 NG のまま、を人が気づける。
- **名簿**：開始で「グループに名簿どおりの全員がいる」を見るための「ユーザー名 teamN」の一覧。**リポジトリに置かない**（ユーザー名は会社のメールの @ より前）。運営の PC のファイル（`ops/audit-cross-access.sh --members` と同じ形）から `bash ops/contest-signals.sh roster set <ファイル> --yes` で SSM `/travel-pulse/ops/contest-roster`（SecureString）に置く。team1〜5 は各2人（`cs_team_size`）でなければ置かない・合図も NG。中身は本人だけが読める一時ファイルから `--value file://…` で渡す（コマンドの引数に置かない＝プロセスの一覧に名前が見えない。終わったら消す）。
- **ユーザー名を出す場所**：名簿と違う人・無効のユーザーは、Lambda のログ・運営の部屋・送る呼び出しの戻り値には**チームと人数だけ**（例「team2 のグループ tp-team2 に名簿の人がいない 1人」）。名前は運営が手で流す `bash ops/contest-signals.sh check start` の出力（戻り値の `detail`）と `roster show` だけに出る（12/12 GPT ⑯）。凍結の対象（`team0NID`・掲載施設10社）は個人の名前ではない固定の一覧なので、終了の NG には名前を出す。
- 合図の文面（決定）：
  - 開始「【開始】TechCONTEST2026 を開始します。AWS アクセスポータルからチームのアカウントに入ってください。アプリの管理画面の入口は各チームのチャネルでお知らせします」
  - 終了「【終了】TechCONTEST2026 は終了しました。お疲れさまでした。これ以降、環境の操作はできません。結果の発表は後日お知らせします」

## 2. 確かめる中身

日程正本の `teamRoster` を各 Lambda に同梱する。参加者の権限・名簿は正式順位の対象5組に限る。名簿に参考組の行があれば登録と開始判定を止める。運営が観測するアプリと終了時の凍結記録は全6組が対象。参考組の有無や審査用の詳細は一般チャネルへ出さない。

| | 開始 | 終了 |
|---|---|---|
| 許可セット `tp-participant` | ある。インラインの `DenyAllBeforeContestStart`、`DenyAllDuringNight1`〜`DenyAllDuringNight3`、`DenyAllAfterContestEnd` が正本の日付・条件と一致する。権限の確認は `infra/shared/files/permset-times.cjs` を共用する。予行用は開始前・夜間の拒否を外し、予行時刻の最終拒否を確認する | 同じ |
| チームのアカウントへの反映 | 参加5組の許可セットが入っていて最新（`LATEST_PERMISSION_SET_NOT_PROVISIONED` でない） | 同じ |
| 割り当て | グループ `tp-team<N>` がある・そのグループが許可セットでチームのアカウントに割り当て済み（`ListAccountAssignments`） | 見ない |
| 人（名簿） | 名簿（SSM `/travel-pulse/ops/contest-roster`）がある・各チーム2人・グループの人が名簿と**ちょうど同じ**（足りない人・名簿に無い人がいれば NG。ユーザー名の大文字小文字は区別しない）・無効のユーザーがいない | 見ない |
| アプリのログインの凍結 | 見ない | 運営の S3 `<環境>/freeze-logins/2026-12-17T150000Z.json`（見張りの `stateKey` と同じ場所。CI が突き合わせる）があり、人ごとの記録 `users` の**止める対象の全員**（全6組の掲載施設10社と参加5組の本部 `team0NID`。参考組に架空の本部IDを追加しない。見張りの `participantUsers` と同じ一覧。CI が突き合わせる）に、締め切りの後の `disabledAt`（止まった）と `signedOutAt`（サインアウトが済んだ。`disabledAt` 以後）があり、`lastError` が無く、**最後のサインアウト（`signedOutAt` の最大）＋10分＋2分**を過ぎている（12/12 GPT ⑯。前は `actions`〔見張りが止めた人だけ〕を読んでいた） |
| アプリの様子（**参考。合図は止めない**） | 全6組の見張りの最新の記録（S3 `<環境>/runs/<日付>/`）の時刻と症状を運営の部屋に添える | 見ない |

- **アプリの様子を合図の条件にしない理由**：ALB は IP の制限で Lambda から届かない（運営アカウントの Lambda に固定の出口を足すと NAT の費用と、チームの ALB の許可の変更が要る）。見張りの記録は読めるが、見張りは 12/14 9:00 に始まるので 9:00 ちょうどは「記録が無い」になりうる。開始の合図は「AWS に入れる」の合図なので、アプリの不調で止めない（不調は運営の部屋で見て、各チームのチャネルで扱う）。
- Identity Center は**読むだけ**（作る・変える・反映する・消すの権限は無い。tftest が確かめる）。運営アカウントは Identity Center の委任管理者なので、運営アカウントの Lambda から読める。
- 読めなかった（権限・一時の失敗）も NG として扱う（「読めないので OK」にはしない）。一時の失敗は次の回で戻る。
- **サインアウトの時刻を読む**：見張り（`ops/watch/src/freeze.ts`）は人ごとに `disabledAt`・`signedOutAt` を、Cognito の呼び出しが**済んだ直後の時刻**で残す（12/12 GPT ⑯ まで回の始まりの時刻だった＝呼び出しが遅いと本当より早い時刻が残り、トークンが切れる前に終了を出しえた）。サインアウトの前に出たトークンはその後も持ち時間まで使えうるので、最後のサインアウトから 10分＋2分を待つ。**見張りの像を作り直して配る**まで、本物の記録の時刻は回の始まりのまま（数秒〜数十秒早い。ゆとり2分の内）。
- **人が先に止めていた人**：見張りは「もともと止まっている」のを確かめた時刻を `disabledAt` に（`foundDisabled: true`）、続けてサインアウトして `signedOutAt` を残す＝終了の合図は通る（前は「止めた記録が無い」の NG で自動では出なかった）。
- **「止まった記録が無い」になる場合**：プールにそのユーザーが無い（記録に載らない）・見張りが古い（`users` が無い）。自動では出ない＝下の 3. の手順で人が判断。

## 3. NG のときの運営の動き

運営の部屋に「開始の合図を止めた（一般には出していない）：・team3 の割り当てが無い（tp-team3 → team3 のアカウント）…」と届く（9:00 の NG は「まだ出していない・自動で確かめ直す」。9:02〜9:10 は黙って確かめ直し、9:15 も NG なら「止めた」）。

1. 理由を直す（例：`bash ops/sso.sh assign team3 --yes`・`bash ops/sso.sh members tp-team3 <ユーザー名> --yes`・`bash ops/sso.sh status`。docs/sso-runbook.md。名簿の誤りなら `bash ops/contest-signals.sh roster set <名簿> --yes`）。
2. `bash ops/contest-signals.sh check start` で OK を見る（どこにも送らない。名簿と違う人の名前は、ここの出力の `detail` にだけ出る）。
3. `bash ops/contest-signals.sh send start --yes` で出す（同じ確かめと送信印を通る。OK なら一般へ）。
- 終了の最終 NG（03:35 JST）は、凍結の記録・人ごとの停止とサインアウト・許可セットを確認する。凍結状態は `bash ops/app-logins.sh status <環境>`、SSO の時刻は `bash ops/sso.sh status` で読む。修正は運営が承認して行い、凍結の証跡が確認できたら `bash ops/contest-signals.sh check end` を再実行する。手動送信は同じ検査を通る。
- **「出せなかった（status 4xx）」**：一般に断られた＝届いていない。印は消してあるので、`send … --yes` をもう一度。
- **「届いたか分からない」**（5xx・通信の失敗・時間切れ・想定外の応答）：送りかけた後なので印を消さない（自動でも手の `send` でも出し直さない＝二重の合図より人の確認）。一般チャネルを見て、出ていなければ `bash ops/contest-signals.sh reset start --yes` → `send start --yes`。出ていれば何もしない。
- 印を見る：`bash ops/contest-signals.sh status`（「一般へ出した（時刻・一般の応答）・運営の部屋への報告 ok／failed」「届いたか分からない」「まだ出していない」）。運営の部屋への「出した」が届かなくても、印が sent なら一般には出ている。

### 手の予備（09:20・03:40 に【要確認】が来た、または運営の部屋に「出した」が無いとき）

一般チャネルに**人が手で書かない**（確かめを通らない合図・二重の合図になる）。次の順で：

1. `bash ops/contest-signals.sh status` で送信印を見る。sent なら一般には出ている（何もしない）。届いたか分からないなら上の「届いたか分からない」。
2. 印が無ければ `bash ops/contest-signals.sh send start --yes`（終了は `send end --yes`。予定と同じ確かめと送信印を通る）。
3. それでも NG なら、一般へ手で書かずに**藤原さんが判断**する（理由は NG の一覧に出る）。
- 合図の道具そのものが失敗したとき：運営の部屋に「合図の道具が失敗した」＋監視 `tp-contest-signals-errors`（SNS tp-ops-watch）。
- **予備の予約投稿**（Teams 担当の別の AI）とは連動しない（下の「人が決めること」）。

## 4. 予行（team6。一般へは決して送らない）

予行は `mode=rehearsal`：対象（既定 team6）・許可セット（`tp-participant-rehearsal`＝`ops/sso.sh` の予行の許可セット）・止まる時刻を差し替え、合図は頭に「【予行・一般には出していない】」を付けて**運営の部屋へ**送る。Lambda は予行のときに一般の webhook を**読みもしない**（送り先は mode だけから決める。試験が確かめる）。印は予行の名前（tag）ごとに別（`…/rehearsal/<tag>/<start|end>`）＝本番の印に触らない。

手で（すぐ）：
```bash
# 前提：team6 で SSO の凍結の予行（TP_FREEZE_REHEARSAL_AT=<時刻> ops/sso.sh prepare/assign team6 --yes）と、見張りの凍結の予行（docs/watch.md 13. の freeze_from を同じ時刻に）
bash ops/contest-signals.sh rehearsal start --tag r1212 --freeze-at 2026-12-12T05:30:00Z --yes
# 予行の止まる時刻を過ぎて、見張りが止めた後（最後に止めた時刻＋12分より後。早いと「トークンの持ち時間がまだ切れていない」の NG）
bash ops/contest-signals.sh rehearsal end --tag r1212 --freeze-at 2026-12-12T05:30:00Z --yes
```
予定（Scheduler）ごと試すなら、`TF_VAR_contest_signals='{"on":true,"rehearsal":{"tag":"r1212","start_at":"2026-12-12T03:00:00Z","freeze_at":"2026-12-12T05:30:00Z"}}'` で計画 → OK → 反映（予定の時刻・対象・mode が予行に差し替わる。予行の freeze_at が本番の締め切りと同じなら計画で止まる）。終わったら本番の形（`{"on":true}`）で計画 → OK → 反映して戻す。

## 5. 反映の手順（運営アカウント・infra/shared）

1. 前提：#116（見張りの中継）がマージ済み。SSM `/travel-pulse/ops/teams-webhook-general`・`/travel-pulse/ops/teams-webhook` を人が置いた（置いてある）。名簿を `bash ops/contest-signals.sh roster set <運営の PC の名簿> --yes` で置く（無いと開始は NG）。
2. `cd infra/shared && TF_VAR_contest_signals='{"on":true}' terraform plan`（中継の `TF_VAR_watch_teams_relay` は既定 on）。12/11 19:16 に反映済みの版からの差分（GPT ⑮ の直し）は：Lambda の中身・設定と役割の権限が変わる、予定は `start`〜`end-35`・`watch-*` の13件のうち `end-05`・`end-10` を消し、`start-02/05/10/15`・`end-12`・`end-35`・`watch-start`・`watch-end` を作り、`start`・`end-15〜30` の中身が変わる。ほかに消す・置き換えるものが無いことを見る。
3. 人（藤原さん・小鷹さん）に計画を見せて OK → 反映（AGENTS.md 4.）。
4. 反映の後：`bash ops/contest-signals.sh check start`（時刻の前は参考に出るだけ。12/13 夜の割り当ての後なら OK、前なら「割り当てが無い」の NG が出るのが正しい）。予定は AWS の画面（EventBridge Scheduler）で `tp-contest-signals-start`〜`-start-15`・`-end-12`〜`-end-35`・`-watch-start`・`-watch-end` を見る。
5. 止めたいとき：`{"on":false}` で計画 → OK → 反映（全部消える。印のパラメータは残るので、消すなら手で）。急ぐときは AWS の画面で予定を無効にする。

## 6. 費用

Lambda 二十回ほど（無料枠の内）・Scheduler 13件（無料枠の内）・SNS 数通・ログ数KB・数値の監視1つ（約 $0.1/月）・SSM の標準のパラメータ数個（無料）＝**月 $0.1 程度（ほぼ0円）**。

## 7. 人が決めること・残る弱点（課題台帳 L-125・L-129）

- **予備の予約投稿との関係**：Teams 担当の AI の予約投稿は作っていない（12/11 確認）。手の予備は上の「手の予備」（人が一般へ手で書かない）。
- 本物の AWS では「確かめだけ」を1回（12/11 19:16。GPT ⑮ の直しの前の版）。名簿・送信印の見張りは本物ではまだ。12/13 昼の前提（docs/final-check-1213.md「前提」(c)）で反映・`roster set`→`check start`（NG は時刻の前・割り当てが無いだけ）、夜の手順8でもう一度 `check start`。infra/shared の反映は同じページの前提 (e) の決まり（#132 がマージされるまで team_pull を変えない・メールのアドレスを渡す）を守る。
- サインアウトの成否は凍結の記録の `users` から読む（上の 2.。L-129 の弱点は 12/12 GPT ⑯ で解消）。ただし**見張りの像を作り直して配るまで**は本物の記録の時刻が回の始まりのまま・人が先に止めた人の `disabledAt` が残らない（=終了の NG）。配るまでの弱点は課題台帳 L-130。プールに無いユーザーは「止まった記録が無い」の NG になり、自動では終了を出さない（人が判断）。
- 終了の確かめは記録を読むだけで、Cognito の今の状態は見ない（記録の後に誰かが戻しても、見張りの次の回が止め直すまで気づかない）。
- アプリの様子は参考だけ（上の 2.）。参加者が本当にポータルから入れるか（MFA・招待の受け入れ）は見ない。
