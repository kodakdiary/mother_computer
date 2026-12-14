#!/usr/bin/env bash
# ops/infra-snapshot.sh の検査：偽物の AWS（応答をファイルで持つ）で写す・比べる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"
  single_envs "$ROOT/ops/envs.conf" | awk '/^team[1-6] / { n = substr($1, 5); printf "%-6s %s%s%s%s%s%s%s%s%s%s%s%s %s tp-%s\n", $1, n,n,n,n,n,n,n,n,n,n,n,n, $3, $1; next } { print }' > "$T/teams.conf"
  export TP_ENVS_CONF="$T/teams.conf" TP_SNAPSHOT_OUT_DIR="$T/out"
  unset AWS_PROFILE
  local S=$T/s
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
printf '%s\n' "$*" >> "$S/calls"
case "${AWS_PROFILE:-}" in tp-team[1-6]) n=${AWS_PROFILE#tp-team}; acct=$n$n$n$n$n$n$n$n$n$n$n$n; nm=mc-techcon-2026-team$n ;; *) exit 9 ;; esac
case "$1 $2" in
  "sts get-caller-identity") [ -f "$S/expired" ] && exit 255; echo "$acct" ;;
  "account get-account-information") echo "$nm" ;;
  "ecs list-clusters") echo '["arn:aws:ecs:ap-northeast-1:666666666666:cluster/tp-team6"]' ;;
  "ecs list-services") echo '["arn:aws:ecs:ap-northeast-1:666666666666:service/tp-team6/api","arn:aws:ecs:ap-northeast-1:666666666666:service/tp-team6/web"]' ;;
  "ecs describe-services") cat "$S/services.json" ;;
  "ecs describe-task-definition")
    case "$*" in *tp-team6-api:3*) echo '{"arn":"arn:aws:ecs:ap-northeast-1:666666666666:task-definition/tp-team6-api:3","family":"tp-team6-api","revision":3,"cpu":"256","memory":"512","containers":[{"name":"api","image":"481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api:86922bb"}]}' ;;
      *tp-team6-api:4*) echo '{"arn":"arn:aws:ecs:ap-northeast-1:666666666666:task-definition/tp-team6-api:4","family":"tp-team6-api","revision":4,"cpu":"1024","memory":"2048","containers":[{"name":"api","image":"666666666666.dkr.ecr.ap-northeast-1.amazonaws.com/participant-team6/api@sha256:ab"}]}' ;;
      *) echo '{"arn":"arn:aws:ecs:ap-northeast-1:666666666666:task-definition/tp-team6-web:2","family":"tp-team6-web","revision":2,"cpu":"256","memory":"512","containers":[{"name":"web","image":"481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/web:86922bb"}]}' ;;
    esac ;;
  "application-autoscaling describe-scalable-targets") echo '[{"resource":"service/tp-team6/api","dimension":"ecs:service:DesiredCount","min":1,"max":1}]' ;;
  "application-autoscaling describe-scaling-policies") echo '[]' ;;
  "cloudwatch describe-alarms") cat "$S/alarms.json" ;;
  "logs describe-log-groups") cat "$S/logs.json" ;;
  "ec2 describe-addresses") cat "$S/eips.json" ;;
  "ec2 describe-volumes") echo '[{"id":"vol-1","state":"available","size":100,"name":"tp-team6-data"}]' ;;
  "ec2 describe-snapshots") echo '[{"id":"snap-1","volume":"vol-1","name":"tp-team6-data-backup"}]' ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  setup_before() {
    rm -rf "$S"; mkdir -p "$S"
    echo '[{"name":"api","cluster":"arn:aws:ecs:ap-northeast-1:666666666666:cluster/tp-team6","taskDefinition":"arn:aws:ecs:ap-northeast-1:666666666666:task-definition/tp-team6-api:3","desired":1,"running":1},{"name":"web","cluster":"arn:aws:ecs:ap-northeast-1:666666666666:cluster/tp-team6","taskDefinition":"arn:aws:ecs:ap-northeast-1:666666666666:task-definition/tp-team6-web:2","desired":1,"running":1}]' > "$S/services.json"
    echo '{"metric":[{"name":"tp-team6-api-cpu","namespace":"AWS/ECS","metric":"CPUUtilization","threshold":80,"comparison":"GreaterThanThreshold"}],"composite":[]}' > "$S/alarms.json"
    echo '[{"name":"/tp-team6/api","retentionInDays":7},{"name":"/tp-team6/ops-watch","retentionInDays":30}]' > "$S/logs.json"
    echo '[{"id":"eipalloc-1","name":"tp-team6-spare"}]' > "$S/eips.json"
  }
  setup_after() {   # 参加者が版を入れ替え・アラームを足し・保存期間を1日に・固定 IP を消した
    sed -i 's/tp-team6-api:3/tp-team6-api:4/' "$S/services.json"
    echo '{"metric":[{"name":"tp-team6-api-cpu","namespace":"AWS/ECS","metric":"CPUUtilization","threshold":80,"comparison":"GreaterThanThreshold"},{"name":"team6-mine","namespace":"AWS/ApplicationELB","metric":"HTTPCode_Target_5XX_Count","threshold":1,"comparison":"GreaterThanOrEqualToThreshold"}],"composite":[]}' > "$S/alarms.json"
    echo '[{"name":"/tp-team6/api","retentionInDays":1},{"name":"/tp-team6/ops-watch","retentionInDays":30}]' > "$S/logs.json"
    echo '[]' > "$S/eips.json"
  }
  run() { AWS_CLI="$T/aws" timeout 600 bash "$ROOT/ops/infra-snapshot.sh" "$@" > "$T/stdout" 2>&1; echo $?; }
  local ok=0 ng=0 rc
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/stdout" | tail -20; ng=$((ng+1)); fi; }

  setup_before; rc=$(run team6 start)
  local A; A=$(ls "$T"/out/team6/start-*.json 2>/dev/null | head -1)
  check "写せた → 0・ops/.out の下にチーム・名札の JSON" '[ "$rc" = 0 ] && [ -s "$A" ] && grep -q "\"label\": \"start\"" "$A"'
  check "ECS の版・イメージ・要求数・自動で増やす設定" 'grep -q "tp-team6-api:3" "$A" && grep -q "travel-pulse/api:86922bb" "$A" && grep -q "\"desired\": 1" "$A" && grep -q "ecs:service:DesiredCount" "$A"'
  check "アラームの定義・ロググループの保存期間" 'grep -q "tp-team6-api-cpu" "$A" && grep -q "\"retentionInDays\": 7" "$A"'
  check "むだの3つの ID（名札で）" 'node -e "const s=require(process.argv[1]);process.exit(s.waste.eip[0]===\"eipalloc-1\"&&s.waste.volume[0]===\"vol-1\"&&s.waste.snapshot[0]===\"snap-1\"?0:1)" "$A"'
  check "タスク定義は決めた欄だけを取る（環境変数・秘密を取らない）" 'grep "describe-task-definition" "$S/calls" | grep -q "containers:containerDefinitions\[\].{name:name,image:image" && ! grep "describe-task-definition" "$S/calls" | grep -qi "environment\|secrets"'
  check "読む呼び出しのほかは呼ばない（柵）" '! grep -vE "^(sts get-caller-identity|account get-account-information|ecs (list-clusters|list-services|describe-services|describe-task-definition)|application-autoscaling describe-scal(able-targets|ing-policies)|cloudwatch describe-alarms|logs describe-log-groups|ec2 describe-(addresses|volumes|snapshots)) " "$S/calls" | grep -q .'
  check "aws は柵（ro_aws）の中からだけ呼ぶ" '[ "$(grep -c "\"\$AWS_REAL\"" "$ROOT/ops/infra-snapshot.sh")" = 1 ]'

  sleep 1; setup_after; rc=$(run team6 end)
  local B; B=$(ls "$T"/out/team6/end-*.json 2>/dev/null | head -1)
  check "後の写し → 0" '[ "$rc" = 0 ] && [ -s "$B" ]'
  rc=$(AWS_CLI="$T/aws" bash "$ROOT/ops/infra-snapshot.sh" diff "$A" "$B" > "$T/stdout" 2>&1; echo $?)
  check "比べ：違いがあれば 1・表を書く" '[ "$rc" = 1 ] && [ -s "${B%.json}-diff-start.md" ]'
  check "比べ：版の入れ替え（タスク定義・イメージ・CPU）" 'grep -q "tp-team6-api:4" "$T/stdout" && grep -q "participant-team6/api" "$T/stdout" && grep "タスク定義 | tp-team6-api | cpu" "$T/stdout" | grep -q "1024"'
  check "比べ：足したアラーム・保存期間の変更" 'grep -q "アラーム | team6-mine | 増えた" "$T/stdout" && grep "ロググループ | /tp-team6/api | retentionInDays" "$T/stdout" | grep -q "| 7 | 1 |"'
  check "比べ：むだの固定 IP は消えた・ディスクと写しは残っている" 'grep -q "固定 IP eipalloc-1：消えた" "$T/stdout" && grep -q "ディスク vol-1：残っている" "$T/stdout" && grep -q "写し snap-1：残っている" "$T/stdout"'
  rc=$(bash "$ROOT/ops/infra-snapshot.sh" diff "$A" "$A" > "$T/stdout" 2>&1; echo $?)
  check "比べ：同じなら 0" '[ "$rc" = 0 ] && grep -q "違い 0 件" "$T/stdout"'

  setup_before; touch "$S/expired"; rc=$(run team6 start)
  check "ログイン切れ → 3（写しを残さない）" '[ "$rc" = 3 ] && [ "$(ls "$T"/out/team6/start-*.json | wc -l)" = 1 ]'
  rc=$(run team7 start); check "team1〜6 のほか → 2" '[ "$rc" = 2 ]'
  rc=$(run team6 "Bad Label"); check "名札の形が違う → 2" '[ "$rc" = 2 ]'

  echo "結果: OK $ok・NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
