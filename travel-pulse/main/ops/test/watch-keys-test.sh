#!/usr/bin/env bash
# teams.sh が受け付ける TF_VAR_watch の項目と、infra/modules/app-env/watch.tf の variable "watch" の項目が同じかを確かめる。
# 12/10：watch.tf に freeze_from・freeze_until を足したのに teams.sh の一覧が古く、team6 の予行の計画が止まった（同じことを繰り返さない）
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
tf=$(awk '/^variable "watch"/{f=1} f&&/optional\(/{sub(/^ */,""); sub(/ *=.*/,""); print} f&&/^}/{exit}' "$ROOT/infra/modules/app-env/watch.tf" | sort -u | paste -sd' ')
sh=$(grep -o 'const ok = new Set(\["on","tag"[^]]*\])' "$ROOT/ops/teams.sh" | grep -o '"[a-z_]*"' | tr -d '"' | sort -u | paste -sd' ')
if [ "$tf" = "$sh" ]; then echo "OK watch の項目が一致: $tf"; else echo "NG watch.tf: [$tf] / teams.sh: [$sh]"; exit 1; fi
