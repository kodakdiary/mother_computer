#!/usr/bin/env bash
# ops/sale-window.sh の検査：偽物の AWS（このファイルの中の fake_aws）で、使い方の誤り・見るだけ・変える・ロック・失敗の扱いを確かめる。本物の AWS には触らない
# DB の処理（ops/sale-window/sale-db.cjs）そのものは ops/test/time-sale.test.ts が本物の Postgres で確かめる
# 使い方: bash ops/test/sale-window-test.sh   （終了コード 0＝全部 OK）
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d)
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"
  trap 'rm -rf "$T"' EXIT
  mkdir -p "$T/repo/ops/sale-window" "$T/repo/ops/lib"
  cp "$ROOT/ops/sale-window.sh" "$T/repo/ops/"; cp "$ROOT/ops/sale-window/sale-db.cjs" "$T/repo/ops/sale-window/"
  cp "$ROOT/ops/lib/envmap.sh" "$ROOT/ops/lib/envlock.sh" "$ROOT/ops/lib/onetask.sh" "$T/repo/ops/lib/"
  single_envs "$ROOT/ops/envs.conf" > "$T/repo/ops/envs.conf"
  local S=$T/state; mkdir -p "$S"
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__STATE__
echo "[${AWS_PROFILE:--}] $*" >> "$S/calls"
has() { [ -f "$S/flag-$1" ]; }
case "$1 $2" in
  "sts get-caller-identity") if [ -n "${AWS_PROFILE:-}" ] && [ -f "$S/acct-$AWS_PROFILE" ]; then printf '%s\r\n' "$(cat "$S/acct-$AWS_PROFILE")"; else printf '481116707014\r\n'; fi ;;
  "account get-account-information") printf 'mc-techcon-2026-%s\r\n' "${AWS_PROFILE#tp-}" ;;
  "ecs describe-services")
    case "$*" in
      *status*) has down && echo INACTIVE || echo ACTIVE ;;
      *taskDefinition*) echo "arn:aws:ecs:td/tp-team1-api:7" ;;
      *networkConfiguration*) echo '{"awsvpcConfiguration":{}}' ;;
    esac ;;
  "ecs run-task")
    # 上書きの中身（環境変数の名前と値）を残す。コードの本文は大きいので node で取り出す
    ov=$(printf '%s\n' "$@" | awk 'f{print;exit} /^--overrides$/{f=1}')
    node -e 'const a=JSON.parse(process.argv[1]).containerOverrides,o=a[0];console.log(o.environment.map(e=>e.name+"="+e.value).join(" "));console.error(o.command[0]+" "+o.command[1])' "$ov" > "$S/env" 2> "$S/cmd"
    node -e 'for(const c of JSON.parse(process.argv[1]).containerOverrides)console.log(c.name+":"+(c.command||[]).map(x=>x.length>80?"<code>":x).join(" "))' "$ov" > "$S/ov"
    echo "arn:aws:ecs:task/tp-team1/t1" ;;
  "ecs describe-task-definition")
    # 課題の仕掛け：relay＝DB の遅れの中継（アプリの DB_HOST は 127.0.0.1・証明書の設定なし）、agent＝CPU を取る同居コンテナ、relaybroken＝中継の設定が欠けている
    api='{"name":"api","environment":[{"name":"DB_HOST","value":"tp-team1-db.abc.rds.amazonaws.com"},{"name":"DB_PORT","value":"5432"},{"name":"DB_SSL_ROOT_CERT","value":"/app/rds-ca.pem"}]}'
    has relay && api='{"name":"api","environment":[{"name":"DB_HOST","value":"127.0.0.1"},{"name":"DB_PORT","value":"15432"}]}'
    px='{"name":"proxy","environment":[{"name":"PG_LISTEN","value":"15432"},{"name":"PG_HOST","value":"tp-team1-db.abc.rds.amazonaws.com"},{"name":"PG_PORT","value":"5432"},{"name":"PG_DELAY_MS","value":"300"},{"name":"PG_CA","value":"/app/rds-ca.pem"}]}'
    has relaybroken && px='{"name":"proxy","environment":[{"name":"PG_LISTEN","value":"15432"}]}'
    out="[$api"; { has relay || has relaybroken; } && out="$out,$px"; has agent && out="$out,{\"name\":\"agent\",\"command\":[\"node\",\"-e\",\"for(;;){}\"]}"; echo "$out]" ;;
  "ecs wait") has waitfail && exit 255; : ;;
  "ecs stop-task") touch "$S/stopped" ;;
  "ecs describe-tasks")
    # 同居コンテナを先に並べる（並び順ではなく名前で api の終了コードを取るかを見る）。proxyexit＝中継が 137 で止まった（アプリは 0）
    a=0; has dbfail && a=1; has apiexit1 && a=1; p=0; has proxyexit && p=137
    echo "[{\"name\":\"proxy\",\"exitCode\":$p},{\"name\":\"api\",\"exitCode\":$a}]" ;;
  "logs get-log-events")
    if has dbfail; then echo "SALE_ERROR x time_sales の表が無い"; elif has trunc; then
      echo 'SALE_RESULT {"mode":"set","sale":"WINTER-2026","starts":"2026-12-18 10:05","ends":"2026-12-18 10:15","db_now":"2026-12-18 10:00:12","items":[{"code":"DEMO-FL'; elif has leftover; then
      echo 'SALE_RESULT {"mode":"restore","sale":"WINTER-2026","starts":"2026-12-16 21:00","ends":"2026-12-18 00:00","db_now":"2026-12-18 10:30:00","column_type":"timestamp without time zone","items":[{"code":"DEMO-FLASH","stay":"2026-12-24","quota":7,"sold":7,"added":2,"starts":"2026-12-16 21:00","ends":"2026-12-18 00:00"}]}'; else
      echo 'SALE_RESULT {"mode":"x","sale":"WINTER-2026","starts":"2026-12-18 10:05","ends":"2026-12-18 10:15","db_now":"2026-12-18 10:00:12","column_type":"timestamp without time zone","items":[{"code":"DEMO-FLASH","stay":"2026-12-24","quota":5,"sold":5,"starts":"2026-12-18 10:05","ends":"2026-12-18 10:15"}]}'; fi ;;
  *) echo "偽物の aws が知らない呼び出し: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__STATE__#$S#" "$T/aws"; chmod +x "$T/aws"
  fresh() { rm -rf "$S"/* "$T/repo/ops/.out"; }
  run() { AWS_CLI="$T/aws" SALE_LOG_WAIT=0 bash "$T/repo/ops/sale-window.sh" "$@" >"$T/out" 2>&1; echo $?; }
  local ok=0 ng=0 rc
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -8; ng=$((ng+1)); fi; }
  calls() { cat "$S/calls" 2>/dev/null; }

  fresh; rc=$(run team9 --check)
  check "知らない環境名は AWS を呼ばずに止まる" '[ "$rc" = 2 ] && [ -z "$(calls)" ]'
  fresh; rc=$(run team1)
  check "何をするか無しは止まる" '[ "$rc" = 2 ] && [ -z "$(calls)" ]'
  fresh; rc=$(run team1 --start-in=5)
  check "変えるのに --yes が無ければ AWS を呼ばずに止まる" '[ "$rc" = 2 ] && [ -z "$(calls)" ]'
  fresh; rc=$(run team1 --start-in=5 --yes=team2)
  check "--yes の環境名が違えば止まる" '[ "$rc" = 2 ] && [ -z "$(calls)" ]'
  fresh; rc=$(run team1 --start-in=abc --yes=team1)
  check "--start-in が整数でなければ止まる" '[ "$rc" = 2 ] && [ -z "$(calls)" ]'
  fresh; rc=$(run team1 --start-in=5 --length=0 --yes=team1)
  check "--length が0なら止まる" '[ "$rc" = 2 ] && [ -z "$(calls)" ]'
  fresh; rc=$(run master --restore --yes=master)
  check "master は --allow-master なしでは止まる" '[ "$rc" = 2 ] && ! calls | grep -q run-task'
  fresh; rc=$(run team1 --check)
  check "--check は使い捨てタスクを SALE_MODE=check で1つ流し、日本時間の期間と売り切れを出す" '[ "$rc" = 0 ] && grep -q "SALE_MODE=check" "$S/env" && grep -q "2026-12-18 10:05 開始" "$T/out" && grep -q "売り切れ" "$T/out" && [ "$(calls | grep -c run-task)" = 1 ]'
  check "使い捨てタスクのコマンドは node -e（コードは送るが説明の行は送らない）" 'grep -q "^node -e" "$S/cmd"'
  fresh; rc=$(run team1 --start-in=5 --length=15 --quota-add=3 --yes=team1)
  check "変えるときは開始・長さ・足す室数を渡し、記録を残し、ロックを外す" '[ "$rc" = 0 ] && grep -q "SALE_MODE=set SALE_START_MIN=5 SALE_LENGTH_MIN=15 SALE_QUOTA_ADD=3" "$S/env" && [ -s "$T/repo/ops/.out/team1/sale-window.log" ] && [ ! -d "$T/repo/ops/.out/team1/env.lock" ]'
  fresh; rc=$(run team1 --restore --yes=team1)
  check "--restore は SALE_MODE=restore" '[ "$rc" = 0 ] && grep -q "SALE_MODE=restore" "$S/env"'
  fresh; touch "$S/flag-leftover"; rc=$(run team1 --restore --yes=team1)
  check "--restore で足した室数を引ききれなければ、残りと取り消してからやり直す案内を出す" '[ "$rc" = 0 ] && grep -q "引ききれていない" "$T/out" && grep -q "DEMO-FLASH +2" "$T/out"'
  fresh; mkdir -p "$T/repo/ops/.out/team1/env.lock"; echo "1 reset.sh team1 x tok" > "$T/repo/ops/.out/team1/env.lock/owner"; rc=$(run team1 --start-in=5 --yes=team1)
  check "ほかの処理（初期化・採点）がロックを持っていれば、何も変えずに止まり、ロックを消さない" '[ "$rc" = 2 ] && ! calls | grep -q run-task && [ -f "$T/repo/ops/.out/team1/env.lock/owner" ]'
  fresh; mkdir -p "$T/repo/ops/.out/team1/env.lock"; rc=$(run team1 --check)
  check "--check はロックがあっても見られる（何も変えない）" '[ "$rc" = 0 ]'
  fresh; touch "$S/flag-dbfail"; rc=$(run team1 --start-in=5 --yes=team1)
  check "DB の処理が失敗したら 1・理由を出す・ロックを外す" '[ "$rc" = 1 ] && grep -q "time_sales の表が無い" "$T/out" && [ ! -d "$T/repo/ops/.out/team1/env.lock" ]'
  fresh; touch "$S/flag-waitfail"; rc=$(run team1 --start-in=5 --yes=team1)
  check "使い捨てタスクを待ちきれなければ止めて 1" '[ "$rc" = 1 ] && [ -f "$S/stopped" ]'
  fresh; touch "$S/flag-down"; rc=$(run team1 --check)
  check "環境が立っていなければ止まる" '[ "$rc" = 2 ] && ! calls | grep -q run-task'
  fresh; sed 's/^team1 .*/team1 222222222222 ap-northeast-1 tp-team1/' "$T/repo/ops/envs.conf" > "$T/envs.conf"; rc=$(TP_ENVS_CONF="$T/envs.conf" run team1 --start-in=5 --yes=team1)
  check "対応表のアカウントと今いるアカウントが違えば、何もせずに止まる" '[ "$rc" = 2 ] && grep -q "アカウントが違う" "$T/out" && ! calls | grep -q run-task'
  fresh; echo 222222222222 > "$S/acct-tp-team1"; rc=$(TP_ENVS_CONF="$T/envs.conf" run team1 --start-in=5 --yes=team1)
  check "別アカウントの環境は、使い捨てタスクもその環境のプロファイルで呼ぶ" '[ "$rc" = 0 ] && grep -q "^\[tp-team1\] ecs run-task" "$S/calls" && ! grep -v "^\[tp-team1\]" "$S/calls" | grep -q .'
  # 12/10 GPT のレビュー⑫：課題の仕掛け（DB の遅れの中継）が on でも off でも、運営の使い捨てタスクは DB に直に TLS でつなぐ
  fresh; rc=$(run team1 --start-in=5 --yes=team1)
  check "仕掛け off：接続先は上書きしない（タスク定義のまま）・上書きは api だけ" '[ "$rc" = 0 ] && ! grep -q "DB_HOST=" "$S/env" && [ "$(cut -d: -f1 "$S/ov" | tr -d "\r" | paste -sd,)" = api ]'
  fresh; touch "$S/flag-relay" "$S/flag-agent"; rc=$(run team1 --start-in=5 --yes=team1)
  check "仕掛け on（db_delay・cpu_steal）：中継を通さず DB に直に（接続先・ポート・証明書を中継の設定から）・CPU を取る agent は待たせる" '[ "$rc" = 0 ] && grep -q "DB_HOST=tp-team1-db.abc.rds.amazonaws.com DB_PORT=5432 DB_SSL_ROOT_CERT=/app/rds-ca.pem" "$S/env" && grep -q "SALE_MODE=set" "$S/env" && grep -q "^agent:node -e setInterval" "$S/ov" && ! grep -q "for(;;)" "$S/ov"'
  fresh; touch "$S/flag-relay" "$S/flag-relaybroken"; rc=$(run team1 --start-in=5 --yes=team1)
  check "中継がいるのに直の接続先を読めなければ、タスクを起動せずに止まる" '[ "$rc" = 1 ] && grep -q "直の接続先" "$T/out" && ! calls | grep -q run-task && [ ! -d "$T/repo/ops/.out/team1/env.lock" ]'
  fresh; touch "$S/flag-relay" "$S/flag-proxyexit"; rc=$(run team1 --start-in=5 --yes=team1)
  check "終了コードは名前で api のものを取る（先に並ぶ中継が 137 でも、api が 0 なら成功）" '[ "$rc" = 0 ]'
  fresh; touch "$S/flag-relay" "$S/flag-apiexit1"; rc=$(run team1 --check)
  check "api が 1 で終わったら、ログに結果があっても失敗（先に並ぶ中継の 0 を拾わない）" '[ "$rc" = 1 ] && grep -q "終了コード 1" "$T/out"'
  # 12/10 GPT のレビュー⑫：結果の行が途中で切れていたら、成功にしない（変わったか分からない）
  fresh; touch "$S/flag-trunc"; rc=$(run team1 --start-in=5 --quota-add=3 --yes=team1)
  check "結果の JSON が読めなければ 1・「結果不明：--check で確かめてから流し直す」・ロックを外す" '[ "$rc" = 1 ] && grep -q "結果不明：--check で確かめてから流し直す" "$T/out" && ! grep -q "変えた（set）" "$T/out" && [ ! -d "$T/repo/ops/.out/team1/env.lock" ]'
  local size; size=$(grep -v '^[[:space:]]*//' "$ROOT/ops/sale-window/sale-db.cjs" | wc -c)
  check "送るコードが ECS の上書きの上限（8KB）に収まる（今 $size バイト）" '[ "$size" -le 7500 ]'
  # 戻す期間が、アプリの見本データ（seed.ts の TIME_SALE）と同じ
  check "戻す期間が seed.ts の TIME_SALE と同じ" 'grep -q "startsAt: '"'"'2026-12-16 21:00'"'"', endsAt: '"'"'2026-12-18 00:00'"'"'" "$ROOT/app/api/src/seed.ts" && grep -q "DEF_START = '"'"'2026-12-16 21:00+09'"'"', DEF_END = '"'"'2026-12-18 00:00+09'"'"'" "$ROOT/ops/sale-window/sale-db.cjs"'

  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
