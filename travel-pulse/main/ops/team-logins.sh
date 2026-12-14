#!/usr/bin/env bash
# チームごとのログイン（入口のパスワード・管理画面・ホテル側の画面）をまとめて作る／揃える（12/9 藤原さん「手でやるのはしんどい」）。
# 環境を立て直すとログインは消えるので、大会の直前にもう一度流せるように、表（ファイル）から何度でも同じ形に揃える。
#   ops/team-logins.sh apply <表のファイル> [環境...]   … 表の行（環境を指定すればその環境だけ）を作る・揃える
#   ops/team-logins.sh check <表のファイル> [環境...]   … 入口・2つのログインが通るかだけ確かめる（何も変えない）
# 表は TAB 区切りで1行1環境（# で始まる行は飛ばす）。**パスワードが入るのでリポジトリの外か ops/.out/（git に入らない）に置く**：
#   環境  入口のID  入口のパス  管理画面のID  管理画面のパス  ホテル側のID  ホテル側のパス  ホテル側の会社コード
#   team1 team01ID  <入口パス>  team01ID      <管理パス>      team01-hotel  <掲載パス>      VELTORIA
# ホテル側は「ID・パス・会社コード」の3列を続けて何社でも並べられる（12/10 藤原さん「全事業者のログインを作っておく」）：
#   team1 team01ID  <入口パス>  team01ID  <管理パス>  veltoria <パス> VELTORIA  miora <パス> MIORA  …
# 入口・管理画面を今のまま触らない環境（team6 など）は、その2列を「-」にする（作らない・確かめない）
# パスワードは画面・ログ・引数に出さない（道具へは標準入力で渡す。AWS CLI の admin-set-user-password だけは引数になる＝この PC の中だけ）。
# 管理画面とホテル側は「初回にパスワードを決め直す」を省くため、作った後に恒久のパスワードにする。
# 決まり：ops/lib/pwrule.sh（Cognito と同じ）。台帳：docs/contest-register.md「ログイン」
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck source=lib/envmap.sh
. "$ROOT/ops/lib/envmap.sh"
# shellcheck source=lib/pwrule.sh
. "$ROOT/ops/lib/pwrule.sh"
AWS=${AWS_CLI:-aws}
export MSYS_NO_PATHCONV=1

usage() { echo "使い方: ops/team-logins.sh apply|check <表のファイル> [環境...]"; exit 2; }
cmd=${1:-}; file=${2:-}
case "$cmd" in apply|check) ;; *) usage ;; esac
[ -n "$file" ] || usage
shift 2
[ -r "$file" ] || { echo "表のファイルを読めない: $file"; exit 2; }
# リポジトリの中で git に入る場所なら止める（パスワードを commit させない）
if git -C "$ROOT" ls-files --error-unmatch -- "$file" >/dev/null 2>&1 || { case "$(cd "$(dirname "$file")" && pwd)" in "$ROOT"/ops/.out*) false ;; "$ROOT"*) true ;; *) false ;; esac; }; then
  echo "表がリポジトリの中（ops/.out 以外）にある。パスワードが commit されないよう、リポジトリの外か ops/.out/ に置く: $file"; exit 2
fi
envmap_load || exit 2

only=" $* "
ok=0; ng=0
say_ok() { echo "OK  $1"; ok=$((ok+1)); }
say_ng() { echo "NG  $1"; ng=$((ng+1)); }

# 環境ごとに AWS の profile・region を切り替える（サブシェルで使う）
use_env() {
  local e=$1 prof region why
  prof=$(envmap_get "$e" profile); region=$(envmap_get "$e" region)
  [ "$prof" = - ] || export AWS_PROFILE=$prof
  export AWS_REGION=$region AWS_DEFAULT_REGION=$region
  why=$(envmap_check "$e") || { echo "止めました: $why"; return 2; }
}
pool_id() { "$AWS" cognito-idp list-user-pools --max-results 60 --query "UserPools[?Name=='tp-$1'].Id | [0]" --output text | tr -d '\r\n'; }
# 参加者の画面のクライアント（tp-<環境>-web）。運営用（tp-<環境>-ops。秘密つき）もあるので名前で選ぶ（[0] だと取り違える）
client_id() { "$AWS" cognito-idp list-user-pool-clients --user-pool-id "$1" --max-results 60 --query "UserPoolClients[?ClientName=='tp-$2-web'].ClientId | [0]" --output text | tr -d '\r\n'; }
edge_url() {
  local d
  d=$("$AWS" cloudfront list-distributions --query "DistributionList.Items[?Comment=='TRAVEL-PULSE tp-$1 entrance'].DomainName | [0]" --output text | tr -d '\r\n')
  [ -n "$d" ] && [ "$d" != None ] && printf 'https://%s' "$d"
}
# Cognito でログインし、CloudFront 経由で /api/admin/me の role を返す（トークン・パスワードは出さない）
role_via_edge() {
  local url=$1 cid=$2 user=$3 pw=$4 tok
  tok=$("$AWS" cognito-idp initiate-auth --client-id "$cid" --auth-flow USER_PASSWORD_AUTH \
        --auth-parameters "USERNAME=$user,PASSWORD=$pw" --query 'AuthenticationResult.AccessToken' --output text 2>/dev/null | tr -d '\r\n')
  [ ${#tok} -gt 100 ] || { echo "login-failed"; return 1; }
  curl -s -m 20 -H "Authorization: Bearer $tok" "$url/api/admin/me" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(j.role+(j.operator?"/"+j.operator:""))}catch{console.log("unreadable")}})'
}

do_env() {
  # 引数：環境 入口のID 入口のパス 管理画面のID 管理画面のパス、続けて ホテル側の「ID パス 会社コード」を何組でも
  local e=$1 eu=$2 ep=$3 au=$4 ap=$5
  shift 5
  local -a hus=() hps=() ops=()
  while [ $# -ge 3 ]; do hus+=("$1"); hps+=("$2"); ops+=("$3"); shift 3; done
  use_env "$e" || { say_ng "$e: 環境の確かめで止まった"; return; }
  local p i
  for p in "$ep" "$ap" "${hps[@]}"; do
    [ "$p" = - ] && continue
    pw_rule_ok "$p" || { say_ng "$e: パスワードが決まり（$PW_RULE_TEXT）に合わない列がある（値は出さない）"; return; }
  done
  for i in "${!hus[@]}"; do
    [ "$au" != "${hus[$i]}" ] || { say_ng "$e: 管理画面とホテル側に同じ ID は使えない（本部と事業者は別の人）"; return; }
  done
  local pool cid url
  pool=$(pool_id "$e"); [ -n "$pool" ] && [ "$pool" != None ] || { say_ng "$e: ユーザープール tp-$e が無い（立っていない？）"; return; }
  cid=$(client_id "$pool" "$e"); [ -n "$cid" ] && [ "$cid" != None ] || { say_ng "$e: アプリのクライアントが無い"; return; }
  url=$(edge_url "$e") || { say_ng "$e: 入口（CloudFront）が無い（TF_VAR_edge_auth=true で反映したか）"; return; }

  if [ "$cmd" = apply ]; then
    if [ "$eu" != - ]; then
      printf '%s\n%s\n' "$ep" "$ep" | bash "$ROOT/ops/edge-pass.sh" set "$e" "$eu" >/dev/null 2>&1 \
        && say_ok "$e: 入口のパスワードを登録（ID $eu）" || say_ng "$e: 入口のパスワードを登録できない（ops/edge-pass.sh set $e $eu を手で流して理由を見る）"
    fi
    if [ "$au" != - ]; then
      # 管理画面の人（本部＝staff）。teams.sh admin-add は運営アカウントの state を読むので、ここでは Cognito に直接作る
      if ! "$AWS" cognito-idp admin-get-user --user-pool-id "$pool" --username "$au" >/dev/null 2>&1; then
        "$AWS" cognito-idp admin-create-user --user-pool-id "$pool" --username "$au" --message-action SUPPRESS >/dev/null 2>&1 \
          || say_ng "$e: 管理画面 $au を作れない"
      fi
      if "$AWS" cognito-idp admin-list-groups-for-user --user-pool-id "$pool" --username "$au" --query 'Groups[].GroupName' --output text 2>/dev/null | tr '\t' '\n' | grep -qE '^(op-.*|partner)$'; then
        say_ng "$e: $au は事業者のグループに入っている（本部にしない）"
      else
        "$AWS" cognito-idp admin-add-user-to-group --user-pool-id "$pool" --username "$au" --group-name staff >/dev/null 2>&1 || say_ng "$e: $au を staff に入れられない"
      fi
      "$AWS" cognito-idp admin-set-user-password --user-pool-id "$pool" --username "$au" --password "$ap" --permanent >/dev/null 2>&1 \
        || say_ng "$e: $au のパスワードを設定できない"
    fi
    for i in "${!hus[@]}"; do
      printf '%s\n' "${hps[$i]}" | bash "$ROOT/ops/partner.sh" add "${hus[$i]}" "${ops[$i]}" "$e" >/dev/null 2>&1 \
        || say_ng "$e: ホテル側 ${hus[$i]} を作れない（ops/partner.sh add ${hus[$i]} ${ops[$i]} $e を手で流して理由を見る）"
      "$AWS" cognito-idp admin-set-user-password --user-pool-id "$pool" --username "${hus[$i]}" --password "${hps[$i]}" --permanent >/dev/null 2>&1 \
        || say_ng "$e: ${hus[$i]} のパスワードを設定できない"
    done
    [ "$eu" = - ] || sleep 5   # 入口のパスワードが CloudFront に行き渡るのを少し待つ
  fi

  # 確かめ：入口・管理画面（hq）・ホテル側（partner/会社）
  local c r
  if [ "$eu" != - ]; then
    for i in 1 2 3 4 5 6 7 8 9 10 11 12; do c=$(curl -s -o /dev/null -w '%{http_code}' -m 20 -u "$eu:$ep" "$url/"); [ "$c" = 200 ] && break; sleep 5; done
    [ "$c" = 200 ] && say_ok "$e: 入口に入れる（$url）" || say_ng "$e: 入口に入れない（$c）"
  fi
  c=$(curl -s -o /dev/null -w '%{http_code}' -m 20 "$url/"); [ "$c" = 401 ] && say_ok "$e: パスワードなしは断られる" || say_ng "$e: パスワードなしで $c"
  if [ "$au" != - ]; then
    r=$(role_via_edge "$url" "$cid" "$au" "$ap"); [ "$r" = hq ] && say_ok "$e: 管理画面に $au で入れる（本部）" || say_ng "$e: 管理画面 $au（$r）"
  fi
  for i in "${!hus[@]}"; do
    r=$(role_via_edge "$url" "$cid" "${hus[$i]}" "${hps[$i]}"); [ "$r" = "partner/${ops[$i]}" ] && say_ok "$e: ホテル側に ${hus[$i]} で入れる（${ops[$i]}）" || say_ng "$e: ホテル側 ${hus[$i]}（$r。掲載施設向け画面が off なら TF_VAR_partner_portal=true で反映）"
  done
}

seen=0
exec 3<"$file"   # 中の aws・curl が表を読み進めないよう、表は 3 番から読む
while IFS=$'\t' read -r -u 3 -a f || [ ${#f[@]} -gt 0 ]; do
  [ ${#f[@]} -gt 0 ] || continue
  last=$((${#f[@]} - 1)); f[$last]=${f[$last]%$'\r'}
  e=${f[0]}
  case "$e" in ''|'#'*) f=(); continue ;; esac
  case "$e" in master|team[1-6]) ;; *) say_ng "表に知らない環境: $e"; f=(); continue ;; esac
  [ "$only" = "  " ] || [[ "$only" == *" $e "* ]] || { f=(); continue; }
  n=${#f[@]}
  [ "$n" -ge 8 ] && [ $(( (n - 5) % 3 )) = 0 ] || { say_ng "$e: 表の列が「5＋3の倍数」（8・11・14…）でない（TAB 区切り）"; f=(); continue; }
  seen=1
  do_env "${f[@]}"
  f=()
done
exec 3<&-
[ "$seen" = 1 ] || say_ng "表に対象の行が無い"
echo "結果: OK $ok / NG $ng"
[ "$ng" = 0 ]
