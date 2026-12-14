#!/usr/bin/env bash
# 入口のパスワード（edge_auth。docs/edge-auth.md）を登録・確認する道具
# ユーザー名は既定でチーム名（例 team6）。3つ目に指定もできる（12/9：team01ID など）。パスワードは人が2回打つ（画面に出さない・引数に渡さない・ファイルに残さない）。
# KVS に置くのは「ユーザー名:パスワード」の sha256（16進）だけ。平文はどこにも置かない。
# 使い方: ops/edge-pass.sh set <環境> [ユーザー名]   （同じ環境でもう一度流すと上書き＝ユーザー名・パスワードの変更）
#         ops/edge-pass.sh check <環境>   （登録の有無だけ出す。値は出さない）
# AWS_CLI（既定 aws）を差し替えると偽物の AWS で試せる（ops/test/edge-pass-test.sh）
set -uo pipefail

main() {
  export MSYS_NO_PATHCONV=1
  local AWS=${AWS_CLI:-aws}
  local cmd=${1:-} env=${2:-}
  case "$cmd" in set|check) ;; *) echo "使い方: ops/edge-pass.sh set <環境> | check <環境>"; return 2 ;; esac
  local user=${3:-$env}
  { [ $# = 2 ] || { [ $# = 3 ] && [ "$cmd" = set ]; }; } || { echo "使い方: ops/edge-pass.sh set <環境> [ユーザー名] | check <環境>"; return 2; }
  [[ "$user" =~ ^[A-Za-z0-9_-]{1,32}$ ]] || { echo "ユーザー名は英数字・-・_ の32文字まで: $user"; return 2; }
  case "$env" in master|team[1-6]) ;; *) echo "知らない環境: $env"; return 2 ;; esac
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  # shellcheck source=lib/pwrule.sh
  . "$ROOT/ops/lib/pwrule.sh"
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  local prof region why; prof=$(envmap_get "$env" profile); region=$(envmap_get "$env" region)
  [ "$prof" = - ] || export AWS_PROFILE=$prof
  export AWS_REGION=$region AWS_DEFAULT_REGION=$region
  why=$(envmap_check "$env") || { echo "止めました: $why"; return 2; }

  local arn
  arn=$("$AWS" cloudfront list-key-value-stores --query "KeyValueStoreList.Items[?Name=='tp-$env-edge'].ARN | [0]" --output text) || { echo "KVS の一覧を読めない"; return 1; }
  arn=$(printf '%s' "$arn" | tr -d '\r\n')
  [ -n "$arn" ] && [ "$arn" != None ] || { echo "$env に入口のパスワードの KVS（tp-$env-edge）が無い（edge_auth が off か、まだ反映していない）"; return 2; }
  [[ "$arn" =~ ^arn:aws:cloudfront::[0-9]{12}:key-value-store/[A-Za-z0-9-]+$ ]] || { echo "KVS の ARN の形が想定と違う: $arn"; return 1; }

  if [ "$cmd" = check ]; then
    if "$AWS" cloudfront-keyvaluestore get-key --kvs-arn "$arn" --key cred >/dev/null 2>&1; then
      echo "OK $env: 入口のパスワードは登録済み（ユーザー名は登録した人だけが知っている）"
      return 0
    fi
    echo "NG $env: 入口のパスワードが未登録（この状態では誰も入れない）。ops/edge-pass.sh set $env"
    return 1
  fi

  local pw pw2 hash etag
  IFS= read -rsp "$env の入口のパスワード（$PW_RULE_TEXT。チームに配る）: " pw; echo >&2
  IFS= read -rsp "もう一度: " pw2; echo >&2
  [ "$pw" = "$pw2" ] || { unset pw pw2; echo "2回の入力が違う"; return 2; }
  unset pw2
  pw_rule_ok "$pw" || { unset pw; echo "パスワードが規則に合わない（$PW_RULE_TEXT）"; return 2; }
  [[ "$pw" != *:* ]] || { unset pw; echo "パスワードに「:」は使えない（Basic 認証の区切り）"; return 2; }
  hash=$(printf '%s:%s' "$user" "$pw" | sha256sum | cut -c1-64)
  unset pw
  [[ "$hash" =~ ^[0-9a-f]{64}$ ]] || { echo "sha256 を計算できない"; return 1; }

  etag=$("$AWS" cloudfront-keyvaluestore describe-key-value-store --kvs-arn "$arn" --query ETag --output text) || { echo "KVS の ETag を読めない"; return 1; }
  etag=$(printf '%s' "$etag" | tr -d '\r\n')
  [ -n "$etag" ] && [ "$etag" != None ] || { echo "KVS の ETag が空"; return 1; }
  "$AWS" cloudfront-keyvaluestore put-key --kvs-arn "$arn" --key cred --value "$hash" --if-match "$etag" >/dev/null || { echo "登録できない（別の人が同時に変えた？もう一度流す）"; return 1; }
  "$AWS" cloudfront-keyvaluestore get-key --kvs-arn "$arn" --key cred --query Value --output text 2>/dev/null | tr -d '\r\n' | grep -qx "$hash" || { echo "NG 登録した値を読み直せない"; return 1; }
  echo "OK $env: 入口のパスワードを登録した（ユーザー名 $user。反映まで数秒〜1分）"
}

main "$@"
