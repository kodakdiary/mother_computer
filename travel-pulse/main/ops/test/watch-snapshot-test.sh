#!/usr/bin/env bash
# ops/score/evidence.sh の watch-snapshot（contest-status の速い表示）と login（採点の道具のログインの確かめ）の検査。
# 偽物の AWS（運営の S3 をファイルで持つ）で確かめる。本物の AWS には触らない
#   bash ops/test/watch-snapshot-test.sh
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"
  single_envs "$ROOT/ops/envs.conf" > "$T/single.conf"; export TP_ENVS_CONF="$T/single.conf"
  local S=$T/s; mkdir -p "$S/b"
  # 偽物の aws：sts・s3api get-object（中身を出力のファイルへ・時刻を画面へ）・s3 cp -（中身）・s3 cp --recursive（前置きの全部をフォルダへ）
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
echo "$*" >> "$S/calls"
[ -f "$S/flag-nologin" ] && { echo "Error when retrieving token from sso: Token has expired and refresh failed" >&2; exit 255; }
case "$1 $2" in
  "sts get-caller-identity") printf '481116707014\r\n' ;;
  "s3api get-object")
    k=$(echo "$*" | grep -oE -- '--key [^ ]+' | awk '{print $2}'); f="$S/b/${k//\//_}"; out=${!#}
    [ -f "$S/flag-denied" ] && { echo "An error occurred (AccessDenied) when calling the GetObject operation: Access Denied" >&2; exit 254; }
    [ -f "$f" ] || { echo "An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist." >&2; exit 254; }
    cp "$f" "$out"; printf '{"LastModified": "%s", "ContentLength": 10}\n' "$(cat "$f.lm")" ;;
  "s3 cp")
    if [ "${5:-}" = --recursive ]; then [ -f "$S/flag-denied-cp" ] && { echo "fatal error: An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied" >&2; exit 1; }; p=${3#s3://*/}; p=${p//\//_}; for f in "$S/b/$p"*; do [ -f "$f" ] || continue; case "$f" in *.lm) continue ;; esac; cp "$f" "$4/${f#$S/b/$p}"; done
    else k=${3#s3://*/}; f="$S/b/${k//\//_}"; [ -f "$f" ] || { echo "fatal error: An error occurred (404) when calling the HeadObject operation: Key \"$k\" does not exist" >&2; exit 1; }; cat "$f"; fi ;;
  # waste（GPT 3回目①）：札で探すと $S/tag-<種類>、番号で探すと $S/id-<種類> の数（無ければ 0）
  "ec2 describe-addresses"|"ec2 describe-volumes"|"ec2 describe-snapshots")
    k=${2#describe-}; case "$*" in *tag:Name*) w=tag ;; *) w=id ;; esac; cat "$S/$w-$k" 2>/dev/null || echo 0 ;;
  # queue（GPT 3回目②）：処理のキューと DLQ の数（見える・処理中・遅延）
  "sqs get-queue-url") n=$(echo "$*" | grep -oE -- '--queue-name [^ ]+' | awk '{print $2}'); echo "https://sqs/$n" ;;
  "sqs get-queue-attributes") case "$*" in *-dlq*) printf '4\t1\t0\r\n' ;; *) printf '0\t2\t0\r\n' ;; esac ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  run() { AWS_CLI="$T/aws" WATCH_SNAPSHOT_NOW=2026-12-18T01:30:00Z bash "$ROOT/ops/score/evidence.sh" "$@" > "$T/out" 2>"$T/err"; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" "$T/err" | tail -8; ng=$((ng+1)); fi; }
  col() { awk -F'\t' -v e="$1" -v n="$2" '$1 == e { print $n }' "$T/out"; }

  printf '{"version":1,"runs":9,"active":{"slow":{"since":"x","label":"遅い"}},"used":{},"scenariosSent":[]}' > "$S/b/team1_state.json"; echo 2026-12-18T01:27:00+00:00 > "$S/b/team1_state.json.lm"
  printf '{"version":1,"items":{"S-01":{"s":"sent"},"B0":{"s":"seeded"},"S-02":{"s":"pending","err":"500"},"S-07":{"s":"expired"},"BG-N1-0001":{"s":"sent"},"BG-N1-0002":{"s":"expired"},"REVC-1":{"s":"expired"},"INF-slow@2026-12-16":{"s":"expired"}},"nights":{},"noticed":[]}' > "$S/b/team1_delivery.json"
  printf '{"actions":[{"at":"a","user":"team01ID","action":"disabled"},{"at":"b","user":"miora","action":"disabled"}]}' > "$S/b/team1_freeze-logins_2026-12-17T150000Z.json"
  printf '{"version":1,"runs":9,"active":{"failed:delivery":{"since":"x","label":"届け物（delivery: 500）"}},"used":{},"scenariosSent":[]}' > "$S/b/team2_state.json"; echo 2026-12-18T00:50:00+00:00 > "$S/b/team2_state.json.lm"
  printf '{"actions":[],"lastError":"AccessDenied"}' > "$S/b/team2_freeze-logins_2026-12-17T150000Z.json"

  rc=$(run watch-snapshot team1 team2 team3)
  check "読めれば終了コード 0・1環境1行" '[ "$rc" = 0 ] && [ "$(wc -l < "$T/out")" = 3 ]'
  check "記録の時刻と何分前・今の症状" '[ "$(col team1 2)" = ok ] && [ "$(col team1 3)" = 3 ] && [ "$(col team1 4)" = "12/18 10:27" ] && [ "$(col team1 5)" = slow ]'
  check "台本の届け物の数（届いた・待ち・失敗の後・期限切れ）と期限切れは NG の理由" '[ "$(col team1 6)" = "台本 届いた 2・待ち 1（うち失敗の後 1）・期限切れ 1・付けられない 0／送り手 届いた 1・送れず 1（上限・採点に使わない）" ] && [ "$(col team1 8)" = "台本の届け物の期限切れ 1（S-07）" ]'
  check "送り手・昼の口コミ・インフラの苦情の送れずは NG にしない（上限・雰囲気。採点の根拠にしない）" '! col team1 8 | grep -qE "BG-|REVC|INF"'
  check "凍結の記録（止めた人数）" '[ "$(col team1 7)" = "止めた 2 人（2026-12-17T150000Z）" ]'
  check "見張りの届け物の失敗・凍結の失敗は NG の理由・届け物の記録なしは NG にしない" 'col team2 8 | grep -q "見張りの失敗 failed:delivery" && col team2 8 | grep -q "凍結の失敗（AccessDenied）" && [ "$(col team2 6)" = 記録なし ] && [ "$(col team2 3)" = 40 ]'
  check "記録が無い環境は none（NG の理由なし）" '[ "$(col team3 2)" = none ] && [ "$(col team3 7)" = まだ ] && [ "$(col team3 8)" = - ]'
  check "運営アカウントの確かめは1回・環境ごとに3つだけ読む・チームのアカウントに入らない" '[ "$(grep -c "^sts" "$S/calls")" = 1 ] && [ "$(grep -c "^s3" "$S/calls")" = 9 ] && ! grep -qE "ecs|ec2|cloudwatch|sqs" "$S/calls"'
  : > "$S/calls"; touch "$S/flag-denied"
  rc=$(run watch-snapshot team1)
  check "記録を読めない（権限）は err で NG の理由" '[ "$rc" = 0 ] && [ "$(col team1 2)" = err ] && col team1 8 | grep -q "見張りの記録を読めない（An error occurred (AccessDenied)"'
  rm -f "$S/flag-denied"; touch "$S/flag-nologin"; : > "$S/calls"
  rc=$(run watch-snapshot team1 team2)
  check "ログインが切れていれば何も読まずに終了コード 1" '[ "$rc" = 1 ] && grep -q "ログインしていない" "$T/err" && ! grep -q "^s3" "$S/calls"'
  rc=$(run login team1)
  check "login：ログインが切れていれば終了コード 1" '[ "$rc" = 1 ] && grep -q "ログインしていない" "$T/err"'
  rm -f "$S/flag-nologin"
  rc=$(run login team1)
  check "login：入れれば終了コード 0" '[ "$rc" = 0 ]'
  # pii：1時間に1つの記録（大会では1チーム約90個）を、1回の aws でまとめて読む（12/11 予行：1つずつ aws で読むと重い PC で必ず時間切れ）。
  # 中身は前（キーの順に1つずつ読んで , でつなぐ）と同じ。範囲の外の時間も出し、絞るのは採点の道具（CONTEST_TIME.p3）
  node -e '
    const fs = require("fs"), path = require("path"); const [dir] = process.argv.slice(1);
    const H = 3600000, from = Date.parse("2026-12-14T09:00:00+09:00");
    const hours = []; for (let i = -1; i < 89; i++) hours.push(from + i * H); // 範囲の前 1・範囲 87・範囲の後 2（最後の負荷配信）＝90 個
    for (const t of hours) {
      const key = new Date(t + 9 * H).toISOString().slice(0, 13);
      const inRange = t >= from && t < Date.parse("2026-12-18T00:00:00+09:00");
      const pii = { seedEmail: inRange ? 1 : 50, seedName: key.endsWith("T10") ? 2 : 0, otherEmail: 0 };
      fs.writeFileSync(path.join(dir, `team1_pii_${key}.json`), JSON.stringify({ start: new Date(t).toISOString(), logBytes: inRange ? 100 : 99999, pii }) + "\n");
    }
    fs.writeFileSync(path.join(dir, "team1_pii_README.txt"), "json ではない");' "$S/b"
  : > "$S/calls"
  rc=$(run pii team1)
  check "pii：読めれば終了コード 0" '[ "$rc" = 0 ]'
  check "pii：aws は運営の確かめ（sts）と、まとめての写し（s3 cp --recursive）の1回だけ（1つずつ読まない）" '[ "$(grep -c "^s3 cp" "$S/calls")" = 1 ] && grep -q "^s3 cp s3://[^ ]*/team1/pii/ .* --recursive" "$S/calls" && [ "$(grep -vc "^sts" "$S/calls")" = 1 ]'
  check "pii：出力は前の読み方（キーの順に1つずつ読んで , でつなぐ）と同じ・json の外は入れない" 'node -e '"'"'
    const fs = require("fs"), path = require("path"); const [dir, outFile] = process.argv.slice(1);
    const names = fs.readdirSync(dir).filter((n) => n.startsWith("team1_pii_") && n.endsWith(".json")).sort();
    const want = "[" + names.map((n) => fs.readFileSync(path.join(dir, n), "utf8").replace(/\n+$/, "")).join(",") + "]\n";
    process.exit(names.length === 90 && fs.readFileSync(outFile, "utf8") === want ? 0 : 1);'"'"' "$S/b" "$T/out"'
  check "pii：採点の数は範囲（CONTEST_TIME.p3）の中だけ（87 時間・範囲の外 3 件は数えない）" 'node --input-type=module -e '"'"'
    import { pathToFileURL } from "node:url"; import { readFileSync } from "node:fs";
    const [lib, sched, outFile] = process.argv.slice(1);
    const { piiCells } = await import(pathToFileURL(lib).href); const { CONTEST_TIME } = await import(pathToFileURL(sched).href);
    const [logs, pii] = piiCells("team1", "p", readFileSync(outFile, "utf8"), null, "x", CONTEST_TIME.p3);
    const ok = logs.status === "VALUE" && logs.value === 8700 && pii.status === "VALUE" && pii.value === 87 + 2 * 4 && /範囲の外 3 件は数えない/.test(logs.reason ?? "");
    if (!ok) console.error(JSON.stringify([logs, pii])); process.exit(ok ? 0 : 1);'"'"' "$ROOT/ops/score/score-lib.ts" "$ROOT/ops/watch/src/schedule.ts" "$T/out"'
  rm -f "$S/b/team2_pii_"*
  rc=$(run pii team2)
  check "pii：記録が無ければ終了コード 3" '[ "$rc" = 3 ]'
  touch "$S/flag-denied-cp"
  rc=$(run pii team1)
  check "pii：写せなければ終了コード 1（読めない）" '[ "$rc" = 1 ] && grep -q "読めない: .*AccessDenied" "$T/err"'
  rm -f "$S/flag-denied-cp"
  rc=$(run watch-snapshot teamX)
  check "知らない環境は止める" '[ "$rc" = 2 ]'

  # waste-times（12/12）：見張りの <環境>/waste.json をそのまま出す・無ければ 3・読めなければ 1
  rm -f "$S"/flag-*
  printf '{"version":1,"env":"team1","allRemovedAt":null}' > "$S/b/team1_waste.json"
  rc=$(run waste-times team1)
  check "waste-times：中身をそのまま出す（終了コード 0）" '[ "$rc" = 0 ] && grep -q "\"env\":\"team1\"" "$T/out" && grep -q "^s3 cp s3://travel-pulse-watch-481116707014/team1/waste.json -" "$S/calls"'
  rc=$(run waste-times team2)
  check "waste-times：記録が無ければ終了コード 3" '[ "$rc" = 3 ]'
  touch "$S/flag-nologin"; rc=$(run waste-times team1); rm -f "$S/flag-nologin"
  check "waste-times：ログイン切れは終了コード 1（記録なしにしない）" '[ "$rc" = 1 ]'

  # waste（GPT 3回目①）：番号を渡さなければ1行（札の数）だけ。番号を渡すと2行目「ids …」＝番号で今もある数（番号はフィルタで渡す）
  echo 1 > "$S/tag-addresses"; echo 1 > "$S/id-volumes"; : > "$S/calls"
  rc=$(run waste team1)
  check "waste：番号なしは札の数の1行だけ" '[ "$rc" = 0 ] && [ "$(cat "$T/out")" = "1 0 0" ] && ! grep -q "volume-id" "$S/calls"'
  rc=$(run waste team1 eipalloc-0a1 vol-0b2,vol-0b3 -)
  check "waste：番号を渡すと2行目に番号で数えた数（無い種類「-」は読まない）" '[ "$rc" = 0 ] && [ "$(sed -n 2p "$T/out")" = "ids 0 1 0" ] && grep -q "Name=volume-id,Values=vol-0b2,vol-0b3" "$S/calls" && grep -q "Name=allocation-id,Values=eipalloc-0a1" "$S/calls" && ! grep -q "snapshot-id" "$S/calls"'
  rc=$(run waste team1 'eipalloc-1;rm' - -)
  check "waste：番号の形が違えば読まずに止める（終了コード 2）" '[ "$rc" = 2 ]'
  # queue（GPT 3回目②）：「処理のキュー DLQ」の2つ（見える＋処理中＋遅延）
  rc=$(run queue team1)
  check "queue：処理のキューと DLQ の数を1行で" '[ "$rc" = 0 ] && [ "$(cat "$T/out")" = "2 5" ] && grep -q "queue-name tp-team1-events-dlq" "$S/calls"'
  echo "watch-snapshot: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
