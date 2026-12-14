#!/usr/bin/env bash
# チームのアカウントのインフラの「出発点」と「終わり」を写して残し、比べる（運営専用・読むだけ。AWS を変えない）。
# 12/12 小鷹さんの依頼「インフラ側の採点は後追いになるので、AWS 上の変更を後から追えるように」・藤原さん（取りまとめ経由 23:10）。
# 年表（ops/infra-timeline.sh）は「何をしたか」、こちらは「前と後で何が違うか」。手順は docs/final-check-1213.md・docs/scoring-runbook.md
#
#   ops/infra-snapshot.sh <team1〜team6> <名札>        写す（名札は英小文字・数字・- 。例 start＝12/13 夜の障害の反映の直後・end＝12/18 0:00 の締め切りの直後）
#   ops/infra-snapshot.sh diff <前の JSON> <後の JSON>  比べる（違いを表に出し、<後の JSON の頭>-diff-<前の名札>.md にも書く）
#
# 写すもの（値の中身・秘密・ログの中身は写さない。--query で決めた欄だけを取る）：
#   - ECS：クラスタごとのサービス（タスク定義・要求数・動いている数・起動の種類・デプロイの設定）と、そのタスク定義（版・CPU・メモリ・
#     コンテナの名前・イメージ・CPU・メモリ。環境変数・秘密・コマンドは取らない）
#   - 自動で増やす設定（Application Auto Scaling の ECS の対象と方針）
#   - アラームの定義（名前・名前空間・メトリクス・統計・次元・期間・回数・しきい値・比べ方・欠けの扱い・通知の on/off。合成アラームは式）
#   - ロググループの保存期間（名前と日数。中身は読まない）
#   - むだ（仕掛け waste）の3つ：名札 tp-<チーム>-spare（固定 IP）・-data（ディスク）・-data-backup（写し）の ID。比べやすいように、
#     アカウントの固定 IP・ディスク・自分の写しの全部の ID と名札も残す（札を外して残した・消したを見分ける）
# 出すもの：ops/.out/infra-snapshot/<チーム>/<名札>-<時刻>.json（TP_SNAPSHOT_OUT_DIR で変えられる）。運営だけが読む（リポジトリに入れない）
# 終わりの値：0＝写せた／違いなし・1＝diff で違いがある・2＝使い方の誤り・3＝読めない（半端な写しを残さない）
# 読むだけの柵：aws は ro_aws を通してだけ呼ぶ。AWS_CLI を差し替えると偽物の AWS で試せる（ops/test/infra-snapshot-test.sh）
set -uo pipefail

READ_ONLY_CALLS="sts:get-caller-identity account:get-account-information ecs:list-clusters ecs:list-services ecs:describe-services ecs:describe-task-definition application-autoscaling:describe-scalable-targets application-autoscaling:describe-scaling-policies cloudwatch:describe-alarms logs:describe-log-groups ec2:describe-addresses ec2:describe-volumes ec2:describe-snapshots"

usage() {
  cat <<'EOF'
使い方: ops/infra-snapshot.sh <team1〜team6> <名札>          写す（読むだけ）
        ops/infra-snapshot.sh diff <前の JSON> <後の JSON>    比べる
  終わりの値 0＝写せた／違いなし・1＝違いがある・2＝使い方の誤り・3＝読めない
EOF
}

ro_aws() {
  case " $READ_ONLY_CALLS " in
    *" ${1:-}:${2:-} "*) "$AWS_REAL" "$@" ;;
    *) echo "止めました: 読むだけの道具が「${1:-} ${2:-}」を呼ぼうとした" >&2; return 97 ;;
  esac
}

fail() { echo "NG $*"; [ -n "${TMPD:-}" ] && rm -rf "$TMPD"; exit 3; }
# node（Windows の node.exe）へ渡すパスは Windows の形に（Git Bash の MSYS_NO_PATHCONV=1 で /c/… のまま渡るため）
np() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

main() {
  export MSYS_NO_PATHCONV=1 AWS_PAGER=""
  export AWS_RETRY_MODE=${AWS_RETRY_MODE:-standard} AWS_MAX_ATTEMPTS=${AWS_MAX_ATTEMPTS:-10}
  AWS_REAL=${AWS_CLI:-aws}; AWS=ro_aws
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  local LIB=$ROOT/ops/lib/infra-snapshot.cjs
  command -v node >/dev/null || { echo "node が無い"; return 2; }

  if [ "${1:-}" = diff ]; then
    [ $# = 3 ] && [ -f "$2" ] && [ -f "$3" ] || { usage; return 2; }
    node "$(np "$LIB")" diff "$(np "$2")" "$(np "$3")"; return $?
  fi
  [ $# = 2 ] || { usage; return 2; }
  local team=$1 label=$2
  [[ "$team" =~ ^team[1-6]$ ]] || { echo "チームは team1〜team6（今 $team）"; return 2; }
  [[ "$label" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || { echo "名札は英小文字・数字・-（今 $label）"; return 2; }

  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  local why; why=$(envmap_check "$team") || fail "$why"

  local out_dir=${TP_SNAPSHOT_OUT_DIR:-$ROOT/ops/.out/infra-snapshot}/$team
  mkdir -p "$out_dir" || { echo "出し先を作れない: $out_dir"; return 2; }
  TMPD=$(mktemp -d) || { echo "作業の置き場を作れない"; return 2; }
  local W=$TMPD
  echo "$team を写す（名札 $label・読むだけ）"

  q() { local f=$1; shift; aws_in "$team" "$@" --output json > "$W/$f" 2> "$W/$f.err" || fail "$* を読めない: $(head -c 300 "$W/$f.err" | tr -d '\r' | tr '\n' ' ')"; }

  # ECS
  q clusters.json ecs list-clusters --query 'clusterArns'
  local c s n=0 td
  for c in $(node "$(np "$LIB")" list "$(np "$W/clusters.json")"); do
    n=$((n + 1))
    q "svcarn-$n.json" ecs list-services --cluster "$c" --query 'serviceArns'
    printf '%s' "$c" > "$W/cluster-$n.name"
    local -a svcs=(); mapfile -t svcs < <(node "$(np "$LIB")" list "$(np "$W/svcarn-$n.json")")
    local i=0
    while [ $i -lt ${#svcs[@]} ]; do   # describe-services は1回に10まで
      q "svc-$n-$i.json" ecs describe-services --cluster "$c" --services "${svcs[@]:$i:10}" \
        --query 'services[].{name:serviceName,cluster:clusterArn,taskDefinition:taskDefinition,desired:desiredCount,running:runningCount,launchType:launchType,capacityProviders:capacityProviderStrategy,deployment:deploymentConfiguration,platformVersion:platformVersion,status:status}'
      i=$((i + 10))
    done
  done
  local k=0
  for td in $(node "$(np "$LIB")" taskdefs "$(np "$W")"); do
    k=$((k + 1))
    q "td-$k.json" ecs describe-task-definition --task-definition "$td" \
      --query 'taskDefinition.{arn:taskDefinitionArn,family:family,revision:revision,cpu:cpu,memory:memory,containers:containerDefinitions[].{name:name,image:image,cpu:cpu,memory:memory,memoryReservation:memoryReservation,essential:essential}}'
  done
  # 自動で増やす設定
  q scalable.json application-autoscaling describe-scalable-targets --service-namespace ecs \
    --query 'ScalableTargets[].{resource:ResourceId,dimension:ScalableDimension,min:MinCapacity,max:MaxCapacity,suspended:SuspendedState}'
  q policies.json application-autoscaling describe-scaling-policies --service-namespace ecs \
    --query 'ScalingPolicies[].{name:PolicyName,resource:ResourceId,type:PolicyType,targetTracking:TargetTrackingScalingPolicyConfiguration,stepScaling:StepScalingPolicyConfiguration}'
  # アラーム（定義だけ。状態は時刻で変わるので取らない）
  q alarms.json cloudwatch describe-alarms \
    --query '{metric:MetricAlarms[].{name:AlarmName,namespace:Namespace,metric:MetricName,statistic:Statistic,extendedStatistic:ExtendedStatistic,dimensions:Dimensions,period:Period,evaluationPeriods:EvaluationPeriods,datapointsToAlarm:DatapointsToAlarm,threshold:Threshold,comparison:ComparisonOperator,treatMissingData:TreatMissingData,actionsEnabled:ActionsEnabled,metrics:Metrics},composite:CompositeAlarms[].{name:AlarmName,rule:AlarmRule,actionsEnabled:ActionsEnabled}}'
  # ロググループの保存期間（中身は読まない）
  q logs.json logs describe-log-groups --query 'logGroups[].{name:logGroupName,retentionInDays:retentionInDays}'
  # むだの3つ（と、比べるための全部の ID と名札）
  q eips.json ec2 describe-addresses --query 'Addresses[].{id:AllocationId,associated:AssociationId,name:Tags[?Key==`Name`]|[0].Value}'
  q volumes.json ec2 describe-volumes --query 'Volumes[].{id:VolumeId,state:State,size:Size,name:Tags[?Key==`Name`]|[0].Value}'
  q snapshots.json ec2 describe-snapshots --owner-ids self --query 'Snapshots[].{id:SnapshotId,volume:VolumeId,name:Tags[?Key==`Name`]|[0].Value}'

  local ts file
  ts=$(date +%Y%m%d-%H%M%S)
  file=$out_dir/$label-$ts.json
  node "$(np "$LIB")" build "$(np "$W")" "$team" "$label" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(envmap_get "$team" account)" > "$file.tmp" \
    || { rm -f "$file.tmp"; fail "写しを組み立てられない"; }
  mv "$file.tmp" "$file" || fail "写しを書けない: $file"
  rm -rf "$TMPD"
  node "$(np "$LIB")" summary "$(np "$file")"
  echo "写した: $file"
  return 0
}

main "$@"
