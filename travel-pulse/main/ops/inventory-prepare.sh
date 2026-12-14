#!/usr/bin/env bash
# 予行開始前のみ。競技在庫を固定入力の空室数に合わせる。既存の予約・価格・期間を変更しない。
# AWSへの実行は全組共通入力のSHA・各組の通常APIタスク定義・更新内容を確認し、個別承認を得てから。
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
E=${1:-}
[[ $# = 5 && $E =~ ^team[1-6]$ && $5 = "--yes=$E" ]] || {
  echo '使い方 bash ops/inventory-prepare.sh teamN <在庫ファイル> <SHA256> <承認済みAPIタスク定義完全ARN> --yes=teamN' >&2
  exit 2
}
FILE=$2
SHA=$3
TD=$4
AWS=${AWS_CLI:-aws}
C=tp-$E
OUT=$ROOT/ops/.out/$E
export MSYS_NO_PATHCONV=1
# shellcheck source=lib/envmap.sh
. "$ROOT/ops/lib/envmap.sh"
# shellcheck source=lib/envlock.sh
. "$ROOT/ops/lib/envlock.sh"
# shellcheck source=lib/onetask.sh
. "$ROOT/ops/lib/onetask.sh"
envmap_load
REGION=$(envmap_get "$E" region)
ACCT=$(envmap_get "$E" account)
PROFILE=$(envmap_get "$E" profile)
prefix=arn:aws:ecs:$REGION:$ACCT:task-definition/$C-api:
[ "$REGION" = ap-northeast-1 ] && [ "$PROFILE" = "$C" ] && [[ "$TD" == "$prefix"* && ${TD#"$prefix"} =~ ^[1-9][0-9]*$ ]] || exit 2
export AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION AWS_PROFILE=$PROFILE
cli=$ROOT/ops/reset/inventory-release.mjs
if command -v cygpath >/dev/null; then cli=$(cygpath -m "$cli"); FILE=$(cygpath -m "$FILE"); fi
code=$(node "$cli" "$FILE" "$SHA" "$E" prepare)
node -e 'if (Date.now() >= Date.parse("2026-12-14T00:00:00+09:00")) throw Error("予行開始後は在庫を追加できません")'
envmap_check "$E"
mkdir -p "$OUT"
envlock_take "$OUT" "inventory-prepare $E"
trap 'envlock_release "$OUT"' EXIT
for record in reset.orig reset.unsafe reset.dbtask inventory.pending; do
  [ ! -e "$OUT/$record" ] || { echo "未完了記録 $record を確認してください" >&2; exit 2; }
done
live=$("$AWS" ecs describe-services --cluster "$C" --services api --query 'services[0].taskDefinition' --output text)
[ "${live%$'\r'}" = "$TD" ] || { echo "通常APIの版が異なります" >&2; exit 2; }
net=$("$AWS" ecs describe-services --cluster "$C" --services api --query 'services[0].networkConfiguration' --output json)
ov=$(onetask_overrides "$TD" "$code" '[{"name":"RESET_MODE","value":"prepare"}]')
[ "$(printf '%s' "$ov" | wc -c)" -le 8192 ] || { echo 'ECS上書きの上限を超えました' >&2; exit 2; }
printf '%s %s\n' "$TD" "$SHA" > "$OUT/inventory.pending"
arn=$("$AWS" ecs run-task --cluster "$C" --task-definition "$TD" --launch-type FARGATE --network-configuration "$net" \
  --overrides "$ov" --started-by inventory-prepare --query 'tasks[0].taskArn' --output text)
arn=${arn%$'\r'}
[[ $arn == "arn:aws:ecs:$REGION:$ACCT:task/$C/"* && ${arn##*/} =~ ^[a-f0-9]{32}$ ]] || exit 1
printf '%s\n' "$arn" >> "$OUT/inventory.pending"
"$AWS" ecs wait tasks-stopped --cluster "$C" --tasks "$arn"
[ "$(onetask_exit_code "$C" "$arn" api)" = 0 ] || exit 1
for i in 1 2 3; do
  line=$("$AWS" logs get-log-events --log-group-name "/$C/api" --log-stream-name "api/api/${arn##*/}" --query 'events[].message' --output text |
    tr '\t' '\n' | grep '^RESET_RESULT ' | tail -1) && break
  sleep 5
done
node -e '
  const [result,sha]=process.argv.slice(1);
  const r=JSON.parse(result);
  if (r.inventory_verified!==true || r.inventory_release_sha256!==sha || !/^[a-f0-9]{64}$/.test(r.inventory_catalog_sha256)) process.exit(1);
  console.log(sha,r.inventory_catalog_sha256);
' "${line#RESET_RESULT }" "$SHA" >> "$OUT/inventory.pending"
mv "$OUT/inventory.pending" "$OUT/inventory-${arn##*/}.ok"
echo "$E の予行用在庫を確認。証跡 inventory-${arn##*/}.ok"
