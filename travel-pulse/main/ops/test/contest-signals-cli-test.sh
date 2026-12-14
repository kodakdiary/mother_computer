#!/usr/bin/env bash
# ops/contest-signals.sh（合図を手で呼ぶ入口。docs/contest-signals.md）の検査：偽物の aws で、呼び出しの中身（mode）を確かめる。本物の AWS には触らない
#   --yes の無い send は確かめだけ（mode=check）・予行は mode=rehearsal（一般へ出す mode=prod にならない）・運営アカウント以外では呼ばない・
#   NG・Lambda の失敗は終了コード 1・reset は --yes が要る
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
  *"ssm get-parameter --name /travel-pulse/ops/contest-signals/prod/start"*)
    if [ -f "$S/marker" ]; then printf '%s\r\n' "$(cat "$S/marker")"; else echo "An error occurred (ParameterNotFound)" >&2; exit 254; fi ;;
  *"ssm get-parameter"*) echo "An error occurred (ParameterNotFound)" >&2; exit 254 ;;
  *"ssm delete-parameter"*) ;;
  *"ssm put-parameter"*)
    # 名簿の中身は file:// の一時ファイルで渡す（引数に置かない）。中身を写して残す
    v=""; prev=""; for x in "$@"; do [ "$prev" = --value ] && v=$x; prev=$x; done
    case "$v" in file://*) f=${v#file://}; command -v cygpath >/dev/null 2>&1 && f=$(cygpath -u "$f"); cat "$f" > "$S/put-body"; echo "$f" > "$S/put-file" ;; *) echo "$v" > "$S/put-body" ;; esac ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  local S=$T/s; mkdir -p "$S"
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  run() { : > "$S/calls"; AWS_CLI="$T/aws" bash "$ROOT/ops/contest-signals.sh" "$@" > "$T/out" 2>&1; echo $?; }
  reset_state() { echo 481116707014 > "$S/acct"; echo '{"result":"ok"}' > "$S/result"; echo None > "$S/ferr"; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -6; ng=$((ng+1)); fi; }
  payload() { grep -o 'payload {[^ ]*' "$S/calls" | head -1; }

  reset_state
  check "check start は mode=check" '[ "$(run check start)" = 0 ] && payload | grep -q "\"mode\":\"check\"" && payload | grep -q "\"kind\":\"start\""'
  check "--yes の無い send は確かめだけ（mode=check）" '[ "$(run send end)" = 0 ] && payload | grep -q "\"mode\":\"check\"" && ! grep -q "\"mode\":\"prod\"" "$S/calls"'
  echo '{"result":"sent"}' > "$S/result"
  check "send --yes は mode=prod（手で＝source manual）" '[ "$(run send start --yes)" = 0 ] && payload | grep -q "\"mode\":\"prod\"" && payload | grep -q "\"source\":\"manual\""'
  check "予行は mode=rehearsal・対象・時刻・名前を渡す（prod にならない）" '[ "$(run rehearsal end --tag r1212 --freeze-at 2026-12-12T05:30:00Z --yes)" = 0 ] && payload | grep -q "\"mode\":\"rehearsal\"" && payload | grep -q "\"teams\":\[\"team6\"\]" && payload | grep -q "\"freezeAt\":\"2026-12-12T05:30:00Z\"" && ! grep -q "\"mode\":\"prod\"" "$S/calls"'
  check "予行の対象を複数" '[ "$(run rehearsal start --tag a --freeze-at 2026-12-12T05:30:00Z --teams team1,team6 --yes)" = 0 ] && payload | grep -q "\"teams\":\[\"team1\",\"team6\"\]"'
  check "予行の --yes なしは呼ばない" '[ "$(run rehearsal start --tag a --freeze-at 2026-12-12T05:30:00Z)" = 0 ] && ! grep -q "lambda invoke" "$S/calls"'
  check "予行の時刻の形が違えば呼ばない" '[ "$(run rehearsal start --tag a --freeze-at 2026-12-12T05:30:00+09:00 --yes)" = 1 ] && ! grep -q "lambda invoke" "$S/calls"'
  echo '{"result":"ng","ng":["team2 のグループ tp-team2 に名簿の人がいない 1人"],"detail":["team2 名簿の人がいない: u2b"]}' > "$S/result"
  check "check の NG は人ごとの詳しい理由（detail）も出す（運営が手で見る）" '[ "$(run check start)" = 1 ] && grep -q "名簿の人がいない: u2b" "$T/out"'
  echo '{"result":"ng","ng":["team3 の割り当てが無い"]}' > "$S/result"
  check "NG は終了コード 1" '[ "$(run send start --yes)" = 1 ] && grep -q "team3 の割り当てが無い" "$T/out"'
  reset_state; echo Unhandled > "$S/ferr"
  check "Lambda の失敗は終了コード 1" '[ "$(run check end)" = 1 ] && grep -q "Lambda が失敗" "$T/out"'
  reset_state; echo 800946753883 > "$S/acct"
  check "運営アカウント以外では呼ばない" '[ "$(run send start --yes)" = 1 ] && ! grep -q "lambda invoke" "$S/calls"'
  reset_state
  check "reset は --yes が要る" '[ "$(run reset start)" = 1 ] && ! grep -q "delete-parameter" "$S/calls" && [ "$(run reset start --yes)" = 0 ] && grep -q "delete-parameter --name /travel-pulse/ops/contest-signals/prod/start" "$S/calls"'
  check "status は印が無ければ「まだ出していない」" '[ "$(run status)" = 0 ] && grep -q "start: まだ出していない" "$T/out"'
  # 指摘5：運営の部屋への報告が失敗しても、送信印で一般に出たと分かる
  echo '{"state":"sent","at":"2026-12-14T00:00:05.000Z","general":"status 202","opsReport":"failed"}' > "$S/marker"
  check "status は送信印の結果（一般へ出した・運営の部屋への報告 failed）を人の言葉で出す" '[ "$(run status)" = 0 ] && grep -q "一般へ出した（2026-12-14T00:00:05.000Z・一般の応答 status 202）" "$T/out" && grep -q "報告: failed" "$T/out"'
  echo '{"state":"in-doubt","at":"2026-12-14T00:00:05.000Z","general":"status 503"}' > "$S/marker"
  check "status は「届いたか分からない」を出す" '[ "$(run status)" = 0 ] && grep -q "届いたか分からない（status 503" "$T/out"'
  rm -f "$S/marker"
  # 指摘1：名簿（リポジトリの外のファイル）を SSM の SecureString に置く。形・人数が違えば置かない
  local R=$T/roster.txt
  { echo "# 名簿"; for n in 1 2 3 4 5; do printf 'u%sa team%s\r\nu%sb team%s  # 注釈\r\n' "$n" "$n" "$n" "$n"; done; } > "$R"
  check "roster set の --yes なしは置かない" '[ "$(run roster set "$R")" = 0 ] && ! grep -q "put-parameter" "$S/calls" && grep -q "名簿: 10人" "$T/out"'
  { cat "$R"; echo 'u6a team6'; } > "$T/extra.txt"
  check "参考組を参加者名簿に追加できない" '[ "$(run roster set "$T/extra.txt" --yes)" = 1 ] && ! grep -q "put-parameter" "$S/calls" && grep -q "参加対象外" "$T/out"'
  check "roster set --yes は SecureString で上書き（注釈を除く）" '[ "$(run roster set "$R" --yes)" = 0 ] && grep -q "ssm put-parameter --name /travel-pulse/ops/contest-roster --type SecureString --overwrite --value" "$S/calls" && ! grep -q "注釈" "$S/put-body" && grep -qx "u1a team1" "$S/put-body" && [ "$(wc -l < "$S/put-body" | tr -d " ")" = 10 ]'
  # GPT ⑯：名簿の中身（参加者のユーザー名）をコマンドの引数に置かない（プロセスの一覧に見える）。file:// の一時ファイルで渡し、終わったら消す
  check "roster set は名簿の中身を引数に置かない（file:// で渡し、一時ファイルは消す）" '[ "$(run roster set "$R" --yes)" = 0 ] && grep -q -- "--value file://" "$S/calls" && ! grep -q "u1a" "$S/calls" && [ ! -e "$(cat "$S/put-file")" ]'
  sed -i '/u3b/d' "$R"
  check "roster set は人数が違えば置かない" '[ "$(run roster set "$R" --yes)" = 1 ] && ! grep -q "put-parameter" "$S/calls" && grep -q "team3 が 1人" "$T/out"'
  echo "u3b team3 extra" >> "$R"
  check "roster set は形が違えば置かない" '[ "$(run roster set "$R" --yes)" = 1 ] && ! grep -q "put-parameter" "$S/calls" && grep -q "形が違う" "$T/out"'
  echo "OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
