#!/usr/bin/env bash
# ops/github-push-audit.sh の検査：偽物の gh（GitHub API の応答をファイルで持つ）と偽物の aws（SSM・SNS）で確かめる。本物の GitHub・AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  local S=$T/s; mkdir -p "$S/api"
  export TP_GH_AUDIT_OUT="$T/out" TP_GH_AUDIT_RETRY_SLEEP=0 TP_GH_AUDIT_NOW=2026-12-15T12:00+09:00 TP_GH_ROSTER_SSM="" TP_GH_AUDIT_DEF_ROSTER="$T/no-default-roster.tsv"
  unset TP_GH_AUDIT_ALLOW AWS_PROFILE
  # 偽物の gh：読み先ごとに $S/api/<team>-<activity|events>[-<ページ>] を返す（無ければ []）。fail-<team>-<src> があれば HTTP 403
  cat > "$T/gh" <<'FAKE'
#!/usr/bin/env bash
S=__S__
printf '%s\n' "$*" >> "$S/calls"
[ "$1" = api ] || exit 99
url=${!#}
case "$url" in
  *team0[1-6]/*) team=team${url##*team0}; team=${team%%/*} ;;
  *repositories/*) team=team$(echo "$url" | sed -E 's#.*/repositories/([0-9]+)/.*#\1#') ;;
  *) exit 98 ;;
esac
case "$url" in *activity*) src=activity ;; *events*) src=events ;; *) exit 98 ;; esac
page=1; case "$url" in *[?\&]page=*) page=$(echo "$url" | sed -nE 's/.*[?&]page=([0-9]+).*/\1/p') ;; esac
[ -f "$S/fail-$team-$src" ] && { echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1; }
f=$S/api/$team-$src-$page
echo "HTTP/2.0 200 OK"
if [ -f "$S/api/$team-$src-$((page + 1))" ]; then
  n=${team#team}; [ -f "$S/stuck" ] && echo "Link: <https://api.github.com/repositories/$n/$src?per_page=100&page=$page>; rel=\"next\"" \
    || echo "Link: <https://api.github.com/repositories/$n/$src?per_page=100&page=$((page + 1))>; rel=\"next\""
fi
echo
if [ -f "$f" ]; then cat "$f"; else echo "[]"; fi
FAKE
  sed -i "s#__S__#$S#" "$T/gh"; chmod +x "$T/gh"
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
printf '%s\n' "$*" >> "$S/awscalls"
case "$1 $2" in
  "ssm get-parameter") [ -f "$S/ssm" ] && { cat "$S/ssm"; exit 0; }; echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254 ;;
  "sns publish") [ -f "$S/snsfail" ] && { echo "Token has expired" >&2; exit 255; }; echo '{"MessageId":"x"}' ;;
  *) exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"

  # activity の1件・events の1件
  act() { printf '{"id":%s,"ref":"%s","timestamp":"%s","activity_type":"%s","actor":{"login":"%s"}}' "$1" "$2" "$3" "$4" "$5"; }
  evt() { local p=${5:-}; [ -n "$p" ] || p='{}'; printf '{"id":"%s","type":"%s","created_at":"%s","actor":{"login":"%s"},"payload":%s}' "$1" "$2" "$3" "$4" "$p"; }
  arr() { local IFS=,; echo "[$*]"; }
  printf 'alice\tteam1\nbob\tteam2\ncarol\tteam3\n# コメント\nDave team4\nerin\tteam05\n' > "$T/roster.tsv"
  base() {
    rm -rf "$S/api" "$S"/fail-* "$S/stuck" "$S/snsfail" "$S/ssm"; mkdir -p "$S/api"; : > "$S/calls"; : > "$S/awscalls"
    arr "$(act 101 refs/heads/main 2026-12-14T01:00:00Z push alice)" "$(act 102 refs/heads/feat 2026-12-14T02:00:00Z branch_creation alice)" \
        "$(act 103 refs/heads/main 2026-12-14T03:00:00Z push github-actions[bot])" "$(act 104 refs/heads/main 2026-12-13T00:00:00Z push bob)" > "$S/api/team1-activity-1"
    arr "$(act 201 refs/heads/main 2026-12-14T04:00:00Z push fujiken-mc)" "$(act 202 refs/heads/main 2026-12-14T05:00:00Z pr_merge KodakDiary)" "$(act 203 refs/heads/main 2026-12-14T06:00:00Z push bob)" > "$S/api/team2-activity-1"
    arr "$(evt e1 PushEvent 2026-12-14T06:00:00Z bob '{"ref":"refs/heads/main"}')" > "$S/api/team2-events-1"
    arr "$(act 401 refs/heads/main 2026-12-14T07:00:00Z push dave)" > "$S/api/team4-activity-1"
  }
  run() { GH_CLI="$T/gh" AWS_CLI="$T/aws" bash "$ROOT/ops/github-push-audit.sh" "$@" > "$T/o" 2>&1; echo $?; }
  local ok=0 ng=0 rc
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/o" | tail -25; ng=$((ng+1)); fi; }

  base; rc=$(run --roster "$T/roster.tsv")
  check "チーム内の push・bot・運営（大文字小文字を問わない）→ 0" '[ "$rc" = 0 ] && grep -q "結果: 見つからなかった" "$T/o"'
  check "期間の外（12/13）の他チームの push は数えない" '! grep -q "NG.*team1.*bob" "$T/o"'
  check "activity と重なる events の PushEvent は二重に数えない（events の e1 を出さない）" '! grep -q PushEvent "$T/o"'
  check "読むのは gh api の GET だけ・team01〜06 の activity と events" '! grep -vE "^api -i (repos/mother-computer/techcon-2026-MothCom-Travel-team0[1-6]/(activity|events)\?|https://api\.github\.com/repositories/)" "$S/calls" | grep -q . && [ "$(grep -c "" "$S/calls")" = 12 ]'
  check "手で流した回（--notify なし）は AWS を呼ばない" '[ ! -s "$S/awscalls" ]'

  base; arr "$(act 501 refs/heads/main 2026-12-15T01:00:00Z push alice)" "$(act 502 refs/heads/x 2026-12-15T01:10:00Z branch_deletion mallory)" > "$S/api/team5-activity-1"
  arr "$(evt e9 CreateEvent 2026-12-15T01:20:00Z carol '{"ref_type":"tag","ref":"v1"}')" > "$S/api/team5-events-1"
  arr "$(act 601 refs/heads/main 2026-12-15T02:00:00Z push alice)" > "$S/api/team6-activity-1"
  rc=$(run --roster "$T/roster.tsv")
  check "他チームの人の main への push → 1（main（自動デプロイ）と出す）" '[ "$rc" = 1 ] && grep -qE "^NG 新 \| team5 \| 2026-12-15 10:00:00 JST \| alice \| push \| main（自動デプロイ） \| 他チーム（team1）の人" "$T/o"'
  check "名簿に無い人のブランチ削除・他チームの人のタグ（events）も NG" 'grep -q "mallory | branch_deletion | x | 名簿に無い人" "$T/o" && grep -q "carol | CreateEvent | tag:v1 | 他チーム（team3）の人" "$T/o" && grep -q "書き込み 4 件" "$T/o"'
  check "参加者による参考組への書き込みは NG" 'grep -q "^NG .*team6.*alice.*運営基準の環境への書き込み" "$T/o"'
  check "名簿の team05 の形を team5 に読む・ログインだけを出す" 'grep -q "\"team\": \"team5\"" "$(ls -t "$T/out"/*.json | head -1)"'

  base; rc=$(run)
  check "名簿が無い（既定のファイルも SSM も無い）→ 3・OK と言わない" '[ "$rc" = 3 ] && grep -q "名簿が無い" "$T/o" && grep -q "OK と言わない" "$T/o"'
  base; : > "$T/empty.tsv"; rc=$(run --roster "$T/empty.tsv")
  check "名簿が空 → 3" '[ "$rc" = 3 ] && grep -q "名簿が空" "$T/o"'
  base; printf 'alice\tteam1\nalice\tteam2\n' > "$T/dup.tsv"; rc=$(run --roster "$T/dup.tsv")
  check "同じログインが2つのチーム → 3" '[ "$rc" = 3 ] && grep -q "2つのチーム" "$T/o"'
  base; printf 'alice\tteam9\n' > "$T/bad.tsv"; rc=$(run --roster "$T/bad.tsv")
  check "名簿の形が違う行（team9）→ 3（飛ばして進まない）" '[ "$rc" = 3 ] && grep -q "チームの形が違う" "$T/o"'
  base; printf 'alice\tteam1\nbob\tteam2\ndave\tteam4\n' > "$S/ssm"; rc=$(TP_GH_ROSTER_SSM=/travel-pulse/ops/github-roster run)
  check "ファイルが無ければ SSM の名簿を読む（get-parameter だけ）" '[ "$rc" = 0 ] && grep -q "名簿: SSM" "$T/o" && grep -q "^ssm get-parameter .*--name /travel-pulse/ops/github-roster --with-decryption" "$S/awscalls"'
  base; rc=$(TP_GH_ROSTER_SSM=/travel-pulse/ops/github-roster run)
  check "SSM にも無い → 3" '[ "$rc" = 3 ] && grep -q "SSM に /travel-pulse/ops/github-roster が無い" "$T/o"'

  base; touch "$S/fail-team3-activity"; rc=$(run --roster "$T/roster.tsv")
  check "API が読めない（team3 の activity が 403）→ 3・3回やり直す" '[ "$rc" = 3 ] && grep -q "team3.*activity を読めない.*HTTP 403" "$T/o" && [ "$(grep -c "team03/activity" "$S/calls")" = 3 ]'
  base; touch "$S/fail-team3-activity"; arr "$(evt e5 PushEvent 2026-12-14T06:00:00Z bob '{"ref":"refs/heads/main"}')" > "$S/api/team3-events-1"; rc=$(run --roster "$T/roster.tsv")
  check "activity が読めなければ events の push で代わりに見つける（それでも 3）" '[ "$rc" = 3 ] && grep -q "bob | PushEvent | main（自動デプロイ） | 他チーム（team2）の人" "$T/o"'
  base; touch "$S/fail-team6-events"; rc=$(run --roster "$T/roster.tsv")
  check "参考組の取得漏れも不完全（終了3）" '[ "$rc" = 3 ] && grep -q "team6.*events を読めない" "$T/o"'
  base; echo '{"message":"x"}' > "$S/api/team2-events-1"; rc=$(run --roster "$T/roster.tsv")
  check "応答の形が違う（配列でない）→ 3" '[ "$rc" = 3 ] && grep -q "形が想定と違う" "$T/o"'

  # 1ページ目が全部期間の中なら続きを読む（期間の始まりより古いものが出たページで止めるので、ここでは古い 104 を外す）
  p1() { arr "$(act 101 refs/heads/main 2026-12-14T10:00:00Z push alice)" "$(act 102 refs/heads/main 2026-12-14T09:30:00Z push alice)" > "$S/api/team1-activity-1"; }
  base; p1; arr "$(act 111 refs/heads/main 2026-12-14T09:00:00Z push carol)" > "$S/api/team1-activity-2"; rc=$(run --roster "$T/roster.tsv")
  check "ページを最後までたどる（2ページ目の他チームの push）→ 1" '[ "$rc" = 1 ] && grep -q "carol | push" "$T/o" && grep -q "repositories/1/activity" "$S/calls"'
  base; p1; arr "$(act 111 refs/heads/main 2026-12-14T09:00:00Z push carol)" > "$S/api/team1-activity-2"; touch "$S/stuck"; rc=$(run --roster "$T/roster.tsv")
  check "続きの印が進まない → 3（無限に読まない）" '[ "$rc" = 3 ] && grep -q "続きの印が前と同じ" "$T/o"'

  # 運営の部屋への知らせ（--notify）と前回からの差分
  rm -rf "$T/out"; base; arr "$(act 503 refs/heads/main 2026-12-15T01:00:00Z push bob)" > "$S/api/team5-activity-1"
  rc=$(run --roster "$T/roster.tsv" --notify)
  check "--notify：新しい NG を SNS tp-ops-watch へ1回（題に【要確認】・main を含む）" '[ "$rc" = 1 ] && [ "$(grep -c "^sns publish" "$S/awscalls")" = 1 ] && grep -q "topic-arn arn:aws:sns:ap-northeast-1:481116707014:tp-ops-watch" "$S/awscalls" && grep -q "subject 【要確認】GitHub：他チーム・名簿に無い人の書き込み 1 件（main を含む）" "$S/awscalls"'
  : > "$S/awscalls"; rc=$(run --roster "$T/roster.tsv" --notify)
  check "次の回は同じ NG を知らせない（新でない・終わりの値は 1 のまま）" '[ "$rc" = 1 ] && ! grep -q "^sns publish" "$S/awscalls" && grep -q "^NG    | team5" "$T/o"'
  arr "$(act 504 refs/heads/feat 2026-12-15T02:00:00Z push carol)" > "$S/api/team4-activity-1"; : > "$S/awscalls"; touch "$S/snsfail"
  rc=$(run --roster "$T/roster.tsv" --notify)
  check "送れなければ「知らせた」にしない（画面に NG）" '[ "$rc" = 1 ] && grep -q "知らせられなかった" "$T/o"'
  rm -f "$S/snsfail"; : > "$S/awscalls"; rc=$(run --roster "$T/roster.tsv" --notify)
  check "送れなかった分は次の回にもう一度送る" '[ "$(grep -c "^sns publish" "$S/awscalls")" = 1 ] && grep -q "書き込み 1 件" "$S/awscalls"'
  rm -rf "$T/out"; base; : > "$S/awscalls"; rc=$(run --notify)
  check "--notify：名簿が無い → 3 と【要確認】の知らせ（題は確かめられない）" '[ "$rc" = 3 ] && grep -q "subject 【要確認】GitHub の見張りが確かめられない（名簿・API）・書き込み 4 件（main を含む）" "$S/awscalls"'
  : > "$S/awscalls"; rc=$(TP_GH_AUDIT_NOW=2026-12-15T12:30+09:00 run --notify)
  check "確かめられないままでも1時間の間は繰り返し知らせない" '[ "$rc" = 3 ] && ! grep -q "^sns publish" "$S/awscalls"'
  rc=$(TP_GH_AUDIT_NOW=2026-12-15T13:01+09:00 run --notify)
  check "1時間たったらもう一度知らせる" '[ "$(grep -c "^sns publish" "$S/awscalls")" = 1 ]'

  base; : > "$S/calls"
  rc=$(run --from 2026-12-14); check "時刻の形が違う → 2（GitHub を呼ばない）" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  rc=$(run --from 2026-12-18T03:00+09:00 --to 2026-12-14T09:00+09:00); check "--from が --to より後 → 2" '[ "$rc" = 2 ]'
  rc=$(run --nope); check "知らない引数 → 2" '[ "$rc" = 2 ] && grep -q "使い方" "$T/o"'
  check "gh・aws は柵の中からだけ呼ぶ" '[ "$(grep -c "\"\$GH_REAL\"" "$ROOT/ops/github-push-audit.sh")" = 1 ] && [ "$(grep -c "\"\$AWS_REAL\"" "$ROOT/ops/github-push-audit.sh")" = 1 ]'

  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
