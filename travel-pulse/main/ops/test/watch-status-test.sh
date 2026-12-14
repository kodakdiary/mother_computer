#!/usr/bin/env bash
# ops/watch-status.sh の検査：偽物の AWS（運営の S3 をファイルで持つ）で確かめる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"
  single_envs "$ROOT/ops/envs.conf" > "$T/single.conf"; export TP_ENVS_CONF="$T/single.conf"
  local S=$T/s; mkdir -p "$S/b"
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
echo "$*" >> "$S/calls"
case "$1 $2" in
  "sts get-caller-identity") printf '481116707014\r\n' ;;
  "s3api head-object")
    k=$(echo "$*" | grep -oE -- '--key [^ ]+' | awk '{print $2}'); f="$S/b/${k//\//_}"
    [ -f "$S/flag-denied" ] && { echo "An error occurred (403) when calling the HeadObject operation: Forbidden" >&2; exit 254; }
    [ -f "$f" ] || { echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 254; }
    cat "$f.lm" ;;
  "s3 cp")
    if [ "$3" = - ]; then k=${4#s3://*/}; cat > "$S/b/${k//\//_}"; date -u +%Y-%m-%dT%H:%M:%S+00:00 > "$S/b/${k//\//_}.lm"
    else k=${3#s3://*/}; f="$S/b/${k//\//_}"; [ -f "$f" ] || exit 1; cat "$f"; fi ;;
  "s3 rm") k=${3#s3://*/}; rm -f "$S/b/${k//\//_}" "$S/b/${k//\//_}.lm" ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  run() { AWS_CLI="$T/aws" bash "$ROOT/ops/watch-status.sh" "$@" > "$T/out" 2>&1; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -6; ng=$((ng+1)); fi; }
  put_state() { printf '%s' "$2" > "$S/b/$1_state.json"; node -e 'console.log(new Date(Date.now() - Number(process.argv[1]) * 60000).toISOString())' "$3" > "$S/b/$1_state.json.lm"; }

  put_state team3 '{"version":1,"runs":3,"active":{"slow":{}},"used":{},"scenariosSent":[]}' 3
  put_state team4 '{"version":1,"runs":3,"active":{},"used":{},"scenariosSent":[]}' 40
  rc=$(run check team3 team4 team5)
  check "check：新しい記録は OK・今の症状を出す" 'grep -qE "^\| team3 \| .* \| 3 \| OK \| slow \|" "$T/out"'
  check "check：15分より古い記録は NG（見張りが止まっている）・終了コード 1" '[ "$rc" = 1 ] && grep -qE "^\| team4 \| .* \| 40 \| NG" "$T/out"'
  check "check：記録が無い環境は NG にしない（off）" 'grep -qE "^\| team5 \| - \| - \| - \|" "$T/out"'
  rc=$(run check team3 team5)
  check "check：全部新しい（か無い）なら 0" '[ "$rc" = 0 ]'
  rc=$(run check team4 --max-age=60)
  check "check：--max-age で許す古さを変えられる" '[ "$rc" = 0 ]'
  touch "$S/flag-denied"; rc=$(run check team3)
  check "check：読めない（権限・ログイン）は NG" '[ "$rc" = 1 ] && grep -qE "^\| team3 \| \? \| \? \| NG" "$T/out"'
  rm -f "$S/flag-denied"
  rc=$(run check team9)
  check "check：知らない環境は止める" '[ "$rc" = 2 ]'

  rc=$(run sale team3 --start=2026-12-18T10:05:00+09:00 --end=2026-12-18T10:15:00+09:00)
  check "sale：上書きを置く（見張りが読む形。既定は予行＝purpose rehearsal・採点に使わない）" '[ "$rc" = 0 ] && [ "$(cat "$S/b/team3_sale-window.json")" = "{\"start\":\"2026-12-18T10:05:00+09:00\",\"end\":\"2026-12-18T10:15:00+09:00\",\"purpose\":\"rehearsal\"}" ] && grep -q "予行（purpose rehearsal＝採点に使わない）" "$T/out"'
  rc=$(run sale team3 --rejudge)
  check "sale：--rejudge は期間と一緒に使う" '[ "$rc" = 2 ]'
  rc=$(run sale team3 --clear --rejudge)
  check "sale：--clear と --rejudge は一緒に使えない" '[ "$rc" = 2 ]'
  rc=$(run sale team3)
  check "sale：今の上書きを見る" '[ "$rc" = 0 ] && grep -q "上書きあり" "$T/out"'
  rc=$(run sale team3 --start=2026-12-18T10:15:00+09:00 --end=2026-12-18T10:05:00+09:00)
  check "sale：始まりが終わりより後なら止める" '[ "$rc" = 2 ]'
  rc=$(run sale team3 --start=2026-12-18T10:05 --end=2026-12-18T10:15)
  check "sale：時差の無い時刻は止める（日本時間か UTC か分からない）" '[ "$rc" = 2 ]'
  rc=$(run sale team3 --clear)
  check "sale：--clear で消す（決まった期間に戻る）" '[ "$rc" = 0 ] && [ ! -f "$S/b/team3_sale-window.json" ]'
  rc=$(run sale team3)
  check "sale：上書きが無ければそう言う" '[ "$rc" = 0 ] && grep -q "上書きなし" "$T/out"'
  local soon soonend
  soon=$(node -e 'console.log(new Date(Date.now() + 5 * 60000).toISOString().slice(0, 19) + "Z")'); soonend=$(node -e 'console.log(new Date(Date.now() + 15 * 60000).toISOString().slice(0, 19) + "Z")')
  rc=$(run sale team3 --start="$soon" --end="$soonend")
  check "sale：判定に要る確認が取れない期間（開始が近い・短い）は注意を出す（置きはする）" '[ "$rc" = 0 ] && grep -q "開始まで20分ない" "$T/out" && grep -q "長さが20分ない" "$T/out"'
  run sale team3 --clear >/dev/null

  printf '%s' '{"2026-12-16T12:00:00.000Z/2026-12-17T15:00:00.000Z":{"period":{"start":"2026-12-16T21:00:00+09:00","end":"2026-12-18T00:00:00+09:00"},"source":"config","graceMin":10,"before":{"at":"2026-12-16T11:45:00.000Z","hotel":{"page":"ホテル詳細 TP-HAKONE","status":"bookable","banner":"before","bookable":1,"buttons":1,"deals":1,"soldOut":0,"shot":"team3/shots/2026-12-16/204500.jpg"},"list":{"page":"セールのページ","status":"bookable","banner":"before","bookable":3,"buttons":3,"deals":3,"soldOut":0,"shot":"team3/shots/2026-12-16/204500-sale.jpg"}},"after":{"at":"2026-12-16T12:10:00.000Z","hotel":{"page":"ホテル詳細 TP-HAKONE","status":"bookable","banner":"during","bookable":1,"buttons":1,"deals":1,"soldOut":0,"shot":"team3/shots/2026-12-16/211000.jpg"},"list":{"page":"セールのページ","status":"bookable","banner":"during","bookable":3,"buttons":3,"deals":3,"soldOut":0,"shot":"team3/shots/2026-12-16/211000-sale.jpg"}},"afterSkipped":0,"result":"fail","reasons":["開始前（2026-12-16 20:45）に予約できた：ホテル詳細 TP-HAKONE・セールのページ"],"decidedAt":"2026-12-16T12:10:00.000Z","notifiedAt":null},"2026-12-18T01:20:00.000Z/2026-12-18T01:50:00.000Z":{"period":{"start":"2026-12-18T10:20:00+09:00","end":"2026-12-18T10:50:00+09:00"},"source":"override","graceMin":10,"before":null,"after":null,"afterSkipped":0,"result":null,"reasons":[],"decidedAt":null}}' > "$S/b/team3_sale-verdicts.json"
  rc=$(run sale-verdict team3)
  check "sale-verdict：判定・理由・証拠の時刻（日本時間）と写しの場所を出す" '[ "$rc" = 0 ] && grep -q "判定: 0点（2026-12-16 21:10:00 に決定）" "$T/out" && grep -q "理由: 開始前（2026-12-16 20:45）に予約できた" "$T/out" && grep -q "開始前の最後の確認: 2026-12-16 20:45:00" "$T/out" && grep -q "s3://travel-pulse-watch-481116707014/team3/shots/2026-12-16/211000-sale.jpg" "$T/out"'
  check "sale-verdict：上書きの期間の判定（まだ決まっていない。purpose の無い前の形は予行）も別に出す" 'grep -q "期間 2026-12-18 10:20:00 〜 2026-12-18 10:50:00（上書きの期間・予行（採点に使わない）" "$T/out" && grep -q "判定: まだ決まっていない" "$T/out"'
  check "sale-verdict：通知がまだ届いていなければそう言う" 'grep -q "通知: まだ届いていない" "$T/out"'
  # 判定し直し（GPT ⑭）：決まった期間の判定が 0点・合格なら置かない（予行・判定し直しで決まった判定を変えない）
  rc=$(run sale team3 --start=2026-12-18T10:20:00+09:00 --end=2026-12-18T10:50:00+09:00 --rejudge)
  check "sale --rejudge：決まった期間の判定が 0点なら置かない" '[ "$rc" = 2 ] && grep -q "決まった期間の判定が「fail」なので判定し直さない" "$T/out" && [ ! -f "$S/b/team3_sale-window.json" ]'
  printf '%s' '{"2026-12-16T12:00:00.000Z/2026-12-17T15:00:00.000Z":{"period":{"start":"2026-12-16T21:00:00+09:00","end":"2026-12-18T00:00:00+09:00"},"source":"config","purpose":"official","graceMin":10,"before":null,"after":null,"afterSkipped":3,"result":"undetermined","reasons":["x"],"decidedAt":"2026-12-16T12:40:00.000Z"},"rehearsal:2026-12-10T12:00:00.000Z/2026-12-10T13:00:00.000Z":{"period":{"start":"2026-12-10T21:00:00+09:00","end":"2026-12-10T22:00:00+09:00"},"source":"override","purpose":"rehearsal","graceMin":10,"before":null,"after":null,"afterSkipped":0,"result":"pass","reasons":[],"decidedAt":"2026-12-10T12:10:00.000Z"}}' > "$S/b/team2_sale-verdicts.json"
  rc=$(run sale team2 --start=2026-12-18T10:20:00+09:00 --end=2026-12-18T10:50:00+09:00 --rejudge)
  check "sale --rejudge：決まった期間が「判定できない」なら置く（purpose rejudge と名指しの時刻）。予行の合格は関係ない" '[ "$rc" = 0 ] && node -e "const v=JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\"));process.exit(v.purpose===\"rejudge\"&&Number.isFinite(Date.parse(v.designatedAt))?0:1)" "$S/b/team2_sale-window.json"'
  rc=$(run sale-verdict team2)
  check "sale-verdict：予行の判定は「採点に使わない」と出す" '[ "$rc" = 0 ] && grep -q "上書きの期間・予行（採点に使わない）" "$T/out"'
  run sale team2 --clear >/dev/null
  printf '{}' > "$S/b/team4_sale-verdicts.json"
  rc=$(run sale-verdict team4)
  check "sale-verdict：判定の記録がまだ無ければそう言う" '[ "$rc" = 0 ] && grep -q "判定の記録がまだ無い" "$T/out"'
  printf '%s' '{"k":{"period":{"start":"2026-12-16T21:00:00+09:00","end":"2026-12-18T00:00:00+09:00"},"graceMin":15,"result":null}}' > "$S/b/team4_sale-verdicts.json"
  rc=$(run sale team4 --start="$soon" --end="$soonend")
  check "sale：注意の幅は見張りが書いた猶予（saleGraceMin 15分なら25分）" '[ "$rc" = 0 ] && grep -q "開始まで25分ない" "$T/out" && grep -q "開始の15分（猶予）" "$T/out"'
  run sale team4 --clear >/dev/null
  rc=$(run sale-verdict team5)
  check "sale-verdict：記録が無ければ 1" '[ "$rc" = 1 ]'
  rc=$(run sale-verdict team9)
  check "sale-verdict：知らない環境は止める" '[ "$rc" = 2 ]'
  check "道具は運営アカウントの S3 の見張りの置き場だけを触る" '! grep -vE "^(sts get-caller-identity|s3api head-object --bucket travel-pulse-watch-481116707014 |s3 (cp|rm) .*s3://travel-pulse-watch-481116707014/)" "$S/calls"'
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
