#!/usr/bin/env bash
# 採点の予行（ops/score.sh）が呼ぶ：使い捨ての採点用の管理者（Cognito の staff）を作り、負荷試験を3本流して、最後に必ず消す。
# パスワードは乱数で環境変数に入れるだけ（画面・ファイルに出さない）。出力は「== <環境>: <シナリオ>」の見出しのあとに負荷試験の表と結果
# 使い方: ops/score/run-load.sh <環境>
set -uo pipefail
export PYTHONUTF8=1   # Windows の aws が日本語を Shift-JIS で出すのを UTF-8 に（ops/lib/envmap.sh・12/13 朝）
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  export MSYS_NO_PATHCONV=1
  # POOL は後片付け（trap EXIT）が main の後で使うので local にしない（12/4 初期化の道具で同じ誤りがあった）
  local E=$1 URL n
  AWS=${AWS_CLI:-aws}   # 後片付け（trap EXIT）が main の後で使うので local にしない
  POOL=
  case "$E" in master|team[1-6]) ;; *) echo "知らない環境 $E"; return 2 ;; esac
  # 入口とユーザープールは、その環境のアカウントの AWS から名前で直接読む（score.sh がアカウントを確かめて AWS_PROFILE・リージョンを決めてある）。
  # terraform の output は使わない：チーム別アカウント案では state の置き場と資源のアカウントが別で、
  # 作業フォルダが前に付けた別の state を指したままだと、別の環境の入口を採点しうる（docs/plan-accounts.md P2）
  URL=$("$AWS" elbv2 describe-load-balancers --names "tp-$E" --query 'LoadBalancers[0].DNSName' --output text) || { echo "入口（ALB）を読めない"; return 1; }
  URL=${URL//[[:space:]]/}   # 行末の \r・改行（Windows の aws）を取る。DNS 名に空白は無い
  [[ "$URL" =~ ^[A-Za-z0-9.-]+\.elb\.amazonaws\.com$ ]] || { echo "入口（ALB）の名前の形が違う（$URL）"; return 1; }
  URL="http://$URL"
  POOL=$("$AWS" cognito-idp list-user-pools --max-results 60 --query "UserPools[?Name=='tp-$E'].Id" --output text) || { echo "ユーザープールを読めない"; return 1; }
  POOL=${POOL//$'\r'/}
  n=$(wc -w <<<"$POOL")
  [ "$n" = 1 ] || { echo "ユーザープール tp-$E がちょうど1つではない（$n 個）"; POOL=; return 1; }
  POOL=${POOL//[[:space:]]/}
  export LOADTEST_USERNAME=score-$(date +%s)-$RANDOM
  LOADTEST_PASSWORD="Sc-$(node -e "process.stdout.write(require('crypto').randomBytes(18).toString('base64url'))")-9a"; export LOADTEST_PASSWORD
  cleanup() { [ -n "$POOL" ] || return 0; "$AWS" cognito-idp admin-delete-user --user-pool-id "$POOL" --username "$LOADTEST_USERNAME" >/dev/null 2>&1 && echo "（採点用の管理者 $LOADTEST_USERNAME を消した）" || echo "注意：採点用の管理者 $LOADTEST_USERNAME を消せなかった（aws cognito-idp admin-delete-user で消す）"; }
  trap cleanup EXIT
  "$AWS" cognito-idp admin-create-user --user-pool-id "$POOL" --username "$LOADTEST_USERNAME" --message-action SUPPRESS >/dev/null || return 1
  "$AWS" cognito-idp admin-set-user-password --user-pool-id "$POOL" --username "$LOADTEST_USERNAME" --password "$LOADTEST_PASSWORD" --permanent || return 1
  "$AWS" cognito-idp admin-add-user-to-group --user-pool-id "$POOL" --username "$LOADTEST_USERNAME" --group-name staff || return 1
  cd "$ROOT/app/loadtest" || return 1
  local a rc=0
  for a in "browse --concurrency 10 --duration 20" "rush --clients 200 --quota 20 --starts-in 5" "check --days 60"; do
    echo "== $E: $a"
    # shellcheck disable=SC2086
    node run.ts $a --base "$URL" --allow-remote 2>&1 || rc=1   # 不合格でも次を流す（要約に合否を書く）
  done
  return 0
}
main "$@"; exit $?
