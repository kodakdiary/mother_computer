#!/usr/bin/env bash
# タイムセールの期間をずらす道具（大会後の判定用。docs/exercises/time-sale/answer.md）。
# 決めた期間（2026-12-16 21:00〜12/17 23:59 日本時間）を過ぎた後に、チームの環境の期間を「今から N 分後に開始」へ動かし、
# 「開始前はボタンが無い → 日本時間の開始時刻ちょうどにボタンが出て予約できる → 終了で消える」を見るために使う。
#
# 使い方: ops/sale-window.sh <環境> --check                                       （今の期間と対象を見るだけ。何も変えない）
#         ops/sale-window.sh <環境> --start-in=<分> [--length=<分>] [--quota-add=<室>] --yes=<同じ環境名>
#                                       （開始＝DB の今（分に切り捨て）＋分。長さの既定は 10 分。--quota-add で各部屋の室数を足す＝売り切れていて判定できないとき）
#         ops/sale-window.sh <環境> --restore --yes=<同じ環境名>                    （決めた期間に戻し、--quota-add で足した室数を引く。判定の予約を取り消してから）
#         master は見せる用なので、変えるなら --allow-master も付ける
# しくみ: 初期化（ops/reset.sh）と同じく、API のタスク定義で使い捨てタスクを1つ起動し、コマンドだけ ops/sale-window/sale-db.cjs に差し替える。
#         結果はタスクのログ（/tp-<環境>/api）の SALE_RESULT の1行。DB のパスワードはタスク定義の秘密から入り、手元には出ない
# 変えるときは環境のロック（ops/.out/<環境>/env.lock）を取る（初期化・採点と同時に流さない）。記録は ops/.out/<環境>/sale-window.log
# 終了コード: 0＝成功 1＝失敗 2＝使い方の誤り・前提が違う
# AWS_CLI（既定 aws）を差し替えると偽物の AWS で試せる（ops/test/sale-window-test.sh）
set -uo pipefail

main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  export MSYS_NO_PATHCONV=1
  AWS=${AWS_CLI:-aws}
  local E=${1:-}; shift || true
  case "$E" in master|team[1-6]) ;; *) echo "使い方: ops/sale-window.sh <master|team1〜6> --check | --start-in=<分> [--length=<分>] [--quota-add=<室>] --yes=<環境> | --restore --yes=<環境>"; return 2 ;; esac
  local mode="" a yes="" start="" len=10 add=0 allow_master=0
  for a in "$@"; do
    case "$a" in
      --check) mode=check ;;
      --restore) mode=restore ;;
      --start-in=*) start=${a#--start-in=}; mode=set ;;
      --length=*) len=${a#--length=} ;;
      --quota-add=*) add=${a#--quota-add=} ;;
      --yes=*) yes=${a#--yes=} ;;
      --allow-master) allow_master=1 ;;
      *) echo "知らない引数: $a"; return 2 ;;
    esac
  done
  [ -n "$mode" ] || { echo "--check・--start-in=<分>・--restore のどれかを付けてください"; return 2; }
  if [ "$mode" = set ]; then
    [[ "$start" =~ ^-?[0-9]+$ ]] && [ "$start" -ge -1440 ] && [ "$start" -le 1440 ] || { echo "--start-in は -1440〜1440 の整数（分）"; return 2; }
    [[ "$len" =~ ^[0-9]+$ ]] && [ "$len" -ge 1 ] && [ "$len" -le 1440 ] || { echo "--length は 1〜1440 の整数（分）"; return 2; }
    [[ "$add" =~ ^[0-9]+$ ]] && [ "$add" -le 100 ] || { echo "--quota-add は 0〜100 の整数（室）"; return 2; }
  fi
  if [ "$mode" != check ]; then
    [ "$yes" = "$E" ] || { echo "変えるときは --yes=$E を付けてください（環境名の取り違えを止めるため）"; return 2; }
    if [ "$E" = master ] && [ "$allow_master" = 0 ]; then echo "master は見せる用です。変えるなら --allow-master も付けてください"; return 2; fi
  fi
  # 後片付け（trap EXIT）は main が返った後に動くので、ロックの場所 OUT は local にしない（reset.sh と同じ）
  local C=tp-$E; OUT=$ROOT/ops/.out/$E; mkdir -p "$OUT"
  LOG=$OUT/sale-window.log
  # 環境とアカウントの対応表（ops/envs.conf）。入っているアカウントが表の値でなければ何もせずに止める
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  local ACCT REGION prof why
  ACCT=$(envmap_get "$E" account); REGION=$(envmap_get "$E" region); prof=$(envmap_get "$E" profile)
  [ "$prof" = - ] || export AWS_PROFILE=$prof
  export AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION
  why=$(envmap_check "$E") || { echo "止めました: $why"; return 2; }
  "$AWS" ecs describe-services --cluster "$C" --services api --query 'services[].status' --output text 2>/dev/null | grep -qw ACTIVE || { echo "$E が立っていない"; return 2; }

  if [ "$mode" != check ]; then
    # shellcheck source=lib/envlock.sh
    . "$ROOT/ops/lib/envlock.sh"
    envlock_take "$OUT" "sale-window.sh $E" || return 2
    trap 'envlock_release "$OUT"' EXIT
  fi
  say() { echo "$(date +%H:%M:%S) $*" | tee -a "$LOG" >&2; }

  local TD NET code OV tid ec line i G=/$C/api
  TD=$("$AWS" ecs describe-services --cluster "$C" --services api --query 'services[0].taskDefinition' --output text) || return 1
  NET=$("$AWS" ecs describe-services --cluster "$C" --services api --query 'services[0].networkConfiguration' --output json) || return 1
  code=$(grep -v '^[[:space:]]*//' "$ROOT/ops/sale-window/sale-db.cjs")  # 説明の行は送らない（ECS の上書きは8KBまで）
  [ "$(printf '%s' "$code" | wc -c)" -le 7500 ] || { say "sale-db.cjs が大きすぎる（ECS の上書きは8KBまで）"; return 1; }
  # 中継（課題の仕掛け db_delay）を通さず DB に直につなぐ・CPU を取る同居コンテナは待たせておく（ops/lib/onetask.sh）
  # shellcheck source=lib/onetask.sh
  . "$ROOT/ops/lib/onetask.sh"
  OV=$(onetask_overrides "$TD" "$code" "[{\"name\":\"SALE_MODE\",\"value\":\"$mode\"},{\"name\":\"SALE_START_MIN\",\"value\":\"${start:-0}\"},{\"name\":\"SALE_LENGTH_MIN\",\"value\":\"$len\"},{\"name\":\"SALE_QUOTA_ADD\",\"value\":\"$add\"}]") || { say "使い捨てタスクの上書きを作れない"; return 1; }
  local what=$mode; [ "$mode" = set ] && what="開始＝今＋${start}分・長さ ${len}分・室数＋${add}"
  [ "$mode" = check ] || say "$E（アカウント $ACCT）のタイムセールの期間を変える: $what"
  tid=$("$AWS" ecs run-task --cluster "$C" --task-definition "$TD" --launch-type FARGATE --network-configuration "$NET" --overrides "$OV" --started-by "sale-$mode" --query 'tasks[0].taskArn' --output text) || { say "使い捨てタスクを起動できない"; return 1; }
  tid=${tid##*/}
  if [ -z "$tid" ] || [ "$tid" = None ]; then say "使い捨てタスクを起動できない（ID なし）"; return 1; fi
  if ! "$AWS" ecs wait tasks-stopped --cluster "$C" --tasks "$tid"; then
    "$AWS" ecs stop-task --cluster "$C" --task "$tid" --reason sale-window-abandoned >/dev/null 2>&1
    say "使い捨てタスク $tid が終わらないので止めた。期間が変わったかは --check で確かめる"; return 1
  fi
  ec=$(onetask_exit_code "$C" "$tid" api)   # 並び順ではなく名前で（同居コンテナと取り違えない）
  for i in 1 2 3; do # CloudWatch Logs の反映遅れに備えて数回読む
    line=$("$AWS" logs get-log-events --log-group-name "$G" --log-stream-name "api/api/$tid" --query 'events[].message' --output text 2>/dev/null | tr '\t' '\n' | grep -E '^SALE_(RESULT|ERROR)' | tail -1)
    [ -n "$line" ] && break; sleep "${SALE_LOG_WAIT:-5}"
  done
  if [ "$ec" != 0 ] || [[ "$line" != SALE_RESULT* ]]; then say "DB の処理が失敗（終了コード $ec）: ${line:-ログなし}"; return 1; fi
  local r=${line#SALE_RESULT } shown
  # 結果の行が途中で切れている・形が違うときは成功にしない（12/10 GPT のレビュー⑫）。変えた（set・restore）かどうかが分からないので、
  # 流し直す前に --check で確かめる（--quota-add は流すたびに室数が足されるので、確かめずに流し直さない。docs/exercises/time-sale/answer.md）
  if ! shown=$(node -e '
    const r = JSON.parse(process.argv[1]);
    if (!r || typeof r.sale !== "string" || typeof r.starts !== "string" || typeof r.ends !== "string" || !Array.isArray(r.items)) throw new Error("結果の形が違う");
    console.log(`タイムセール ${r.sale}（日本時間）: ${r.starts} 開始 〜 ${r.ends} 終了（この時刻は含まない）／DB の今 ${r.db_now}／列の型 ${r.column_type}`);
    for (const i of r.items) console.log(`  ${i.code} 宿泊 ${i.stay} 売れた ${i.sold}/${i.quota} 室（期間 ${i.starts}〜${i.ends}）${i.added > 0 ? `・判定で足した室数 +${i.added}（--restore で引く）` : ""}${i.sold >= i.quota ? "  ← 売り切れ（判定で予約まで見るなら --quota-add）" : ""}`);
    const left = r.items.filter((i) => i.added > 0);
    if (r.mode === "restore" && left.length) console.log(`注意: 足した室数を引ききれていない（売れた数を下回るため）: ${left.map((i) => i.code + " +" + i.added).join("・")}。判定の予約を管理画面で取り消してから、もう一度 --restore`);' "$r" 2>/dev/null); then
    say "結果不明：--check で確かめてから流し直す（DB の処理は終了コード 0 だったが、結果の行を読めない: ${line:0:200}）"; return 1
  fi
  printf '%s\n' "$shown" | tee -a "$LOG"
  [ "$mode" = check ] || say "変えた（$mode）。記録 $LOG"
  return 0
}
main "$@"; exit $?
