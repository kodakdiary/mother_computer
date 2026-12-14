#!/usr/bin/env bash
# 参加者のアプリのログイン（管理画面の本部・掲載施設向け）を見る・戻す・手で止める道具（台帳 L-88。docs/watch.md「13.」）。運営専用。
# 締め切り（12/18 0:00）に見張りが自動で止め、3:00 まで止め直す。その後も止めたまま（戻すのは採点の後に人がこの道具で）。
# 4:00 の採点は参加者と別の審査用ユーザー（judge-*。ops/judge-logins.sh）を使うので、採点の前に戻す必要は無い。
#   bash ops/app-logins.sh status  <team1〜6>          … 一覧のユーザーが有効か止まっているか（何も変えない）
#   bash ops/app-logins.sh enable  <team1〜6> [--yes]  … 戻す（採点の後）
#   bash ops/app-logins.sh disable <team1〜6> [--yes]  … 手で止める（見張りが動かなかったとき・予行。止めてからサインアウト）
# --yes が無ければ、変えるものを出すだけ。一覧は ops/watch/src/freeze.ts の1か所（審査用 judge-*・運営のユーザーは入っていない＝触らない）。
# AWS_CLI（既定 aws）を差し替えると偽物の AWS で試せる（ops/test/app-logins-test.sh）
set -uo pipefail

main() {
  export MSYS_NO_PATHCONV=1
  local AWS=${AWS_CLI:-aws}
  local usage="使い方: ops/app-logins.sh status|enable|disable <team1〜6> [--yes]"
  local cmd=${1:-} env=${2:-}
  case "$cmd" in status|enable|disable) ;; *) echo "$usage"; return 2 ;; esac
  case "$env" in team[1-6]) ;; *) echo "$usage（環境は team1〜6）"; return 2 ;; esac
  shift 2
  local yes=0 a
  for a in "$@"; do
    case "$a" in
      --yes) yes=1 ;;
      *) echo "$usage"; return 2 ;;
    esac
  done
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  local users
  users=$(cd "$ROOT" && node ops/watch/src/freeze-users.ts "$env") || { echo "一覧を読めない"; return 1; }
  users=${users//$'\r'/}
  [ -n "$users" ] || { echo "$env の一覧が空"; return 1; }
  # 環境とアカウントの対応表（ops/envs.conf）。以後の aws は、この環境のアカウント・リージョン・プロファイルで呼ぶ
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  local prof why region; prof=$(envmap_get "$env" profile); region=$(envmap_get "$env" region)
  [ "$prof" = - ] || export AWS_PROFILE=$prof
  export AWS_REGION=$region AWS_DEFAULT_REGION=$region
  why=$(envmap_check "$env") || { echo "止めました: $why"; return 2; }
  local pool
  pool=$("$AWS" cognito-idp list-user-pools --max-results 60 --query "UserPools[?Name=='tp-$env'].Id | [0]" --output text | tr -d '\r\n') || { echo "ユーザープールを読めない"; return 1; }
  [ -n "$pool" ] && [ "$pool" != None ] || { echo "$env のユーザープールが無い（立っていない）"; return 2; }

  local u st ng=0 changed=0
  for u in $users; do
    local out
    if out=$("$AWS" cognito-idp admin-get-user --user-pool-id "$pool" --username "$u" --query Enabled --output text 2>&1); then
      case "${out//[$'\r\n']/}" in True|true) st=有効 ;; False|false) st=止まっている ;; *) st="読めない（$out）" ;; esac
    elif [[ "$out" == *UserNotFoundException* ]]; then st=無い
    else st="読めない（${out//[$'\r\n']/ }）"; fi
    case "$st" in 読めない*) echo "NG $u: $st"; ng=$((ng+1)); continue ;; esac
    case "$cmd" in
      status) echo "$u: $st" ;;
      enable)
        if [ "$st" != 止まっている ]; then echo "$u: $st（そのまま）"; continue; fi
        if [ "$yes" = 0 ]; then echo "$u: 止まっている → 戻す（--yes で実行）"; continue; fi
        if "$AWS" cognito-idp admin-enable-user --user-pool-id "$pool" --username "$u" >/dev/null; then echo "$u: 戻した"; changed=$((changed+1)); else echo "NG $u: 戻せない"; ng=$((ng+1)); fi ;;
      disable)
        if [ "$st" != 有効 ]; then echo "$u: $st（そのまま）"; continue; fi
        if [ "$yes" = 0 ]; then echo "$u: 有効 → 止めてサインアウト（--yes で実行）"; continue; fi
        if "$AWS" cognito-idp admin-disable-user --user-pool-id "$pool" --username "$u" >/dev/null \
          && "$AWS" cognito-idp admin-user-global-sign-out --user-pool-id "$pool" --username "$u" >/dev/null; then
          echo "$u: 止めた"; changed=$((changed+1))
        else echo "NG $u: 止められない"; ng=$((ng+1)); fi ;;
    esac
  done
  [ "$cmd" = status ] || echo "結果: 変えた $changed・失敗 $ng$([ "$yes" = 0 ] && echo '（--yes が無いので何も変えていない）')"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
