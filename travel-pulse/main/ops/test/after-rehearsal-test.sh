#!/usr/bin/env bash
# AWS/DBには接続しない。Linux運営タスクを模した一時コピーで、既存reset.shの呼出順と永続状態を確認。
set -eu -o pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$root"
mkdir -p "$tmp/mock/ops/lib" "$tmp/mock/ops/reset" "$tmp/mock/ops/contest"
cp ops/lib/{envmap,envlock,onetask,contest-window}.sh "$tmp/mock/ops/lib/"
cp ops/{envs.conf,acct-confirmed.conf} "$tmp/mock/ops/"
cp ops/reset/{inventory-release.mjs,inventory-catalog.cjs,reset-db.cjs,rehearsal-check.cjs} "$tmp/mock/ops/reset/"
cp ops/contest/{schedule.json,team-roster.mjs} "$tmp/mock/ops/contest/"
# この検査の外では固定のEFSパスとAWS照合を差し替えられない。
sed 's|OUT=/ledger/maintenance/2026-12-14/|OUT=$TEST_STATE/|' ops/reset.sh > "$tmp/mock/ops/reset.sh"
sed 's|/tmp/rehearsal\.|"$TEST_STATE"/rehearsal.|' ops/lib/after-rehearsal.sh > "$tmp/mock/ops/lib/after-rehearsal.sh"
node --input-type=module -e 'import {inventoryFixture} from "./ops/test/inventory-fixture.mjs";process.stdout.write(JSON.stringify(inventoryFixture()));' > "$tmp/release.json"
export AWS_REGION=ap-northeast-1 AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/mock ECS_CONTAINER_METADATA_URI_V4=mock
export TEST_RELEASE="$tmp/release.json"
export TEST_SHA; TEST_SHA=$(sha256sum "$TEST_RELEASE" | cut -d' ' -f1)
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE TP_ENVS_CONF TP_ACCT_CONFIRMED AWS_CLI CONTEST_NOW RESET_WAIT RESET_PURGE_WAIT

# 偽AWSはこの1つのbashプロセス内だけで定義。AWSのCLI本体は起動しない。
cat > "$tmp/mock.sh" <<'MOCK'
sleep() { :; }
node() {
  case "$1" in
    */after-rehearsal.mjs)
      case "$2" in
        prepare)
          [ ! -f "$OUT/claim" ] || return 1
          grep -q "role_arn = arn:aws:iam::$ACCT:role/tp-team6-nightly-reset" "$AWS_CONFIG_FILE" || return 1
          grep -q 'credential_source = EcsContainer' "$AWS_CONFIG_FILE" || return 1
          echo "claimed" > "$OUT/claim"
          cp "$TEST_RELEASE" "$TP_INVENTORY_RELEASE"
          echo "health-arn hash $TEST_SHA api-arn watch-arn reset-api-arn api-digest watch-digest" ;;
        finish) echo '{}' > "$OUT/verified.json" ;;
        authorize|stopped|deadline) : ;;
        watch) echo watch >> "$TEST_STATE/checked-watch" ;;
        *) return 1 ;;
      esac ;;
    */central-health.mjs) [ "$2" = verify ] || echo 200 ;;
    */inventory-release.mjs)
      if command -v cygpath >/dev/null; then
        command node "$(cygpath -m "$1")" "$(cygpath -m "$2")" "$3" "$4" "$5"
      else command node "$@"; fi ;;
    -e) command node "$@" ;;
    *) return 1 ;;
  esac
}
aws() {
  local action="$1 $2" args="$*" n id query=""
  shift 2
  echo "$action" >> "$TEST_STATE/calls"
  case "$action" in
    "sts get-caller-identity") echo "$ACCT" ;;
    "account get-account-information") echo mc-techcon-2026-team6 ;;
    "elbv2 describe-load-balancers") echo alb ;;
    "ecs describe-services") case "$args" in
      *status*) echo ACTIVE ;;
      *taskDefinition*) echo api-arn ;;
      *networkConfiguration*) echo '{}' ;;
      *Count*) echo 1 ;;
      *) return 1 ;;
      esac ;;
    "ecs describe-task-definition")
      if [[ $args = *'.image'* ]]; then echo image:mock; else echo '[{"name":"api"}]'; fi ;;
    "application-autoscaling describe-scalable-targets") echo 1 ;;
    "scheduler get-schedule") echo '{"AwsvpcConfiguration":{"Subnets":["subnet"]}}' ;;
    "ecs run-task")
      [[ "$args" = *"--task-definition reset-api-arn "* || "$args" = *"--task-definition watch-arn "* ]] || return 1
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --started-by) id=$2 ;;
          --cluster) n=$2 ;;
        esac
        shift
      done
      id=${id#"$RUNID"-}
      echo "$id" >> "$TEST_STATE/submitted"
      if [ "$id" = reset ] && [ "$TEST_MODE" = unknown ]; then return 1; fi
      echo "arn:aws:ecs:$REGION:$ACCT:task/$n/$id" ;;
    "ecs describe-tasks") case "$args" in
      *imageDigest*watch*|*watch*imageDigest*) echo watch-digest ;;
      *imageDigest*) echo api-digest ;;
      *) echo '[{"name":"api","exitCode":0},{"name":"watch","exitCode":0}]' ;;
      esac ;;
    "logs get-log-events") case "$args" in
      */reset-clear*) echo 'CLEAR_DELIVERY_RESULT {}' ;;
      */seed-b0*) echo 'SEED_B0_RESULT {"inserted":54}' ;;
      */preview*) echo 'RESET_RESULT {"preview":"team6"}' ;;
      */delivery*) echo 'RESET_RESULT {"messages":1}' ;;
      *) echo 'RESET_RESULT {"reservations":0,"reviews":0,"payments":0,"outbox":0,"daily_sales":0,"processed_events":0,"inquiries":0,"booked":0,"campaign_sold":0,"hotels":1,"room_types":1,"inventory_rows":1,"exp_hotels":1,"exp_operators":0}' ;;
      esac ;;
    "ecs list-tasks") [[ "$args" != *--started-by* ]] || echo '{"taskArns":["unconfirmed"]}' ;;
    "sqs get-queue-url") echo queue ;;
    "sqs purge-queue"|"ecs wait"|"ecs update-service"|"application-autoscaling register-scalable-target") : ;;
    *) echo "unexpected fake command $action" >&2; return 1 ;;
  esac
}
. "$0" "$@"
MOCK

invoke() {
  bash -c '. "$MOCK"' "$tmp/mock/ops/reset.sh" "$@"
}
export MOCK="$tmp/mock.sh" TEST_STATE="$tmp/success" TEST_MODE=success
mkdir -p "$TEST_STATE"
args=(team6 --yes=team6 --seed-b0 --central-health --after-rehearsal=rh-20261214-0000-team6)
if invoke "${args[@]}" --during-contest=team6; then exit 1; fi
if invoke team6 --yes=team6 --seed-b0 --central-health --after-rehearsal=rh-20261214-0000-team5; then exit 1; fi
if AWS_REGION=us-east-1 invoke "${args[@]}"; then exit 1; fi
[ ! -e "$TEST_STATE/calls" ]
echo "OK 引数混在、他組の実行ID、別リージョンはAWS呼出前に拒否"
invoke "${args[@]}"
out=$TEST_STATE/team6
grep -q '^OK team6 ' "$out/reset.status"
[ -s "$out/verified.json" ] && [ ! -e "$out/env.lock" ] && [ ! -e "$out/reset.unsafe" ] || exit 1
[ "$(paste -sd, "$TEST_STATE/submitted")" = preview,reset,checked,reset-clear,seed-b0,post-b0,delivery ]
[ "$(wc -l < "$TEST_STATE/checked-watch")" -eq 2 ]
if invoke "${args[@]}"; then exit 1; fi
[ "$(wc -l < "$TEST_STATE/submitted")" -eq 7 ]
echo "OK T10/T17 既存手順の順序、B0後の再確認、成功済み処理の再送防止"
export TEST_STATE="$tmp/unknown" TEST_MODE=unknown
mkdir -p "$TEST_STATE"
if invoke "${args[@]}"; then exit 1; fi
out=$TEST_STATE/team6
grep -q '^INCOMPLETE team6 ' "$out/reset.status"
[ -e "$out/reset.unsafe" ] && [ -s "$out/reset.orig" ] && [ ! -e "$out/verified.json" ] || exit 1
grep -q 'unconfirmed' "$out/reset.unknown.json"
[ "$(paste -sd, "$TEST_STATE/submitted")" = preview,reset ]
echo "OK T15/T16 初期化応答不明時は状態照会のみ、未完記録を保存"
