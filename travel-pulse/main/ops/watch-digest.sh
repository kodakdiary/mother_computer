#!/usr/bin/env bash
# 運営の部屋への見張りの一覧表（Lambda tp-ops-watch-digest。docs/watch.md 14.）を運営が手で呼ぶ入口。運営アカウント（481116707014）のプロファイルで流す。
#
#   ops/watch-digest.sh show                 今の表を作ってここに出すだけ（Teams へ送らない・「前回の表」も変えない）
#   ops/watch-digest.sh send --yes           今すぐ表を運営の部屋へ出す（全6組。出した表が次の「前回の表」になる）。--yes が無ければ show と同じ
#   ops/watch-digest.sh rehearsal [--yes]    予行：team6 だけの表。--yes で運営の部屋へ【練習】として出す（前回の表は本番と別）。--yes が無ければここに出すだけ
#
# プロファイルは TP_DIGEST_PROFILE（省くと今の AWS_PROFILE）。AWS_CLI（既定 aws）を差し替えると偽物で試せる（ops/test/watch-digest-cli-test.sh）。
# webhook の URL はこの道具は扱わない（Lambda が SSM から読む）。
set -uo pipefail
export PYTHONUTF8=1   # Windows の aws が日本語を Shift-JIS で出すのを UTF-8 に（ops/lib/envmap.sh・12/13 朝）
export MSYS_NO_PATHCONV=1

FN=tp-ops-watch-digest
OPS_ACCOUNT=481116707014
AWS=${AWS_CLI:-aws}
REGION=ap-northeast-1

usage() { sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
die() { echo "NG $*"; exit 1; }

a() {
  local p=()
  [ -n "${TP_DIGEST_PROFILE:-}" ] && p=(--profile "$TP_DIGEST_PROFILE")
  "$AWS" "${p[@]}" --region "$REGION" "$@"
}

check_account() {
  local acct
  acct=$(a sts get-caller-identity --query Account --output text 2>/dev/null | tr -d '\r') || die "AWS にログインしていない（aws sso login）"
  [ "$acct" = "$OPS_ACCOUNT" ] || die "運営アカウント（$OPS_ACCOUNT）ではない: ${acct:-空}。プロファイルを確かめる（TP_DIGEST_PROFILE）"
}

invoke() {
  local payload=$1 out res
  out=$(mktemp); trap 'rm -f "$out"' RETURN
  echo "呼ぶ: $FN $payload"
  # Windows の aws に Git Bash の /tmp を渡すと別の場所に書く（MSYS_NO_PATHCONV=1 のとき）。Windows の形に直して渡す（ops/contest-signals.sh と同じ）
  local outw=$out; command -v cygpath >/dev/null 2>&1 && outw=$(cygpath -m "$out")
  res=$(a lambda invoke --function-name "$FN" --cli-binary-format raw-in-base64-out --payload "$payload" --query FunctionError --output text "$outw" 2>&1) \
    || { echo "$res" | head -c 400; die "Lambda を呼べない（一覧表が off＝未反映なら Function not found）"; }
  res=${res//$'\r'/}
  if [ -n "$res" ] && [ "$res" != None ]; then cat "$out"; echo; die "Lambda が失敗（$res）。ログ /aws/lambda/$FN"; fi
  # 戻り値の text（表の文字）を読みやすく出す。URL は戻り値に入らない
  node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(r.text??JSON.stringify(r));console.log("\nOK "+r.result)' < "$out" \
    || { cat "$out"; echo; die "戻り値が読めない"; }
}

cmd=${1:-}; shift || true
case "$cmd" in
  show)
    check_account
    invoke '{"mode":"prod","source":"manual","dryRun":true}' ;;
  send)
    check_account
    if [ "${1:-}" != --yes ]; then
      echo "試し（--yes なし）：表をここに出すだけ（送らない）。運営の部屋へ出すには send --yes"
      invoke '{"mode":"prod","source":"manual","dryRun":true}'
    else
      invoke '{"mode":"prod","source":"manual"}'
    fi ;;
  rehearsal)
    check_account
    if [ "${1:-}" != --yes ]; then
      echo "試し（--yes なし）：team6 の表をここに出すだけ。運営の部屋へ【練習】で出すには rehearsal --yes"
      invoke '{"mode":"rehearsal","source":"manual","dryRun":true}'
    else
      invoke '{"mode":"rehearsal","source":"manual"}'
    fi ;;
  *) usage ;;
esac
