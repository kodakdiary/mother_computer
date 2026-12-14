#!/usr/bin/env bash
# 新しいアカウントの点検（チーム別アカウント案 P5。docs/plan-accounts.md・docs/acct-arrival-runbook.md）。見るだけ・AWS を変えない
#   ops/acct-check.sh <team1〜6> [--tag <アプリの版>]
# ops/envs.conf でその環境を新しいアカウントに書き換えた後に流す。1つでも NG なら 1（立てる計画に進まない）
#   ・対応表の形（運営アカウントの外・プロファイルあり・東京）と、そのプロファイルで入るアカウント・その名前（mc-techcon-2026-<環境>）
#   ・Fargate の空き（上限−使用中。立てるのに 2 vCPU 使う）・VPC の数の上限（1つ使う）。読めなければ NG
#   ・運営アカウントのアプリの置き場にその版があり、取り出しの許可がこの環境のタスク実行ロールを指しているか
#   ・同じ名前（tp-<環境>）の資源がまだ無いか（別の誰かが先に作っていないか）
# AWS_CLI で aws を差し替えられる（ops/test/acct-check-test.sh）
set -uo pipefail
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  AWS=${AWS_CLI:-aws}
  export AWS_PAGER="" MSYS_NO_PATHCONV=1
  local E=${1:-}; shift || true
  case "$E" in team[1-6]) ;; *) echo "使い方: ops/acct-check.sh <team1〜6> [--tag <版>]"; return 2 ;; esac
  local tag=ff61131
  while [ $# -gt 0 ]; do
    case "$1" in --tag) tag=${2:-}; shift 2 ;; *) echo "知らない引数: $1"; return 2 ;; esac
  done
  [[ "$tag" =~ ^[0-9a-f]{7,40}$ ]] || { echo "--tag の形が違う: $tag"; return 2; }
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  local acct ops prof region bad=0 why
  acct=$(envmap_get "$E" account); ops=$(envmap_get ops account); prof=$(envmap_get "$E" profile); region=$(envmap_get "$E" region)
  ok() { echo "OK  $*"; }
  ng() { echo "NG  $*"; bad=1; }
  echo "== $E（対応表: $acct・$region・プロファイル $prof）"
  # ① 対応表の形
  [ "$acct" != "$ops" ] || { ng "対応表の $E がまだ運営アカウント（$ops）。ops/envs.conf の $E の行を新しいアカウントに書き換えてから"; return 1; }
  [ "$prof" != - ] && ok "プロファイルが書いてある" || ng "新しいアカウントの行はプロファイルを書く（「-」だと運営の認証で作りにいく）"
  [ "$region" = ap-northeast-1 ] && ok "リージョンが東京" || ng "リージョンは ap-northeast-1 だけ"
  [ "$bad" = 0 ] || return 1
  # ② 入れているか（両方）
  why=$(envmap_check ops) && ok "運営アカウントに入れている（$ops）" || ng "$why"
  why=$(envmap_check "$E") && ok "新しいアカウントに入れている（$acct）" || ng "$why"
  [ "$bad" = 0 ] || return 1
  # ID だけでなく名前でも確かめる（誤った ID と、その ID に入るプロファイルを組で書くと、上の確かめは通ってしまう。12/6 GPT の指摘）。
  # 名前は岩田さんの付け方（mc-techcon-2026-team1〜6。12/6 に team2 で実測）。読めなければ NG
  local nm want="mc-techcon-2026-$E"
  nm=$(aws_in "$E" account get-account-information --query AccountName --output text 2>/dev/null) || nm=""
  nm=${nm//[[:space:]]/}
  [ "$nm" = "$want" ] && ok "アカウント名が $want（$acct）" || ng "アカウント名が $want ではない（${nm:-読めない}）。ops/envs.conf の $E の ID が岩田さんの作った $want か確かめる"
  [ "$bad" = 0 ] || return 1
  # ③ 上限と空き。読めなければ「確かめられない」＝NG（既定値に切り替えない：権限が足りないまま合格させない。12/5 GPT の指摘）
  local v used
  v=$(aws_in "$E" service-quotas get-service-quota --service-code fargate --quota-code L-3032A538 --query 'Quota.Value' --output text 2>/dev/null) || v=""
  v=${v//[[:space:]]/}; v=${v%%.*}
  # 使っている量（vCPU）：この上限の使用量の指標（get-service-quota の UsageMetric と同じ AWS/Usage・Resource=vCPU。Resource=OnDemand はタスクの数で別物。12/5 実測）。直近1時間の最大。データが無い＝使っていない（新しいアカウント）
  local t0 t1
  # 1時間前を作れない date（BSD 等）で幅0の期間にすると、データ無し＝0 として合格してしまう。作れなければ「読めない」にする
  t1=$(date -u +%Y-%m-%dT%H:%M:%SZ); t0=$(date -u -d '-1 hour' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) || t0=""
  used=$(aws_in "$E" cloudwatch get-metric-statistics --namespace AWS/Usage --metric-name ResourceCount \
    --dimensions Name=Service,Value=Fargate Name=Type,Value=Resource Name=Resource,Value=vCPU Name=Class,Value=Standard/OnDemand \
    --start-time "$t0" --end-time "$t1" --period 300 --statistics Maximum --query 'max(Datapoints[].Maximum)' --output text 2>/dev/null) || used="err"
  [ -n "$t0" ] && [ "$t0" != "$t1" ] || used="err（時刻を作れない）"
  # 使用量は切り上げ（1.5 を 1 にすると空きを多く見積もる）。上限は切り捨て
  used=${used//[[:space:]]/}; [ "$used" = None ] && used=0
  if [[ "$used" =~ ^([0-9]+)\.([0-9]+)$ ]]; then used=${BASH_REMATCH[1]}; [[ "${BASH_REMATCH[2]}" =~ [1-9] ]] && used=$((used + 1)); fi
  if [[ "$v" =~ ^[0-9]+$ && "$used" =~ ^[0-9]+$ ]]; then
    [ $((v - used)) -ge 2 ] && ok "Fargate の空き $((v - used)) vCPU（上限 ${v}・使用中 ${used}。立てるのに約 2 vCPU）" || ng "Fargate の空きが $((v - used)) vCPU（上限 ${v}・使用中 ${used}。2 以上が要る。上限の引き上げを岩田さんに）"
  else ng "Fargate の上限・使用量を確かめられない（上限 ${v:-読めない}・使用中 ${used}。service-quotas・cloudwatch の権限）"; fi
  v=$(aws_in "$E" service-quotas get-service-quota --service-code vpc --quota-code L-F678F1CE --query 'Quota.Value' --output text 2>/dev/null) || v=""
  v=${v//[[:space:]]/}; v=${v%%.*}
  used=$(aws_in "$E" ec2 describe-vpcs --query 'length(Vpcs)' --output text 2>/dev/null) || used=""
  used=${used//[[:space:]]/}
  if [[ "$v" =~ ^[0-9]+$ && "$used" =~ ^[0-9]+$ ]]; then [ "$used" -lt "$v" ] && ok "VPC は ${used}/${v} 個（1つ足せる）" || ng "VPC が上限（${used}/${v}）"
  else ng "VPC の上限・数を確かめられない"; fi
  # ④ 運営アカウントのアプリの置き場に、その版があり、取り出しの許可がこの環境のタスク実行ロールを指しているか（運営アカウントで見る）。
  # 取り出しの許可は tp-<環境>-ecs-execution だけ（infra/shared）なので、運営の役割で取り出しを試すと断られるのが正しい。
  # 実際に取り出せたかは、立てた後に ECS のタスクが動くこと（ops/teams.sh status）で確かめる
  local r d pol role="arn:aws:iam::$acct:role/tp-$E-ecs-execution"
  for r in api web; do
    d=$(aws_in ops ecr describe-images --repository-name "travel-pulse/$r" --image-ids "imageTag=$tag" --query 'length(imageDetails)' --output text 2>&1)
    d=${d//$'\r'/}
    [ "$d" = 1 ] && ok "置き場に travel-pulse/$r:$tag がある" || ng "置き場に travel-pulse/$r:$tag が無い・読めない: $(echo "$d" | tail -1)"
    # JSON として文ごとに見る（文字列が含まれるかだけでは、別の広い許可が混ざっていても通る。12/5 GPT の指摘）
    pol=$(aws_in ops ecr get-repository-policy --repository-name "travel-pulse/$r" --query policyText --output text 2>&1)
    # Windows の node は /c/... の場所を読めない（MSYS_NO_PATHCONV で変換も止めている）ので、Windows 形式に直して渡す
    local js="$ROOT/ops/lib/check-ecr-policy.cjs"; command -v cygpath >/dev/null 2>&1 && js=$(cygpath -w "$js")
    d=$(printf '%s' "$pol" | node "$js" "$acct" "$role" 2>&1)
    if [ "$d" = OK ]; then
      ok "置き場 travel-pulse/$r の取り出しの許可は、チームの実行ロールだけ（$E のロールを含む）"
    else
      ng "置き場 travel-pulse/$r の取り出しの許可が想定と違う（ops/envs.conf の $E の行を入れて infra/shared を反映したか）: $d"
    fi
  done
  # ⑤ 同じ名前の資源がまだ無いか（新しいアカウントは空のはず。あれば誰かが先に作った＝state の外の資源）
  local n
  # 種類を絞る：タグの検索は、消した Cognito・止めたタスク定義・INACTIVE のクラスタも返し続ける（12/5 運営アカウントの team2 で実測：
  # 立っていないのに 17 個）。消えた後に残らない種類（VPC・DB・キャッシュ・LB）だけを見る（ops/teams.sh status と同じ）
  n=$(aws_in "$E" resourcegroupstaggingapi get-resources --tag-filters "Key=Stack,Values=$E" --resource-type-filters ec2:vpc rds:db elasticache:replicationgroup elasticloadbalancing:loadbalancer --query 'length(ResourceTagMappingList)' --output text 2>/dev/null) || n=""
  n=${n//$'\r'/}
  if [[ "$n" =~ ^[0-9]+$ ]]; then [ "$n" = 0 ] && ok "Stack=$E のタグの VPC・DB・キャッシュ・LB はまだ無い" || ng "Stack=$E のタグの資源が ${n} 個ある（ops/teams.sh gone $E で中身を見る）"
  else ng "タグで資源を探せない"; fi
  [ "$bad" = 0 ] && echo "結果: 点検に合格（$E を立てる計画に進める: ops/teams.sh plan $E --tag $tag --ip …）" || { echo "結果: NG あり（上の NG を直してから）"; return 1; }
}
main "$@"; exit $?
