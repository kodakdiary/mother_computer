#!/usr/bin/env bash
# ops/reset.sh の検査：偽物の AWS（このファイルの中の fake_aws）で、成功・途中の失敗・やり直しの動きを25通り確かめる。本物の AWS には触らない
# 使い方: bash ops/test/reset-test.sh   （終了コード 0＝全部 OK）
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d)   # trap EXIT から見えるよう local にしない
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"   # 確認済みの一覧（検査用。12/7）
  trap 'rm -rf "$T"' EXIT
  # 写しの中で動かす（ops/.out を本物と混ぜない）
  mkdir -p "$T/repo/ops/reset" "$T/repo/ops/lib"
  cp "$ROOT/ops/reset.sh" "$T/repo/ops/reset.sh"; cp "$ROOT/ops/reset/reset-db.cjs" "$T/repo/ops/reset/"
  cp "$ROOT/ops/lib/envmap.sh" "$ROOT/ops/lib/onetask.sh" "$ROOT/ops/lib/contest-window.sh" "$T/repo/ops/lib/"; cp "$ROOT/ops/lib/envlock.sh" "$T/repo/ops/lib/" 2>/dev/null; (. "$ROOT/ops/test/single-envs.sh"; single_envs "$ROOT/ops/envs.conf" > "$T/repo/ops/envs.conf")   # 環境とアカウントの対応表（P1）
  local S=$T/state; mkdir -p "$S"
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
# 偽物の aws。状態は $S のファイル。挙動はフラグのファイルで変える
S=__STATE__
echo "[${AWS_PROFILE:--}] $*" >> "$S/calls"   # どのプロファイル（＝どのアカウント）で呼ばれたかも残す
has() { [ -f "$S/flag-$1" ]; }
case "$1 $2" in
  # プロファイルごとに違うアカウントを返せる（$S/acct-<プロファイル>）。Windows の aws と同じく行末に \r
  "sts get-caller-identity") if [ -n "${AWS_PROFILE:-}" ] && [ -f "$S/acct-$AWS_PROFILE" ]; then printf '%s\r\n' "$(cat "$S/acct-$AWS_PROFILE")"; else printf '481116707014\r\n'; fi ;;
  "account get-account-information") printf 'mc-techcon-2026-%s\r\n' "${AWS_PROFILE#tp-}" ;;   # アカウント名（プロファイル tp-<名前> の名前。12/7 envmap_check が見る）
  "ecs describe-services")
    svc=$(echo "$*" | grep -oE -- '--services [a-z ]+' | awk '{print $2}')
    q=$(echo "$*" | grep -oE -- "--query [^ ]+" | cut -d' ' -f2)
    case "$q" in
      *status*) echo "ACTIVE ACTIVE" ;;
      *taskDefinition*) echo "arn:aws:ecs:td/tp-team1-api:7" ;;
      *networkConfiguration*) echo '{"awsvpcConfiguration":{}}' ;;
      *desiredCount*) cat "$S/desired-$svc" ;;
      *runningCount*) if has wrongrun && [ "$svc" = api ]; then echo 0; else cat "$S/desired-$svc"; fi ;;
    esac ;;
  "ecs describe-task-definition")
    case "$*" in
      *"containerDefinitions[0].image"*) echo "123.dkr.ecr/travel-pulse/api:a182317" ;;
      # コンテナの定義（ops/lib/onetask.sh）。relay＝課題の仕掛け db_delay が on（アプリは 127.0.0.1 の中継へ・証明書の設定なし）
      *) if has relay; then echo '[{"name":"api","environment":[{"name":"DB_HOST","value":"127.0.0.1"},{"name":"DB_PORT","value":"15432"}]},{"name":"proxy","environment":[{"name":"PG_HOST","value":"tp-team1-db.abc.rds.amazonaws.com"},{"name":"PG_PORT","value":"5432"},{"name":"PG_CA","value":"/app/rds-ca.pem"}]}]'
         else echo '[{"name":"api","environment":[{"name":"DB_HOST","value":"tp-team1-db.abc.rds.amazonaws.com"},{"name":"DB_PORT","value":"5432"},{"name":"DB_SSL_ROOT_CERT","value":"/app/rds-ca.pem"}]}]'; fi ;;
    esac ;;
  "application-autoscaling describe-scalable-targets")
    if echo "$*" | grep -q MinCapacity; then cat "$S/min"; else cat "$S/max"; fi ;;
  "application-autoscaling register-scalable-target")
    min=$(echo "$*" | grep -oE -- '--min-capacity [0-9]+' | awk '{print $2}'); max=$(echo "$*" | grep -oE -- '--max-capacity [0-9]+' | awk '{print $2}')
    echo "$min" > "$S/min"; echo "$max" > "$S/max" ;;
  "ecs update-service")
    svc=$(echo "$*" | grep -oE -- '--service [a-z]+' | awk '{print $2}'); n=$(echo "$*" | grep -oE -- '--desired-count [0-9]+' | awk '{print $2}')
    if has restorefail && [ "$n" != 0 ] && [ "$svc" = api ]; then exit 1; fi
    echo "$n" > "$S/desired-$svc" ;;
  "ecs wait")
    if [ "$3" = tasks-stopped ]; then
      case "$*" in
        *svc-*) if has svcstuck; then exit 255; fi ;;
        *) tid=$(echo "$*" | grep -oE -- "--tasks [^ ]+" | awk '{print $2}'); if has waitfail; then if has stuckstop || [ ! -f "$S/stopreq-$tid" ]; then exit 255; fi; fi ;;
      esac
    fi ;;
  "ecs list-tasks")
    has listfail && exit 1
    svc=$(echo "$*" | grep -oE -- '--service-name [a-z]+' | awk '{print $2}')
    [ "$(cat "$S/desired-$svc")" -gt 0 ] && echo "arn:aws:ecs:task/tp-team1/svc-${svc}1" || echo None ;;
  "ecs run-task")
    n=$(($(cat "$S/tasks" 2>/dev/null || echo 0) + 1)); echo $n > "$S/tasks"
    kind=$(echo "$*" | grep -oE -- '--started-by reset-[a-z]+' | sed 's/.*reset-//'); echo "$kind" > "$S/task-$n"
    ov=$(printf '%s\n' "$@" | awk 'f{print;exit} /^--overrides$/{f=1}')
    ef=env; case "$kind" in seed|wclear) ef=wenv ;; esac   # 見張りのタスク（B0 の種・届け物の記録の消去）は別の名前に（DB のタスクの検査に混ぜない）
    node -e 'const o=JSON.parse(process.argv[1]).containerOverrides[0];console.log(o.environment.map(e=>e.name+"="+e.value).join(" "))' "$ov" > "$S/$ef-$n"
    echo "arn:aws:ecs:task/tp-team1/t$n" ;;
  "ecs describe-tasks")
    if echo "$*" | grep -q "tasks\[0\].lastStatus"; then if has stuckstop; then echo RUNNING; else echo STOPPED; fi; exit 0; fi
    if echo "$*" | grep -q lastStatus; then has svcstuck && echo "svc-api1"; exit 0; fi
    id=$(echo "$*" | grep -oE -- '--tasks t[0-9]+' | sed 's/.*t//'); kind=$(cat "$S/task-$id")
    # 開始の便（B0）を入れる見張りのタスク（コンテナは watch だけ）
    if [ "$kind" = seed ]; then a=0; has seedfail && a=1; echo "[{\"name\":\"watch\",\"exitCode\":$a}]"; exit 0; fi
    if [ "$kind" = wclear ]; then a=0; has clearfail && a=1; echo "[{\"name\":\"watch\",\"exitCode\":$a}]"; exit 0; fi
    # 同居コンテナ（中継）を先に並べる：並び順ではなく名前で api の終了コードを取るかを見る（中継は止められて 137）
    a=0; [ "$kind" = reset ] && has dbfail && a=1
    echo "[{\"name\":\"proxy\",\"exitCode\":137},{\"name\":\"api\",\"exitCode\":$a}]" ;;
  "ecs stop-task") echo stopped >> "$S/stopped"; tid=$(echo "$*" | grep -oE -- "--task [^ ]+" | awk '{print $2}'); touch "$S/stopreq-$tid" ;;
  "logs get-log-events")
    if echo "$*" | grep -q 'watch/watch/t'; then
      id=$(echo "$*" | grep -oE 'watch/watch/t[0-9]+' | sed 's/.*t//')
      if [ "$(cat "$S/task-$id")" = wclear ]; then
        if has clearfail; then echo "CLEAR_DELIVERY_ERROR AccessDenied"; else echo 'CLEAR_DELIVERY_RESULT {"env":"team1","cleared":58}'; fi; exit 0
      fi
      if has seedfail; then echo "SEED_B0_ERROR relation inquiries does not exist"; else echo 'SEED_B0_RESULT {"env":"team1","inserted":54,"existing":0,"rows":54}'; fi; exit 0
    fi
    id=$(echo "$*" | grep -oE 'api/api/t[0-9]+' | sed 's/.*t//'); kind=$(cat "$S/task-$id")
    if [ "$kind" = reset ] && has dbfail; then echo "RESET_ERROR x"; exit 0; fi
    if [ "$kind" = reset ]; then cat "$S/result-reset"; else
      if has dirty && [ -f "$S/seen-reset" ]; then cat "$S/result-dirty"; else cat "$S/result-check"; fi; fi
    [ "$kind" = reset ] && touch "$S/seen-reset" ;;
  "sqs get-queue-url") echo "https://sqs/q" ;;
  "sqs purge-queue") has purgefail && { echo "PurgeQueueInProgress" >&2; exit 254; }; : ;;
  "elbv2 describe-load-balancers") echo "tp-team1.elb" ;;
  "scheduler get-schedule") has schednone && { echo "An error occurred (ResourceNotFoundException) when calling the GetSchedule operation" >&2; exit 254; }
    has schedfail && { echo "An error occurred (AccessDeniedException)" >&2; exit 254; }
    echo '{"awsvpcConfiguration":{"Subnets":["subnet-1"],"SecurityGroups":["sg-w"],"AssignPublicIp":"DISABLED"}}' ;;
  *) echo "偽物の aws が知らない呼び出し: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__STATE__#$S#" "$T/aws"; chmod +x "$T/aws"
  printf '#!/usr/bin/env bash\n[ -f %s/flag-health ] && { printf 503; exit 0; }; printf 200\n' "$S" > "$T/curl"; chmod +x "$T/curl"
  local CLEAN='{"hotels":24,"room_types":84,"inventory_rows":100,"booked":0,"inventory_total":1,"inventory_price":1,"campaigns":3,"campaign_sold":0,"reservations":0,"payments":0,"outbox":0,"daily_sales":0,"processed_events":0,"reviews":0,"inquiries":0,"hotel_names":"x","operators":10,"hotels_without_operator":0,"exp_operators":10,"exp_hotels":24,"operator_mismatch":0'
  reset_state() { rm -f "$S"/*; echo 1 > "$S/min"; echo 4 > "$S/max"; echo 1 > "$S/desired-api"; echo 1 > "$S/desired-worker"
    echo "RESET_RESULT $CLEAN}" > "$S/result-check"; echo "RESET_RESULT $CLEAN,\"atomic\":true}" > "$S/result-reset"
    rm -rf "$T/repo/ops/.out"; }
  run() { AWS_CLI="$T/aws" RESET_CURL="$T/curl" RESET_WAIT=0 RESET_PURGE_WAIT=0 RESET_LOG_WAIT=0 RESET_POLL=0 bash "$T/repo/ops/reset.sh" "$@" >"$T/out" 2>&1; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -8; ng=$((ng+1)); fi; }
  st() { awk '{print $1}' "$T/repo/ops/.out/team1/reset.status" 2>/dev/null; }   # 記録は「OK|INCOMPLETE 環境 版 実行ID 時刻 アカウントID リージョン」

  reset_state; rc=$(run master --yes=master)
  check "master は --allow-master なしでは止まる" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ] || ! grep -q register "$S/calls"'
  reset_state; rc=$(run team1 --yes=team2)
  check "環境名の不一致で止まる" '[ "$rc" = 2 ]'
  reset_state; rc=$(run team1 --yes=team1)
  check "正常なら合格・status=OK・元の台数に戻る・保存した元の値を消す" '[ "$rc" = 0 ] && [ "$(st)" = OK ] && [ "$(cat $S/min) $(cat $S/max) $(cat $S/desired-api) $(cat $S/desired-worker)" = "1 4 1 1" ] && [ ! -f "$T/repo/ops/.out/team1/reset.orig" ]'
  reset_state; touch "$S/flag-dbfail"; rc=$(run team1 --yes=team1)
  check "DB の初期化に失敗したら不合格・INCOMPLETE・台数は0のまま（空の DB で動かさない）・元の値を残す" '[ "$rc" = 1 ] && [ "$(st)" = INCOMPLETE ] && [ "$(cat $S/desired-api)" = 0 ] && [ -f "$T/repo/ops/.out/team1/reset.orig" ]'
  rm -f "$S/flag-dbfail"; rc=$(run team1 --yes=team1)
  check "前回の途中失敗の後にもう一度流すと、保存した元の台数（0ではなく）に戻して合格" '[ "$rc" = 0 ] && [ "$(st)" = OK ] && [ "$(cat $S/min) $(cat $S/max) $(cat $S/desired-api)" = "1 4 1" ]'
  reset_state; echo 0 > "$S/min"; echo 0 > "$S/max"; echo 0 > "$S/desired-api"; rc=$(run team1 --yes=team1)
  check "元の値の記録が無く今が0台なら、何も変えずに止まる" '[ "$rc" = 2 ] && ! grep -q "update-service" "$S/calls"'
  reset_state; touch "$S/flag-waitfail"; rc=$(run team1 --yes=team1)
  check "使い捨てタスクを待ちきれなければ、そのタスクを止める" '[ "$rc" = 1 ] && [ -f "$S/stopped" ] && [ "$(st)" = INCOMPLETE ]'
  out_dir="$T/repo/ops/.out/team1"
  reset_state; touch "$S/flag-dbfail"; rc=$(run team1 --yes=team1); rm -f "$S/flag-dbfail"; touch "$S/flag-purgefail"; echo 1 > "$S/desired-api"; echo 1 > "$S/desired-worker"; rc=$(run team1 --yes=team1)
  check "DB の失敗の後、やり直しが DB より前（キュー）で失敗しても、DB が危ない印が残り API・worker は0台のまま" '[ "$rc" = 1 ] && [ -f "$out_dir/reset.unsafe" ] && [ "$(cat $S/desired-api) $(cat $S/desired-worker)" = "0 0" ]'
  reset_state; touch "$S/flag-svcstuck"; rc=$(run team1 --yes=team1)
  check "API・worker のタスクが STOPPED にならなければ不合格（キューも DB も触らない）" '[ "$rc" = 1 ] && grep -q "止まりきらない" "$T/out" && ! grep -q purge-queue "$S/calls"'
  reset_state; touch "$S/flag-waitfail" "$S/flag-stuckstop"; rc=$(run team1 --yes=team1)
  check "使い捨てタスクが止まったと確かめられなければ、DB を危ない状態として残し0台のまま" '[ "$rc" = 1 ] && [ -f "$out_dir/reset.unsafe" ] && [ "$(cat $S/desired-api)" = 0 ]'
  reset_state; touch "$S/flag-restorefail"; rc=$(run team1 --yes=team1)
  check "台数を戻せなければ不合格・手で戻すコマンドを出す" '[ "$rc" = 1 ] && grep -q "手で戻す" "$T/out" && [ "$(st)" = INCOMPLETE ]'
  reset_state; touch "$S/flag-health"; rc=$(run team1 --yes=team1)
  check "入口が 200 でなければ不合格・台数を戻した後でも API・worker を0台に戻す" '[ "$rc" = 1 ] && grep -q "health が 503" "$T/out" && [ "$(cat $S/desired-api) $(cat $S/desired-worker)" = "0 0" ]'
  reset_state; touch "$S/flag-wrongrun"; rc=$(run team1 --yes=team1)
  check "動いている台数が元と違えば不合格" '[ "$rc" = 1 ] && grep -q "動いている台数" "$T/out"'
  reset_state; touch "$S/flag-purgefail"; rc=$(run team1 --yes=team1)
  check "キューを空にできなければ不合格・台数は戻す・AWS の理由を出す" '[ "$rc" = 1 ] && [ "$(cat $S/desired-api)" = 1 ] && grep -q PurgeQueueInProgress "$T/out"'
  reset_state; echo "RESET_RESULT ${CLEAN/\"operator_mismatch\":0/\"operator_mismatch\":2}}" > "$S/result-check"; echo "RESET_RESULT ${CLEAN/\"operator_mismatch\":0/\"operator_mismatch\":2},\"atomic\":true}" > "$S/result-reset"; rc=$(run team1 --yes=team1)
  check "施設の持ち主が見本と違えば不合格" '[ "$rc" = 1 ] && grep -q "持ち主が見本と違う" "$T/out"'
  reset_state; OLD='{"hotels":24,"room_types":84,"inventory_rows":100,"booked":0,"inventory_total":1,"inventory_price":1,"campaigns":3,"campaign_sold":0,"reservations":0,"payments":0,"outbox":0,"daily_sales":0,"processed_events":0,"reviews":0,"inquiries":0,"hotel_names":"x","operators":0,"hotels_without_operator":24,"exp_operators":0,"exp_hotels":null'
  echo "RESET_RESULT $OLD}" > "$S/result-check"; echo "RESET_RESULT $OLD,\"atomic\":false}" > "$S/result-reset"; rc=$(run team1 --yes=team1)
  check "前の版に戻した DB（事業者の表は残るが見本は事業者0）でも合格" '[ "$rc" = 0 ] && [ "$(st)" = OK ]'
  # 口コミの見本（12/9）：予約・口コミが見本の件数（exp_*）と同じなら合格、1件でも違えば不合格
  SEEDED=${CLEAN/\"reservations\":0/\"reservations\":2000}; SEEDED=${SEEDED/\"reviews\":0/\"reviews\":2000}; SEEDED="$SEEDED,\"exp_reviews\":2000,\"exp_reservations\":2000"
  reset_state; echo "RESET_RESULT $SEEDED}" > "$S/result-check"; echo "RESET_RESULT $SEEDED,\"atomic\":true}" > "$S/result-reset"; rc=$(run team1 --yes=team1)
  check "口コミの見本の予約・口コミ（見本の件数と同じ）なら合格" '[ "$rc" = 0 ] && [ "$(st)" = OK ]'
  reset_state; BAD=${SEEDED/\"reviews\":2000/\"reviews\":1999}; echo "RESET_RESULT $BAD}" > "$S/result-check"; echo "RESET_RESULT $BAD,\"atomic\":true}" > "$S/result-reset"; rc=$(run team1 --yes=team1)
  check "口コミが見本の件数と違えば不合格" '[ "$rc" = 1 ] && grep -q "reviews=1999（見本は 2000）" "$T/out"'
  reset_state; BAD=${SEEDED/\"payments\":0/\"payments\":1}; echo "RESET_RESULT $BAD}" > "$S/result-check"; echo "RESET_RESULT $BAD,\"atomic\":true}" > "$S/result-reset"; rc=$(run team1 --yes=team1)
  check "見本の版でも決済が残っていれば不合格" '[ "$rc" = 1 ] && grep -q "payments=1" "$T/out"'
  reset_state; touch "$S/flag-dirty"; echo "RESET_RESULT ${CLEAN/\"reservations\":0/\"reservations\":3}}" > "$S/result-dirty"; rc=$(run team1 --yes=team1)
  check "再開後に予約が入っていたら不合格（直後と後で違う）・API・worker を0台に戻す" '[ "$rc" = 1 ] && grep -q "reservations=3" "$T/out" && [ "$(cat $S/desired-api) $(cat $S/desired-worker)" = "0 0" ]'
  reset_state; touch "$S/flag-waitfail" "$S/flag-stuckstop"; rc=$(run team1 --yes=team1); rm -f "$S/flag-waitfail"; : > "$S/calls"; rc=$(run team1 --yes=team1)
  check "前回の DB のタスクが止まったと確かめられなければ、やり直しは何もせずに止まる" '[ "$rc" = 2 ] && grep -q "前回の DB のタスク" "$T/out" && ! grep -q purge-queue "$S/calls" && ! grep -q "run-task" "$S/calls"'
  rm -f "$S/flag-stuckstop"; rc=$(run team1 --yes=team1)
  check "前回の DB のタスクが止まったと確かめられたら、やり直して合格" '[ "$rc" = 0 ] && [ "$(st)" = OK ] && [ ! -f "$out_dir/reset.dbtask" ]'
  reset_state; touch "$S/flag-listfail"; rc=$(run team1 --yes=team1)
  check "タスクの一覧を読めなければ、キューにも DB にも進まない" '[ "$rc" = 1 ] && ! grep -q purge-queue "$S/calls" && ! grep -q "started-by reset-reset" "$S/calls"'
  reset_state; rc=$(run team1 --yes=team1)
  check "合格の記録に、環境・配備中の版・実行 ID・アカウント・リージョンが入る" '[ "$rc" = 0 ] && awk "{exit !(\$1==\"OK\" && \$2==\"team1\" && \$3==\"a182317\" && \$4 ~ /^[0-9]{14}-[0-9]+$/ && \$6==\"481116707014\" && \$7==\"ap-northeast-1\" && NF==7)}" "$out_dir/reset.status"'
  # 環境とアカウントの対応表（docs/plan-accounts.md P1）：team1 が別アカウントの表なのに運営アカウントにいたら、何も触らずに止まる
  reset_state; sed 's/^team1 .*/team1 222222222222 ap-northeast-1 tp-team1/' "$T/repo/ops/envs.conf" > "$T/envs.conf"; rc=$(TP_ENVS_CONF="$T/envs.conf" run team1 --yes=team1)
  check "対応表のアカウントと今いるアカウントが違えば、台数にも DB にも触らずに止まる" '[ "$rc" = 2 ] && grep -q "アカウントが違う" "$T/out" && ! grep -q "update-service" "$S/calls" && ! grep -q "run-task" "$S/calls"'
  # 正しいアカウントに入っていれば、確かめた後の操作（台数・使い捨てタスク）も全部そのプロファイルで呼ぶ（確かめる経路と操作する経路が同じアカウント）
  reset_state; echo 222222222222 > "$S/acct-tp-team1"; rc=$(TP_ENVS_CONF="$T/envs.conf" run team1 --yes=team1)
  check "別アカウントの環境は、台数の変更・使い捨てタスクも環境のプロファイルで呼び、記録にそのアカウントを残す" '[ "$rc" = 0 ] && grep -q "^\[tp-team1\] ecs update-service" "$S/calls" && grep -q "^\[tp-team1\] ecs run-task" "$S/calls" && ! grep -v "^\[tp-team1\]" "$S/calls" | grep -q . && awk "{exit !(\$6==\"222222222222\")}" "$out_dir/reset.status"'
  # 前のアカウント（単一アカウント案）で途中で止まった記録が残ったまま、同じ team1 を別アカウントに切り替えた
  reset_state; mkdir -p "$out_dir"; echo "api 1 1 4 1" > "$out_dir/reset.orig"; echo 222222222222 > "$S/acct-tp-team1"; rc=$(TP_ENVS_CONF="$T/envs.conf" run team1 --yes=team1)
  check "前のアカウントの途中の記録（印なし＝単一アカウント案）が残っていれば、AWS に聞く前に止まる" '[ "$rc" = 2 ] && grep -q "別のアカウント（481116707014）のもの" "$T/out" && [ ! -f "$S/calls" ]'
  reset_state; mkdir -p "$out_dir"; touch "$out_dir/reset.unsafe"; echo 333333333333 > "$out_dir/reset.account"; echo 222222222222 > "$S/acct-tp-team1"; rc=$(TP_ENVS_CONF="$T/envs.conf" run team1 --yes=team1)
  check "別のチーム別アカウントの途中の記録（DB が危ない印）でも止まる" '[ "$rc" = 2 ] && grep -q "別のアカウント（333333333333）" "$T/out" && [ ! -f "$S/calls" ]'
  reset_state; rc=$(run team1 --yes=team1)
  check "途中の記録が無ければ、記録したアカウントの印を残して合格（今の環境の流れは変わらない）" '[ "$rc" = 0 ] && [ "$(cat "$out_dir/reset.account")" = 481116707014 ]'
  reset_state; printf 'ops 481116707014 ap-northeast-1 -\n' > "$T/envs.conf"; rc=$(TP_ENVS_CONF="$T/envs.conf" run team1 --yes=team1)
  check "対応表が壊れていれば AWS を呼ばずに止まる" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ]'
  # 12/9 GPT の再レビュー⑪：初期化・採点・掲載施設向け画面の確認は、同じロック（ops/.out/<環境>/env.lock）を取る
  reset_state; mkdir -p "$T/repo/ops/.out/team1/env.lock"; echo "4242 partner-check.mjs team1 2026-12-09T05:00:00Z tok" > "$T/repo/ops/.out/team1/env.lock/owner"; echo "DIRTY team1 partner-check x" > "$T/repo/ops/.out/team1/reset.status"; rc=$(run team1 --yes=team1)
  check "掲載施設向け画面の確認が動いている間（env.lock）は、何も変えずに止まる（持ち主を出す・記録は DIRTY のまま・台数も DB も変えない）" '[ "$rc" = 2 ] && grep -q "ほかの処理が使っている" "$T/out" && grep -q "partner-check.mjs" "$T/out" && grep -q "^DIRTY" "$T/repo/ops/.out/team1/reset.status" && ! grep -qE "update-service|run-task|register-scalable-target" "$S/calls" 2>/dev/null && [ -f "$T/repo/ops/.out/team1/env.lock/owner" ]'
  rm -rf "$T/repo/ops/.out/team1/env.lock"
  reset_state; rc=$(run team1 --yes=team1)
  check "合格したらロックを外す（次の採点・確認を止めない）" '[ "$rc" = 0 ] && [ ! -e "$T/repo/ops/.out/team1/env.lock" ]'
  # 12/10 GPT のレビュー⑫：課題の仕掛け（DB の遅れの中継）の on・off どちらでも、使い捨てタスクは DB に直に TLS でつなぐ。終了コードは名前で api のもの
  reset_state; rc=$(run team1 --yes=team1)
  check "仕掛け off：接続先は上書きしない（中継の 137 が先に並んでも api の 0 で合格）" '[ "$rc" = 0 ] && ! grep -q "DB_HOST=" "$S"/env-* && grep -q "RESET_MODE=reset" "$S"/env-*'
  reset_state; touch "$S/flag-relay"; rc=$(run team1 --yes=team1)
  check "仕掛け on（db_delay）：check も reset も中継を通さず DB に直に（接続先・ポート・証明書）で合格" '[ "$rc" = 0 ] && [ "$(grep -l "DB_HOST=tp-team1-db.abc.rds.amazonaws.com DB_PORT=5432 DB_SSL_ROOT_CERT=/app/rds-ca.pem" "$S"/env-* | wc -l)" = "$(ls "$S"/env-* | wc -l)" ] && [ "$(ls "$S"/env-* | wc -l)" -ge 3 ]'
  # X11（12/10 決定）：大会の期間（12/14 0:00 日本時間〜採点が確定した印）は 全6組の消す初期化を止める。--check は止めない
  local IN=1797200000 BEFORE=1797170000 MARK="$T/repo/ops/.out/score/FINAL-CONFIRMED"
  reset_state; rc=$(CONTEST_NOW=$IN run team1 --yes=team1)
  check "大会中の team1 の初期化は、AWS に聞く前に止まる（理由と例外の付け方を出す）" '[ "$rc" = 2 ] && grep -q "大会の環境です" "$T/out" && grep -q -- "--during-contest=team1" "$T/out" && [ ! -f "$S/calls" ]'
  reset_state; rc=$(CONTEST_NOW=$IN run team5 --yes=team5)
  check "大会中の team5 も止まる" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ]'
  reset_state; rc=$(CONTEST_NOW=$BEFORE run team1 --yes=team1)
  check "大会の前（12/13 23:xx）は止めない" '[ "$rc" = 0 ] && [ "$(st)" = OK ]'
  reset_state; rc=$(CONTEST_NOW=$IN run team1 --check)
  check "大会中でも数えるだけ（--check）は流せる" '[ "$rc" = 0 ] && ! grep -q "大会の環境です" "$T/out"'
  reset_state; rc=$(CONTEST_NOW=$IN run team6 --yes=team6)
  check "参考組も大会中の初期化を拒否" '[ "$rc" = 2 ] && grep -q "大会の環境です" "$T/out" && [ ! -s "$S/calls" ]'
  reset_state; rc=$(CONTEST_NOW=$IN run team1 --yes=team1 --during-contest=team2)
  check "例外の印の環境名が違えば止まる" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ]'
  reset_state; rc=$(CONTEST_NOW=$IN run team1 --yes=team1 --during-contest=team1)
  check "例外の印（--during-contest=team1）があれば、注意を出して流す" '[ "$rc" = 0 ] && grep -q "大会中の team1 を初期化します" "$T/out" && [ "$(st)" = OK ]'
  reset_state; mkdir -p "$(dirname "$MARK")"; echo "確定 20261218-0030 小鷹 $((IN + 100))" > "$MARK"; rc=$(CONTEST_NOW=$((IN + 200)) run team1 --yes=team1)
  check "採点が確定した印の後は止めない（終わりは時刻でなく印）" '[ "$rc" = 0 ] && [ "$(st)" = OK ]'
  reset_state; mkdir -p "$(dirname "$MARK")"; echo "確定 20261213-2300 予行 $BEFORE" > "$MARK"; rc=$(CONTEST_NOW=$IN run team1 --yes=team1)
  check "大会の前（予行）に置いた確定の印では開かない" '[ "$rc" = 2 ] && grep -q "大会の環境です" "$T/out"'
  reset_state; mkdir -p "$(dirname "$MARK")"; echo "仮 x y $((IN + 1))" > "$MARK"; rc=$(CONTEST_NOW=$((IN + 5)) run team1 --yes=team1)
  check "形の違う印では開かない" '[ "$rc" = 2 ]'
  # 12/10 開始の便（B0）：--seed-b0 は合格の後に見張りのタスク（WATCH_MODE=seed-b0）で入れる。--seed-b0-only は ⑧ だけ。失敗は止まる（DB は見本のまま＝OK）
  reset_state; rc=$(run team1 --yes=team1)
  check "--seed-b0 を付けなければ B0 は入れない。届け物の記録の消去（WATCH_MODE=reset-clear）は合格の後に毎回" '[ "$rc" = 0 ] && ! grep -q "started-by reset-seed" "$S/calls" && grep -q "WATCH_MODE=reset-clear" "$S"/wenv-* && grep -q "届け物の記録を消した" "$T/out" && [ "$(grep -n "started-by reset-wclear" "$S/calls" | cut -d: -f1)" -gt "$(grep -n "describe-load-balancers" "$S/calls" | cut -d: -f1)" ]'
  reset_state; rc=$(run team1 --yes=team1 --seed-b0)
  check "--seed-b0：合格の後に記録を消してから、見張りのタスクを WATCH_MODE=seed-b0 で動かし、入れた件数を出す" '[ "$rc" = 0 ] && [ "$(st)" = OK ] && grep -q -- "--cluster tp-team1-ops-watch --task-definition tp-team1-ops-watch" "$S/calls" && grep -q "WATCH_MODE=seed-b0" "$S"/wenv-* && grep -q "subnet-1" "$S/calls" && grep -q "⑧ 開始の便（B0）を入れた" "$T/out" && [ "$(grep -n "started-by reset-seed" "$S/calls" | cut -d: -f1)" -gt "$(grep -n "started-by reset-wclear" "$S/calls" | cut -d: -f1)" ]'
  reset_state; touch "$S/flag-clearfail"; rc=$(run team1 --yes=team1 --seed-b0)
  check "届け物の記録を消せなければ終了コード 1・やり直しの方法を出す・B0 は入れない（status は OK）" '[ "$rc" = 1 ] && [ "$(st)" = OK ] && grep -q "届け物の記録を消せなかった" "$T/out" && grep -q "CLEAR_DELIVERY_ERROR" "$T/out" && ! grep -q "started-by reset-seed" "$S/calls"'
  reset_state; touch "$S/flag-schednone"; rc=$(run team1 --yes=team1)
  check "見張りが立っていない（起動の予定が無い）環境は、記録の消去を飛ばして合格" '[ "$rc" = 0 ] && [ "$(st)" = OK ] && grep -q "見張りが立っていないので" "$T/out" && ! grep -q "started-by reset-wclear" "$S/calls"'
  reset_state; touch "$S/flag-schedfail"; rc=$(run team1 --yes=team1)
  check "起動の予定を読めない（権限など・無いとは分からない）なら飛ばさずに終了コード 1" '[ "$rc" = 1 ] && [ "$(st)" = OK ] && grep -q "届け物の記録を消せなかった" "$T/out"'
  reset_state; touch "$S/flag-seedfail"; rc=$(run team1 --yes=team1 --seed-b0)
  check "--seed-b0 が失敗したら終了コード 1・やり直しの方法を出す・DB は見本のまま（status は OK）" '[ "$rc" = 1 ] && [ "$(st)" = OK ] && grep -q "seed-b0-only" "$T/out" && grep -q "SEED_B0_ERROR" "$T/out"'
  reset_state; rc=$(run team1 --yes=team1 --seed-b0-only)
  check "--seed-b0-only：DB を消さず台数も変えず記録も消さず ⑧ だけ" '[ "$rc" = 0 ] && grep -q "started-by reset-seed" "$S/calls" && ! grep -qE "update-service|purge-queue|started-by reset-reset|started-by reset-wclear" "$S/calls"'
  reset_state; rc=$(run team1 --seed-b0)
  check "--seed-b0 だけ（--yes なし）は止まる" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ]'
  reset_state; rc=$(run master --yes=master --allow-master --seed-b0)
  check "master には B0 を入れない" '[ "$rc" = 2 ] && ! grep -q register "$S/calls" 2>/dev/null'
  reset_state; rc=$(CONTEST_NOW=$IN run team1 --yes=team1 --seed-b0-only)
  check "大会中でも --seed-b0-only（消さない・B0 を足すだけ）は止めない" '[ "$rc" = 0 ] && ! grep -q "大会の環境です" "$T/out" && grep -q "started-by reset-seed" "$S/calls"'
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
