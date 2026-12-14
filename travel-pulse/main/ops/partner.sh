#!/usr/bin/env bash
# ホテル事業者のログイン（Cognito）を作る・見る道具（12/4 A 案）。事業者別の管理画面が on の環境で使う。
# 事業者のユーザーは「partner」と「op-<事業者コード>」の2つのグループだけに入れる。
#   - 本部（staff）に入っているユーザーは事業者にしない（staff が付いていると本部扱いになる＝app/api/src/auth.ts）
#   - 別の事業者（op-…）に入っているユーザーも止める（事業者は1人1社）
#   - 途中で失敗しても、もう一度流せば足りない分だけそろえる（パスワードは変えない）
# 使い方: ops/partner.sh add <ユーザー名> <事業者コード> <環境>   （仮パスワードを1回だけ入力・表示しない）
#         ops/partner.sh list <環境>
# 事業者コードは app/api/src/seed.ts の OPERATORS の code（例 VELTORIA）。打ち間違えると、そのユーザーはどの施設も見えない（安全側）
# AWS_CLI（既定 aws）を差し替えると偽物の AWS で試せる（ops/test/partner-test.sh）
set -uo pipefail

main() {
  export MSYS_NO_PATHCONV=1
  local AWS=${AWS_CLI:-aws}
  local cmd=${1:-}; shift || true
  case "$cmd" in
    add) [ $# = 3 ] || { echo "使い方: ops/partner.sh add <ユーザー名> <事業者コード> <環境>"; return 2; } ;;
    list) [ $# = 1 ] || { echo "使い方: ops/partner.sh list <環境>"; return 2; } ;;
    *) echo "使い方: ops/partner.sh add <ユーザー名> <事業者コード> <環境> | list <環境>"; return 2 ;;
  esac
  local env=${*: -1}
  case "$env" in master|team[1-6]) ;; *) echo "知らない環境: $env"; return 2 ;; esac
  # 環境とアカウントの対応表（ops/envs.conf）。以後の aws は、この環境のアカウント・リージョン・プロファイルで呼ぶ（docs/plan-accounts.md P1）
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  # shellcheck source=lib/pwrule.sh
  . "$ROOT/ops/lib/pwrule.sh"
  local prof why region; prof=$(envmap_get "$env" profile); region=$(envmap_get "$env" region)
  [ "$prof" = - ] || export AWS_PROFILE=$prof
  export AWS_REGION=$region AWS_DEFAULT_REGION=$region
  why=$(envmap_check "$env") || { echo "止めました: $why"; return 2; }
  local pool
  pool=$("$AWS" cognito-idp list-user-pools --max-results 60 --query "UserPools[?Name=='tp-$env'].Id | [0]" --output text) || { echo "ユーザープールを読めない"; return 1; }
  [ -n "$pool" ] && [ "$pool" != None ] || { echo "$env のユーザープールが無い（立っていない）"; return 2; }

  if [ "$cmd" = list ]; then
    local users u
    users=$("$AWS" cognito-idp list-users-in-group --user-pool-id "$pool" --group-name partner --query 'Users[].Username' --output text 2>/dev/null) || { echo "partner のグループが無い（事業者のユーザーはいない）"; return 0; }
    for u in $users; do
      [ "$u" = None ] && continue
      echo "$u: $("$AWS" cognito-idp admin-list-groups-for-user --user-pool-id "$pool" --username "$u" --query 'Groups[].GroupName' --output text | tr '\t' ' ')"
    done
    return 0
  fi

  local user=$1 op=$2 og
  [[ "$user" =~ ^[a-z0-9][a-z0-9._-]{2,63}$ ]] || { echo "ユーザー名は英小文字・数字・. _ - で3〜64文字: $user"; return 2; }
  [[ "$op" =~ ^[A-Z0-9_-]{2,40}$ ]] || { echo "事業者コードは英大文字・数字・_ - （例 VELTORIA）: $op"; return 2; }
  og=op-$op
  # グループが無ければ作る（何度流しても同じ）
  local g
  for g in partner "$og"; do
    if ! "$AWS" cognito-idp get-group --user-pool-id "$pool" --group-name "$g" >/dev/null 2>&1; then
      "$AWS" cognito-idp create-group --user-pool-id "$pool" --group-name "$g" --description "hotel partner ($g)" >/dev/null || { echo "グループ $g を作れない"; return 1; }
      echo "グループ $g を作った"
    fi
  done
  if "$AWS" cognito-idp admin-get-user --user-pool-id "$pool" --username "$user" >/dev/null 2>&1; then
    local have
    have=$("$AWS" cognito-idp admin-list-groups-for-user --user-pool-id "$pool" --username "$user" --query 'Groups[].GroupName' --output text) || { echo "$user のグループを読めない"; return 1; }
    have=" $(printf '%s' "$have" | tr -d '\r' | tr '\t\n' '  ') "   # Windows の aws は行末に \r が付く（付いたままだと staff を見逃す。12/4 実 AWS で発見）
    case "$have" in *" staff "*) echo "止めた: $user は本部（staff）のユーザー。事業者にすると本部扱いのままになる。別のユーザー名で作る"; return 2 ;; esac
    local other; other=$(printf '%s' "$have" | tr ' ' '\n' | grep '^op-' | grep -vx "$og" | tr '\n' ' ')
    [ -z "$other" ] || { echo "止めた: $user は別の事業者（$other）に入っている。事業者は1人1社"; return 2; }
    echo "$user は既にある（パスワードは変えない）。足りないグループだけ入れる"
  else
    local pw
    IFS= read -rsp "仮パスワード（$PW_RULE_TEXT。本人が初回ログインで変える）: " pw; echo >&2
    pw_rule_ok "$pw" || { echo "仮パスワードが規則に合わない（$PW_RULE_TEXT）"; return 2; }
    "$AWS" cognito-idp admin-create-user --user-pool-id "$pool" --username "$user" --temporary-password "$pw" --message-action SUPPRESS >/dev/null || { unset pw; echo "$user を作れない"; return 1; }
    unset pw
    echo "$user を作った"
  fi
  for g in partner "$og"; do
    "$AWS" cognito-idp admin-add-user-to-group --user-pool-id "$pool" --username "$user" --group-name "$g" >/dev/null || { echo "$user を $g に入れられない。もう一度流すと足りない分だけ入れる"; return 1; }
  done
  # 入った後のグループを確かめる（partner と op-<事業者> の2つだけ）
  local final; final=$("$AWS" cognito-idp admin-list-groups-for-user --user-pool-id "$pool" --username "$user" --query 'Groups[].GroupName' --output text | tr -d '\r' | tr '\t' '\n' | grep -v '^$' | sort | tr '\n' ' ')
  [ "$final" = "$(printf '%s\n%s\n' "$og" partner | sort | tr '\n' ' ')" ] || { echo "NG: $user のグループが partner と $og の2つだけになっていない（$final）"; return 1; }
  echo "OK $env: $user は事業者 $op（グループ $final）"
  return 0
}
main "$@"; exit $?
