#!/usr/bin/env bash
# ops/watch-digest.sh（一覧表を手で呼ぶ入口。docs/watch.md 14.）の検査：偽物の aws で、呼び出しの中身を確かめる。本物の AWS には触らない
#   show・--yes の無い send／rehearsal は送らない（dryRun）・send --yes は本番（prod）・rehearsal --yes は予行（rehearsal。prod にならない）・
#   運営アカウント以外では呼ばない・Lambda の失敗は終了コード 1・表の文字を出す
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
echo "$*" >> "$S/calls"
case "$*" in
  *"sts get-caller-identity"*) printf '%s\r\n' "$(cat "$S/acct")" ;;
  *"lambda invoke"*)
    out=${@: -1}
    cat "$S/result" > "$out"
    printf '%s\r\n' "$(cat "$S/ferr")" ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  local S=$T/s; mkdir -p "$S"
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  run() { : > "$S/calls"; AWS_CLI="$T/aws" bash "$ROOT/ops/watch-digest.sh" "$@" > "$T/out" 2>&1; echo $?; }
  reset_state() { echo 481116707014 > "$S/acct"; echo '{"result":"dry-run","mode":"prod","text":"【運営の表】12/14 21:00\nタイムセールの課題：team1 ❌"}' > "$S/result"; echo None > "$S/ferr"; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -6; ng=$((ng+1)); fi; }
  payload() { grep -o 'payload {[^ ]*' "$S/calls" | head -1; }

  reset_state
  check "show は送らない（dryRun）・表の文字を出す" '[ "$(run show)" = 0 ] && payload | grep -q "\"dryRun\":true" && payload | grep -q "\"mode\":\"prod\"" && grep -q "タイムセールの課題：team1 ❌" "$T/out"'
  check "--yes の無い send は送らない" '[ "$(run send)" = 0 ] && payload | grep -q "\"dryRun\":true"'
  echo '{"result":"sent","mode":"prod","text":"x"}' > "$S/result"
  check "send --yes は本番（prod・手で）" '[ "$(run send --yes)" = 0 ] && payload | grep -q "\"mode\":\"prod\"" && payload | grep -q "\"source\":\"manual\"" && ! payload | grep -q dryRun && grep -q "OK sent" "$T/out"'
  check "rehearsal --yes は予行（prod にならない）" '[ "$(run rehearsal --yes)" = 0 ] && payload | grep -q "\"mode\":\"rehearsal\"" && ! grep -q "\"mode\":\"prod\"" "$S/calls" && ! payload | grep -q dryRun'
  check "rehearsal（--yes なし）は送らない" '[ "$(run rehearsal)" = 0 ] && payload | grep -q "\"mode\":\"rehearsal\"" && payload | grep -q "\"dryRun\":true"'
  reset_state; echo Unhandled > "$S/ferr"
  check "Lambda の失敗は終了コード 1" '[ "$(run show)" = 1 ] && grep -q "Lambda が失敗" "$T/out"'
  reset_state; echo 800946753883 > "$S/acct"
  check "運営アカウント以外では呼ばない" '[ "$(run send --yes)" = 1 ] && ! grep -q "lambda invoke" "$S/calls"'
  reset_state
  check "知らないコマンドは使い方（終了コード 2）" '[ "$(run all)" = 2 ] && ! grep -q "lambda invoke" "$S/calls"'
  echo "OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
