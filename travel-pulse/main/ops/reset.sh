#!/usr/bin/env bash
# 初期化の道具：1つの環境の DB を「見本データだけの状態」に戻す（予約・売上・口コミ・問い合わせ・セール・料金の変更をすべて消す）。
# 採点やリハーサルの後、名前・10社のデータを入れ替えた版を入れた後に使う。**環境の中のデータを消すので、藤原さんか小鷹さんの OK の後だけ**。
#
# 使い方: ops/reset.sh <環境> --yes=<同じ環境名>      （例: ops/reset.sh team1 --yes=team1）
#         ops/reset.sh master --yes=master --allow-master  （master は見本なので、別の旗も要る）
#         ops/reset.sh <環境> --check                  （今の状態を数えるだけ。何も変えない）
#         ops/reset.sh <環境> --yes=<同じ環境名> --seed-b0     （大会前の最後の初期化：合格の後に ⑧ 開始の便〔B0〕を入れる。docs/watch.md 11.）
#         ops/reset.sh <環境> --yes=<同じ環境名> --seed-b0-only（⑧ だけ。B0 を入れ損ねたときのやり直し。何度流しても同じ）
#         ops/reset.sh <環境> --yes=<同じ環境名> --seed-b0 --central-health（任意。⑦の入口確認を固定した運営ECSで1回だけ実施。既定は従来の直通）
# 運営ECSからの予行後処理は docs/after-rehearsal-reset.md を参照。専用の固定入力と保存記録が必要。
# 手動の大会中の止め（X11＝12/10 決定。ops/lib/contest-window.sh）：team1〜6 は 2026-12-14 00:00（日本時間）から、採点が確定した印
#   （ops/score-all.sh confirm）が置かれるまで、消す初期化を止める（--check は流せる）。例外は、いつもの OK に加えて
#   --during-contest=<同じ環境名> を付けたときだけ（大会中だと分かったうえで流す印。消すと苦情・問い合わせ・予定の連絡が届き直し、採点の証拠も消える）
# 手順: ①対象の情報を表示 ②元の台数を ops/.out/<環境>/reset.orig に保存 ③API と worker を0台（自動増減も0）
#       ④キュー（SQS）を空に ⑤DB を消して見本データを入れ直す ⑥台数を元に戻す
#       ⑦直後と3分後に数え、競技のデータが0・直後と同じ・API と worker が元の台数で動いている・入口が 200 を確かめる
# 途中で止まっても（Ctrl-C・ログイン切れ）元の台数は reset.orig に残る。もう一度流せば、保存した元の台数に戻す。
# DB を消し始めてから合格するまでは reset.unsafe を置く。これがある間は、途中で終わっても API・worker を0台のままにする（空の DB で動かさない）
# ⑧（--seed-b0）：見張りのタスク（tp-<環境>-ops-watch。運営のイメージ＝台本を持つ）を WATCH_MODE=seed-b0 で1回動かし、開始の便（台本の B0 の4行と送り手の約50件）を
#       12/14 0:00〜3:00 の時刻で DB に入れ、見張りの記録（S3 の delivery.json）に「入れた」を置く＝見張りは B0 を送らない。全チームで同じ中身・受付番号
# 届け物の記録の消去（チームの環境で合格の後に毎回）：DB を消したので、見張りの記録（delivery.json）の「送達済み」「入れた」も消す（WATCH_MODE=reset-clear）。
#       消さないと、記録は B0 を入れた・台本の行を送ったのに DB には無い＝見張りが届け直さない。見張りが立っていない環境（起動の予定が無い）は飛ばす
# 結果: ops/.out/<環境>/reset.status に OK か INCOMPLETE。INCOMPLETE の環境は採点に進めない。
#       記録の形は「状態 環境 版 実行ID 時刻 アカウントID リージョン」（採点の道具が、環境・版・アカウント・リージョンの一致を確かめる）
# 終了コード: 0＝合格 1＝不合格・途中で失敗 2＝使い方の誤り・前提が違う
# AWS_CLI（既定 aws）を差し替えると偽物の AWS で試せる（ops/test/reset-test.sh）。RESET_WAIT（既定180）＝⑦の待ち秒、RESET_PURGE_WAIT（既定60）
set -uo pipefail

main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  export MSYS_NO_PATHCONV=1
  # 後片付け（trap EXIT）は main が返った後に動くので、そこで使う値は local にしない（12/4 検査で見つけた：local だと後片付けの時に消えていて台数が戻らなかった）
  AWS=${AWS_CLI:-aws}; WAIT=${RESET_WAIT:-180}; PWAIT=${RESET_PURGE_WAIT:-60}
  local E=${1:-}; shift || true
  case "$E" in master|team[1-6]) ;; *) echo "使い方: ops/reset.sh <master|team1〜6> --yes=<同じ環境名> | --check"; return 2 ;; esac
  local mode="" a allow_master=0 seed_b0=0 during="" central_health=0 saw_check=0 saw_seed_only=0
  AFTER=
  unset TP_RESET_NIGHTLY
  for a in "$@"; do
    case "$a" in
      --check) mode=check; saw_check=1 ;;
      --central-health) central_health=1 ;;
      --after-rehearsal=*)
        [ "$a" = "--after-rehearsal=rh-20261214-0000-$E" ] || { echo "予行の実行IDが一致しません"; return 2; }
        AFTER=rh-20261214-0000-$E ;;
      --seed-b0) seed_b0=1 ;;
      --seed-b0-only) seed_b0=2; saw_seed_only=1 ;;
      --allow-master) allow_master=1 ;;
      --during-contest=*) during=${a#--during-contest=}; [ "$during" = "$E" ] || { echo "--during-contest の環境名が一致しない（$E と $during）"; return 2; } ;;
      --yes=*) [ "${a#--yes=}" = "$E" ] || { echo "環境名が一致しない（$E と ${a#--yes=}）。消す相手を取り違えないため止めました"; return 2; }; mode=reset ;;
      *) echo "知らない引数: $a"; return 2 ;;
    esac
  done
  [ -n "$mode" ] || { echo "--yes=$E（消す）か --check（数えるだけ）を付けてください"; return 2; }
  if [ "$seed_b0" != 0 ] && [ "$mode" != reset ]; then echo "--seed-b0・--seed-b0-only は --yes=$E と一緒に"; return 2; fi
  if [ "$seed_b0" != 0 ] && [ "$E" = master ]; then echo "開始の便（B0）はチームの環境だけ（master には見張りの書き込みが無い）"; return 2; fi
  if [ "$mode" = reset ] && [ "$E" = master ] && [ "$allow_master" = 0 ]; then echo "master は正常な見本の環境です。消すなら --allow-master も付けてください"; return 2; fi
  if [ "$central_health" = 1 ] && { [ "$E" = master ] || [ "$saw_check" = 1 ] || [ "$saw_seed_only" = 1 ]; }; then
    echo "--central-health は team1〜6 の初期化時だけ使用できます"; return 2
  fi
  # 大会中の止め（X11）。AWS に聞く前に止める
  # shellcheck source=lib/contest-window.sh
  . "$ROOT/ops/lib/contest-window.sh"
  # --seed-b0-only は消さない（B0 を足すだけ＝見張りの通知「B0 が DB に入っていない」の取り返し）ので止めない
  if [ -n "$AFTER" ]; then
    [[ $# = 4 && $mode = reset && $E = team[1-6] && $seed_b0 = 1 && $central_health = 1 && -z $during ]] ||
      { echo "予行後の実行指定に誤りがあります"; return 2; }
    [[ -n ${ECS_CONTAINER_METADATA_URI_V4:-} && -n ${AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:-} &&
      ${AWS_REGION:-} = ap-northeast-1 && -z ${AWS_ACCESS_KEY_ID:-}${AWS_SECRET_ACCESS_KEY:-}${AWS_SESSION_TOKEN:-} &&
      -z ${AWS_CLI:-}${TP_ENVS_CONF:-}${TP_ACCT_CONFIRMED:-}${CONTEST_NOW:-}${RESET_WAIT:-}${RESET_PURGE_WAIT:-} ]] ||
      { echo "予行後は運営のECSタスクからだけ実行できます"; return 2; }
    umask 077
    . "$ROOT/ops/lib/after-rehearsal.sh" || return 2
  elif [ "$mode" = reset ] && [ "$seed_b0" != 2 ] && contest_official_env "$E" && contest_in_window "$ROOT"; then
    if [ -z "$during" ]; then
      echo "止めました: $E は大会の環境です。$CONTEST_START_TEXT から、採点が確定した印（$(contest_final_mark "$ROOT")。ops/score-all.sh confirm が置く）が置かれるまで、消す初期化はしません。"
      echo "  流すと、問い合わせ・連絡・口コミ・在庫の変更・判定の予約が消え、見張りの連絡や予定の連絡が届き直し、数分 api と worker が止まります（docs/contest-overview.md X11）。"
      echo "  どうしても要るときは、藤原さんか小鷹さんの OK をもらい、--during-contest=$E も付けて流す。数えるだけなら --check"
      return 2
    fi
    echo "注意: 大会中の $E を初期化します（--during-contest。藤原さんか小鷹さんの OK の後だけ）"
  fi
  C=tp-$E; OUT=$ROOT/ops/.out/$E
  if [ -n "$AFTER" ]; then OUT=/ledger/maintenance/2026-12-14/$E; fi
  mkdir -p "$OUT" || return 2
  STATUS=$OUT/reset.status; ORIG=$OUT/reset.orig; LOG=$OUT/reset.log; LOCK=$OUT/env.lock; UNSAFE=$OUT/reset.unsafe; DBTASK=$OUT/reset.dbtask; TASKS=; RUNID=$(date +%Y%m%d%H%M%S)-$RANDOM; IMG=
  say() { echo "$(date +%H:%M:%S) $*" | tee -a "$LOG" >&2; }  # 標準エラーへ（run_db の結果の取り込みに混ざらないように）
  # 環境とアカウントの対応表（ops/envs.conf）。以後の aws は、この環境のアカウント・リージョン・プロファイルで呼ぶ
  # 入っているアカウントが表の値でなければ何もせずに止める（別のアカウントの同じ名前の環境を消さないため。docs/plan-accounts.md P1）
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  ACCT=$(envmap_get "$E" account); REGION=$(envmap_get "$E" region)   # 記録に書く。後片付けでも使うので local にしない
  # 途中の記録（reset.orig・reset.unsafe・reset.dbtask）は、作ったときのアカウントのもの（reset.account に残す）。
  # 同じ環境名を別のアカウントに切り替えた後に、前のアカウントの台数・タスク ID を拾わないよう、AWS に聞く前に止める（12/5 GPT の指摘）。
  # 印の無い途中の記録は、印を付ける前の単一アカウント案（481116707014）のものとみなす
  if [ -e "$ORIG" ] || [ -e "$UNSAFE" ] || [ -e "$DBTASK" ]; then
    local had; had=$(cat "$OUT/reset.account" 2>/dev/null) || had=481116707014
    had=${had//[[:space:]]/}
    [ "$had" = "$ACCT" ] || { echo "止めました: $E の途中の記録（$OUT の reset.orig・reset.unsafe・reset.dbtask）は別のアカウント（$had）のもの。今の対応表は $ACCT。前のアカウントで台数を戻したか確かめ、記録を退避してから"; return 2; }
  fi
  local prof why; prof=$(envmap_get "$E" profile)
  [ "$prof" = - ] || export AWS_PROFILE=$prof
  export AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION
  if [ -n "$AFTER" ]; then nightly_prepare || return 2; fi
  why=$(envmap_check "$E") || { echo "止めました: $why"; return 2; }
  local health_tool initial_dns
  if [ "$central_health" = 1 ]; then
    [ "$REGION" = ap-northeast-1 ] && [ "$prof" = "$C" ] && [ "$AWS" = aws ] || { echo "運営ECSの環境指定が一致しません"; return 2; }
    health_tool="$ROOT/ops/reset/central-health.mjs"
    if command -v cygpath >/dev/null; then health_tool=$(cygpath -m "$health_tool") || return 2; fi
    initial_dns=$("$AWS" elbv2 describe-load-balancers --names "$C" --query 'LoadBalancers[0].DNSName' --output text) || return 2
    initial_dns=${initial_dns%$'\r'}
    node "$health_tool" verify "$E" "$ACCT" "$RUNID" "$initial_dns" || { echo "止めました。運営ECSの事前照合が不成立です"; return 2; }
  fi
  echo "$ACCT" > "$OUT/reset.account"
  "$AWS" ecs describe-services --cluster "$C" --services api worker --query 'services[].status' --output text 2>/dev/null | grep -q ACTIVE || { echo "$E が立っていない"; return 2; }

  # shellcheck source=lib/onetask.sh
  . "$ROOT/ops/lib/onetask.sh"
  local TD NET G=/$C/api
  TD=$("$AWS" ecs describe-services --cluster "$C" --services api --query 'services[0].taskDefinition' --output text) || return 1
  if [ -n "$AFTER" ] && [ "$TD" != "$APPROVED_API" ]; then echo "APIの定義が変わりました"; return 2; fi
  NET=$("$AWS" ecs describe-services --cluster "$C" --services api --query 'services[0].networkConfiguration' --output json) || return 1
  run_db() { # run_db <check|reset> → RESET_RESULT の JSON を標準出力に。失敗したらタスクを必ず止める（後から DB を消さないように）
    local db_td="$TD"
    local code OV tid ec line i step=$1 extra="[{\"name\":\"RESET_MODE\",\"value\":\"$1\"}]"
    if [ -n "$AFTER" ]; then
      db_td="$RESET_API"
      step=${2:-$1}
      case "$1" in
        preview|delivery)
          code=$(grep -v '^[[:space:]]*//' "$ROOT/ops/reset/rehearsal-check.cjs") || return 1
          extra="[{\"name\":\"RESET_MODE\",\"value\":\"$1\"},{\"name\":\"RESET_TEAM\",\"value\":\"$E\"}]" ;;
        reset|check)
          code=$(node "$ROOT/ops/reset/inventory-release.mjs" "$TP_INVENTORY_RELEASE" "$TP_INVENTORY_SHA256" "$E" "$1") || return 1 ;;
        *) return 1 ;;
      esac
    else
      code=$(grep -v '^[[:space:]]*//' "$ROOT/ops/reset/reset-db.cjs")  # 説明の行は送らない（ECS の上書きは8KBまで）
    fi
    [ "$(printf '%s' "$code" | wc -c)" -le 7500 ] || { say "reset-db.cjs が大きすぎる（ECS の上書きは8KBまで）"; return 1; }
    # 中継（課題の仕掛け db_delay）を通さず DB に直につなぐ・CPU を取る同居コンテナは待たせておく（ops/lib/onetask.sh）
    OV=$(onetask_overrides "$db_td" "$code" "$extra") || { say "使い捨てタスクの上書きを作れない"; return 1; }
    if [ -n "$AFTER" ]; then
      [ "$(printf '%s' "$OV" | wc -c)" -le 8192 ] || { say "ECS の上書きが8KBを超過"; return 1; }
      tid=$(nightly_task "$step" "$C" "$db_td" "$NET" "$OV") || return 1
    else
      tid=$("$AWS" ecs run-task --cluster "$C" --task-definition "$TD" --launch-type FARGATE --network-configuration "$NET" --overrides "$OV" --started-by "reset-$1" --query 'tasks[0].taskArn' --output text) || { say "使い捨てタスクを起動できない"; return 1; }
    fi
    tid=${tid##*/}
    if [ -z "$tid" ] || [ "$tid" = None ]; then say "使い捨てタスクを起動できない（ID なし）"; return 1; fi
    [ "$1" = reset ] && echo "$tid" > "$DBTASK"   # DB を書き換えるタスク。止まったと確かめるまで残す（次の実行も確かめる）
    if ! "$AWS" ecs wait tasks-stopped --cluster "$C" --tasks "$tid"; then
      # 止める要求だけでなく、本当に止まった（STOPPED）ことを確かめる。止まらなければ DB を危ない状態として残す
      "$AWS" ecs stop-task --cluster "$C" --task "$tid" --reason reset-abandoned >/dev/null 2>&1
      if "$AWS" ecs wait tasks-stopped --cluster "$C" --tasks "$tid"; then say "使い捨てタスク $tid が終わらないので止めた（止まったことを確認）"; [ "$1" = reset ] && rm -f "$DBTASK"
      else touch "$UNSAFE"; say "使い捨てタスク $tid が止まったと確かめられない。後で DB を書き換える恐れがあるので、DB を危ない状態として扱う"; fi
      return 1
    fi
    [ "$1" = reset ] && rm -f "$DBTASK"
    ec=$(onetask_exit_code "$C" "$tid" api)   # 並び順ではなく名前で（同居コンテナと取り違えない）
    if [ -n "$AFTER" ]; then nightly_digest "$C" "$tid" api "$RESET_API_DIGEST" || return 1; fi
    for i in 1 2 3; do # CloudWatch Logs の反映遅れに備えて数回読む
      line=$("$AWS" logs get-log-events --log-group-name "$G" --log-stream-name "api/api/$tid" --query 'events[].message' --output text 2>/dev/null | tr '\t' '\n' | grep -E '^RESET_(RESULT|ERROR)' | tail -1)
      [ -n "$line" ] && break; sleep "${RESET_LOG_WAIT:-5}"
    done
    if [ "$ec" != 0 ] || [[ "$line" != RESET_RESULT* ]]; then say "DB の処理が失敗（終了コード $ec）: ${line:-ログなし}"; return 1; fi
    if [ -n "$AFTER" ]; then printf '%s\n' "${line#RESET_RESULT }" > "$OUT/$step.json" || return 1; fi
    printf '%s\n' "${line#RESET_RESULT }"
  }

  if [ "$mode" = check ]; then
    local r; r=$(run_db check) || return 1
    echo "$(date +%H:%M:%S) $E の今の状態: $r" >&2; return 0
  fi

  # 見張りのタスクを1回だけ動かす（$1＝WATCH_MODE・$2＝結果の行の頭・$3＝何をするか）。結果は見張りのログの「<頭>_RESULT」の行
  # ⑧ 開始の便（B0）：seed-b0（DB に入れてから見張りの記録に「入れた」を置く。何度流しても同じ。docs/watch.md 11.）
  # 届け物の記録の消去：reset-clear
  WATCH_SCHED_MISSING=0
  watch_task_run() {
    local mode=$1 tag=$2 what=$3 W="$C-ops-watch" net tid ec line i sb
    case $mode in seed-b0) sb=reset-seed ;; *) sb=reset-wclear ;; esac
    WATCH_SCHED_MISSING=0
    net=$("$AWS" scheduler get-schedule --name "$W" --query 'Target.EcsParameters.NetworkConfiguration' --output json 2>"$OUT/watch-sched.err") || {
      grep -q ResourceNotFound "$OUT/watch-sched.err" && WATCH_SCHED_MISSING=1
      say "見張りの起動の予定 $W を読めない: $(head -c 300 "$OUT/watch-sched.err")"; return 1; }
    net=$(node -e 'const n=JSON.parse(process.argv[1])||{};const a=n.awsvpcConfiguration||n.AwsvpcConfiguration;if(!a||!(a.Subnets||[]).length){process.exit(1)}
      process.stdout.write(JSON.stringify({awsvpcConfiguration:{subnets:a.Subnets,securityGroups:a.SecurityGroups||[],assignPublicIp:a.AssignPublicIp||"DISABLED"}}))' "$net") || { say "見張りのネットワークの設定を読めない"; return 1; }
    if [ -n "$AFTER" ]; then
      tid=$(nightly_task "$mode" "$W" "$APPROVED_WATCH" "$net" \
        "{\"containerOverrides\":[{\"name\":\"watch\",\"environment\":[{\"name\":\"WATCH_MODE\",\"value\":\"$mode\"}]}]}") || return 1
    else
      tid=$("$AWS" ecs run-task --cluster "$W" --task-definition "$W" --launch-type FARGATE --network-configuration "$net" \
        --overrides "{\"containerOverrides\":[{\"name\":\"watch\",\"environment\":[{\"name\":\"WATCH_MODE\",\"value\":\"$mode\"}]}]}" \
        --started-by "$sb" --query 'tasks[0].taskArn' --output text) || { say "$what のタスクを起動できない"; return 1; }
    fi
    tid=${tid##*/}
    if [ -z "$tid" ] || [ "$tid" = None ]; then say "$what のタスクを起動できない（ID なし）"; return 1; fi
    if ! "$AWS" ecs wait tasks-stopped --cluster "$W" --tasks "$tid"; then
      "$AWS" ecs stop-task --cluster "$W" --task "$tid" --reason "$mode-abandoned" >/dev/null 2>&1
      say "$what のタスク $tid が終わらないので止めた"; return 1
    fi
    ec=$(onetask_exit_code "$W" "$tid" watch)
    if [ -n "$AFTER" ]; then nightly_digest "$W" "$tid" watch "$WATCH_DIGEST" || return 1; fi
    for i in 1 2 3; do
      line=$("$AWS" logs get-log-events --log-group-name "/$C/ops-watch" --log-stream-name "watch/watch/$tid" --query 'events[].message' --output text 2>/dev/null | tr '\t' '\n' | grep -E "^${tag}_(RESULT|ERROR)" | tail -1)
      [ -n "$line" ] && break; sleep "${RESET_LOG_WAIT:-5}"
    done
    if [ "$ec" != 0 ] || [[ "$line" != "${tag}_RESULT"* ]]; then say "$what ができなかった（終了コード $ec）: ${line:-ログなし}"; return 1; fi
    WATCH_TASK_LINE=${line#"${tag}"_RESULT }
    if [ -n "$AFTER" ]; then printf '%s\n' "$WATCH_TASK_LINE" > "$OUT/$mode.json" || return 1; fi
  }
  seed_b0_run() {
    watch_task_run seed-b0 SEED_B0 "開始の便（B0）を入れる" || {
      if [ -n "$AFTER" ]; then say "B0送信の成否を照会。再送禁止"
      else say "直してから ops/reset.sh $E --yes=$E --seed-b0-only"; fi
      return 1
    }
    say "⑧ 開始の便（B0）を入れた: $WATCH_TASK_LINE"
  }
  # DB を消した後だけ呼ぶ（大会中に DB を消さずに記録だけ消すと、届いた分がまとめて届き直す）
  clear_delivery_run() {
    if watch_task_run reset-clear CLEAR_DELIVERY "見張りの届け物の記録（delivery.json）の消去"; then say "届け物の記録を消した: $WATCH_TASK_LINE"; return 0; fi
    if [ -n "$AFTER" ]; then say "見張りの消去を確認できません。再送せず停止"; return 1; fi
    if [ "$WATCH_SCHED_MISSING" = 1 ]; then say "見張りが立っていないので、届け物の記録の消去は飛ばした（見張りを立てる前の記録は残らない）"; return 0; fi
    say "届け物の記録を消せなかった＝見張りは DB に無い届け物を「届いた」と思ったまま。ops/reset.sh $E --yes=$E をもう一度流す（docs/watch.md 11.）"; return 1
  }
  if [ "$seed_b0" = 2 ]; then
    . "$ROOT/ops/lib/envlock.sh"
    envlock_take "$OUT" "reset.sh $E --seed-b0-only" || return 2
    seed_b0_run; local rc=$?
    envlock_release "$OUT"; return $rc
  fi

  # 同じ環境で、初期化・採点（score.sh）・掲載施設向け画面の確認（partner-check.mjs）を同時に流さない（12/9 GPT の再レビュー⑪：
  # 共通のロック ops/.out/<環境>/env.lock。合格の記録 OK を書くのもロックの中）
  # shellcheck source=lib/envlock.sh
  . "$ROOT/ops/lib/envlock.sh"
  envlock_take "$OUT" "reset.sh $E" || return 2
  : > "$LOG"
  echo "INCOMPLETE $E - $RUNID $(date -u +%Y-%m-%dT%H:%M:%SZ) $ACCT $REGION" > "$STATUS"
  # 前回の DB を書き換えるタスクが残っていれば、本当に止まったと確かめるまで進まない（12/4 ChatGPT の指摘）
  if [ -f "$DBTASK" ]; then
    local old; old=$(cat "$DBTASK")
    if "$AWS" ecs wait tasks-stopped --cluster "$C" --tasks "$old" && [ "$("$AWS" ecs describe-tasks --cluster "$C" --tasks "$old" --query 'tasks[0].lastStatus' --output text)" = STOPPED ]; then
      say "前回の DB のタスク $old が止まっていることを確かめた"; rm -f "$DBTASK"
    else
      say "前回の DB のタスク $old が止まったと確かめられない。DB を書き換える恐れがあるので進めない（aws ecs describe-tasks --cluster $C --tasks $old で確かめる）"
      envlock_release "$OUT"; return 2
    fi
  fi
  # ① 元の台数：前回が途中で止まっていれば保存した値を使う（0台のままの値を「元」と読まない）
  MIN=; MAX=; APIN=; WN=
  if [ -f "$ORIG" ]; then
    read -r MIN MAX APIN WN < "$ORIG"
    say "前回の初期化が途中で止まっていた。保存した元の台数を使う（$ORIG）"
  else
    MIN=$("$AWS" application-autoscaling describe-scalable-targets --service-namespace ecs --resource-ids "service/$C/api" --query 'ScalableTargets[0].MinCapacity' --output text)
    MAX=$("$AWS" application-autoscaling describe-scalable-targets --service-namespace ecs --resource-ids "service/$C/api" --query 'ScalableTargets[0].MaxCapacity' --output text)
    APIN=$("$AWS" ecs describe-services --cluster "$C" --services api --query 'services[0].desiredCount' --output text)
    WN=$("$AWS" ecs describe-services --cluster "$C" --services worker --query 'services[0].desiredCount' --output text)
  fi
  if ! [[ "$MIN" =~ ^[0-9]+$ && "$MAX" =~ ^[0-9]+$ && "$APIN" =~ ^[0-9]+$ && "$WN" =~ ^[0-9]+$ ]] || [ "$MIN" -lt 1 ] || [ "$MAX" -lt "$MIN" ] || [ "$APIN" -lt 1 ] || [ "$WN" -lt 1 ]; then
    say "元の台数が正しく読めない・0台（自動増減 ${MIN}〜${MAX}・api ${APIN}・worker ${WN}）。前に途中で止まって reset.orig も無いなら、手で台数を戻してから。何も変えずに止めました"
    envlock_release "$OUT"; return 2
  fi
  [ -f "$ORIG" ] || echo "$MIN $MAX $APIN $WN" > "$ORIG"
  local before img
  img=$("$AWS" ecs describe-task-definition --task-definition "$TD" --query 'taskDefinition.containerDefinitions[0].image' --output text 2>/dev/null); IMG=${img##*:}
  if [ -z "$IMG" ] || [ "$IMG" = None ]; then say "配備中の版（イメージのタグ）を読めない"; envlock_release "$OUT"; return 2; fi
  echo "INCOMPLETE $E $IMG $RUNID $(date -u +%Y-%m-%dT%H:%M:%SZ) $ACCT $REGION" > "$STATUS"
  say "対象: $E（イメージ ${img##*:}・api $APIN 台・worker $WN 台・自動増減 $MIN〜$MAX）"
  if [ -n "$AFTER" ]; then
    cp "$ORIG" "$OUT/original-capacity" && before=$(run_db preview) && nightly_guard authorize ||
      { say "予行記録または事前条件の照合が不成立"; envlock_release "$OUT"; return 2; }
    say "予行消去前の確認 $before"
  else
    before=$(run_db check) && say "消す前の状態: $before"
  fi

  restore() { # 1つずつ確かめる。戻せなければ手で戻すコマンドを出す
    local ok=0
    "$AWS" application-autoscaling register-scalable-target --service-namespace ecs --resource-id "service/$C/api" --scalable-dimension ecs:service:DesiredCount --min-capacity "$MIN" --max-capacity "$MAX" >/dev/null || ok=1
    "$AWS" ecs update-service --cluster "$C" --service api --desired-count "$APIN" >/dev/null || ok=1
    "$AWS" ecs update-service --cluster "$C" --service worker --desired-count "$WN" >/dev/null || ok=1
    if [ "$ok" != 0 ]; then
      say "台数を戻せなかった。手で戻す: aws application-autoscaling register-scalable-target --service-namespace ecs --resource-id service/$C/api --scalable-dimension ecs:service:DesiredCount --min-capacity $MIN --max-capacity $MAX ; aws ecs update-service --cluster $C --service api --desired-count $APIN ; aws ecs update-service --cluster $C --service worker --desired-count $WN"
    fi
    return $ok
  }
  stop_all() { # API・worker を0台にし、止める前に控えたタスクが本当に STOPPED になるまで確かめる。一覧・照会の失敗は空とみなさず失敗にする
    local a w alive
    a=$("$AWS" ecs list-tasks --cluster "$C" --service-name api --query 'taskArns' --output text) || { say "API のタスクの一覧を読めない"; return 1; }
    w=$("$AWS" ecs list-tasks --cluster "$C" --service-name worker --query 'taskArns' --output text) || { say "worker のタスクの一覧を読めない"; return 1; }
    TASKS=$(printf '%s\t%s' "$a" "$w" | tr '\t' '\n' | grep -v -e '^None$' -e '^$' | sed 's#.*/##' | tr '\n' ' ')
    "$AWS" application-autoscaling register-scalable-target --service-namespace ecs --resource-id "service/$C/api" --scalable-dimension ecs:service:DesiredCount --min-capacity 0 --max-capacity 0 >/dev/null || { say "自動増減を止められない"; return 1; }
    if ! { "$AWS" ecs update-service --cluster "$C" --service api --desired-count 0 >/dev/null && "$AWS" ecs update-service --cluster "$C" --service worker --desired-count 0 >/dev/null; }; then say "台数を0にできない"; return 1; fi
    "$AWS" ecs wait services-stable --cluster "$C" --services api worker || { say "台数が0にならない"; return 1; }
    if [ -n "${TASKS// /}" ]; then
      # shellcheck disable=SC2086
      "$AWS" ecs wait tasks-stopped --cluster "$C" --tasks $TASKS || { say "API・worker のタスクが止まりきらない（$TASKS）"; return 1; }
      # shellcheck disable=SC2086
      alive=$("$AWS" ecs describe-tasks --cluster "$C" --tasks $TASKS --query "tasks[?lastStatus!='STOPPED'].taskArn" --output text) || { say "タスクの状態を読めない"; return 1; }
      if [ -n "$alive" ] && [ "$alive" != None ]; then say "API・worker のタスクが STOPPED でない（$alive）"; return 1; fi
    fi
  }
  finished=0
  on_exit() {
    [ "$finished" = 1 ] && return
    # DB が危ない状態（reset.unsafe）は、前回から引き継ぐ。合格するまで消さない＝やり直しが途中で失敗しても再開しない（12/4 ChatGPT の指摘）
    if [ -f "$UNSAFE" ]; then
      # 台数を戻した後の検査で失敗した場合も、ここで本当に0台にする（12/4 ChatGPT の指摘：表示だけで台数を下げていなかった）
      if stop_all; then
        if [ -n "$AFTER" ]; then say "初期化の結果が不明。APIとworkerの停止を確認。再送せず、タスク状態・復旧点・保存台数を照合すること"
        else say "DB が見本データに戻ったか確かめられないので、API と worker を0台にした（止まったことを確認）。空の DB で動かさない。もう一度 ops/reset.sh を流してください（保存した元の台数で戻します）"; fi
      else say "DB が危ないのに、API と worker を0台にできたと確かめられない。すぐ手で止める: aws ecs update-service --cluster $C --service api --desired-count 0 ; aws ecs update-service --cluster $C --service worker --desired-count 0"; fi
      envlock_release "$OUT"; return
    fi
    if [ -n "$AFTER" ]; then say "DBの変更前に中止。元の台数へ戻し、記録を残す。再送禁止"
    else say "途中で終わった。台数を元に戻す（データは途中の状態の可能性がある。reset.status=INCOMPLETE＝採点に進めない。もう一度流すとやり直す）"; fi
    restore
    envlock_release "$OUT"
  }
  trap on_exit EXIT
  trap 'exit 1' INT TERM HUP
  fail() { say "不合格: $*"; return 1; }

  # ③ 台数を0に（止める前に控えたタスクが STOPPED になるまで）
  stop_all || { fail "API・worker を止めきれない"; return 1; }
  say "③ API と worker を0台にした（タスク ${TASKS:-なし} が STOPPED）"
  if [ -n "$AFTER" ]; then nightly_guard stopped || return 1; fi
  # ④ キューを空に
  local q url err
  for q in "$C-events" "$C-events-dlq"; do
    url=$("$AWS" sqs get-queue-url --queue-name "$q" --query QueueUrl --output text) || { fail "キュー $q が無い"; return 1; }
    err=$("$AWS" sqs purge-queue --queue-url "$url" 2>&1) || { fail "キュー $q を空にできない: $(printf '%s' "$err" | tail -1)（60秒以内の再実行は AWS が断る）"; return 1; }
  done
  sleep "$PWAIT" # 空にする処理は受け付け後に最大60秒かかる
  say "④ キューを空にした"
  # ⑤ DB
  local after1 after2
  if [ -n "$AFTER" ]; then nightly_guard stopped || return 1; fi
  touch "$UNSAFE" || return 1   # ここから合格するまで「DB は危ない」（途中で終わったら台数を戻さない。次の実行にも引き継ぐ）
  after1=$(run_db reset) || { fail "DB の初期化が失敗"; return 1; }
  say "⑤ DB を初期化した（直後）: $after1"
  # ⑥ 台数を戻す
  restore || { fail "台数を戻せない"; return 1; }
  "$AWS" ecs wait services-stable --cluster "$C" --services api worker || { fail "台数が戻らない"; return 1; }
  say "⑥ 台数を元に戻した"
  # ⑦ 処理の再開後にもう一度
  sleep "$WAIT"
  after2=$(run_db check checked) || { fail "$WAIT 秒後の数え上げが失敗"; return 1; }
  say "⑦ $WAIT 秒後: $after2"
  local ra rw dns code
  ra=$("$AWS" ecs describe-services --cluster "$C" --services api --query 'services[0].runningCount' --output text)
  rw=$("$AWS" ecs describe-services --cluster "$C" --services worker --query 'services[0].runningCount' --output text)
  dns=$("$AWS" elbv2 describe-load-balancers --names "$C" --query 'LoadBalancers[0].DNSName' --output text 2>/dev/null)
  if [ "$central_health" = 1 ]; then
    dns=${dns%$'\r'}
    [ "$dns" = "$initial_dns" ] || { fail "対象の入口が事前照合と一致しない"; return 1; }
    code=$(node "$health_tool" run "$E" "$ACCT" "$RUNID" "$dns") || { fail "運営ECSの入口確認が不成立。再送せず今回の記録を確認する"; return 1; }
    code=${code%$'\r'}
    [ "$code" = 200 ] || { fail "運営ECSの入口応答を確認できない"; return 1; }
    say "⑦ 運営ECSの入口確認が合格（$RUNID）。証跡は reset-health-$RUNID/verified.json"
  else
    code=$(${RESET_CURL:-curl} -s -o /dev/null -m 10 -w '%{http_code}' "http://$dns/api/health" 2>/dev/null)
  fi
  node -e '
    const a=JSON.parse(process.argv[1]), b=JSON.parse(process.argv[2]); const bad=[];
    // 予約・口コミは、この版の口コミの見本の件数（exp_*。見本の無い版は0）。それ以外は0
    for (const k of ["reservations","payments","outbox","daily_sales","processed_events","reviews","inquiries","booked","campaign_sold"]) { const w=b["exp_"+k]??0; if (b[k]!==w) bad.push(k+"="+b[k]+(w?"（見本は "+w+"）":"")); }
    if (!(b.hotels>0 && b.room_types>0 && b.inventory_rows>0)) bad.push("見本データが入っていない");
    if (b.exp_hotels!==null && b.hotels!==b.exp_hotels) bad.push("施設の数が "+b.hotels+"（この版の見本は "+b.exp_hotels+"）");
    if ("operators" in b && b.operators!==b.exp_operators) bad.push("事業者の数が "+b.operators+"（この版の見本は "+b.exp_operators+"）");
    if (b.exp_operators>0 && (b.hotels_without_operator!==0 || b.operator_mismatch!==0)) bad.push("施設の持ち主が見本と違う（持ち主なし "+b.hotels_without_operator+"・違う "+b.operator_mismatch+"）");
    for (const k of Object.keys(a)) if (k!=="atomic" && a[k]!==b[k]) bad.push(k+" が直後 "+a[k]+" と後 "+b[k]+" で違う");
    const [ra,rw,wa,ww,code]=process.argv.slice(3);
    if (ra!==wa || rw!==ww) bad.push("動いている台数が元と違う（api "+ra+"/"+wa+"・worker "+rw+"/"+ww+"）");
    if (code!=="200") bad.push("入口の /api/health が "+code);
    if (bad.length){console.log(bad.join(" / "));process.exit(1)}' "$after1" "$after2" "$ra" "$rw" "$APIN" "$WN" "$code" > "$OUT/reset.diff" 2>&1 || { fail "初期化の後の状態が正しくない: $(cat "$OUT/reset.diff")"; return 1; }
  if [ -n "$AFTER" ]; then
    # DBと台数の復帰は完了。この後で見張りが止まっても初期化からやり直さない。
    rm -f "$UNSAFE" || return 1
    finished=1
    trap 'envlock_release "$OUT"' EXIT
    clear_delivery_run && seed_b0_run &&
      run_db check post-b0 >/dev/null && run_db delivery >/dev/null &&
      nightly_guard finish || { say "予行後の処理が未完了。状態を照会し再送禁止"; return 1; }
    echo "OK $E $IMG $RUNID $(date -u +%Y-%m-%dT%H:%M:%SZ) $ACCT $REGION" > "$STATUS" || return 1
    say "予行後の公式初期化とB0投入を確認しました"
    return 0
  fi
  echo "OK $E $IMG $RUNID $(date -u +%Y-%m-%dT%H:%M:%SZ) $ACCT $REGION" > "$STATUS"; rm -f "$ORIG" "$UNSAFE"; finished=1; envlock_release "$OUT"
  say "合格: $E は見本データだけの状態（直後と $WAIT 秒後で同じ・api $ra 台・worker $rw 台・入口 200）。reset.status=OK"
  if [ "$E" != master ]; then
    # DB を消したので、見張りの届け物の記録も消す（失敗しても DB は見本データのまま＝status は OK のまま。終了コード 1）
    clear_delivery_run || return 1
  fi
  if [ "$seed_b0" = 1 ]; then
    # 合格（見本データだけ）を確かめた後に入れる（⑦の数え上げに B0 を混ぜない）。失敗しても DB は見本データのまま＝status は OK のまま
    seed_b0_run || return 1
  fi
  return 0
}
main "$@"; exit $?
