# 環境とアカウントの対応表（ops/envs.conf）を読む部品。運営の道具（teams.sh・reset.sh・score.sh・partner.sh）が source する。
# 使う側は先に AWS（aws の場所。偽物に差し替え可）を決めておく。表の場所は TP_ENVS_CONF で差し替えられる（検査用）。
#
#   envmap_load                 表を読んで形を検査する（だめなら 2 を返す。表が壊れたまま動かない）
#   envmap_get <名前> <項目>    account / region / profile を出す
#   aws_in <名前> <aws の引数…> その名前のアカウント・リージョン・プロファイルで aws を呼ぶ
#   envmap_check <名前>         今その名前のプロファイルで入っているアカウントが表の値かを確かめる（違えば理由を出して 1）。運営アカウントの外は名前も確かめる
#
# 運営アカウントの外の行は、確認済みの ID の一覧（ops/acct-confirmed.conf。TP_ACCT_CONFIRMED で差し替え＝検査用）と一致しないと読み込まない
#
# bash 4 の連想配列を使う（Git Bash は bash 5）

# Windows の aws（CLI v2）は、出力をファイルや管に流すと日本語を Shift-JIS で書く（12/13 朝：年表の道具が
# 見張りの説明文「運営の見張り…」で JSON を読めず止まった。「表」等の2バイト目が \ になり JSON が壊れる）。
# PYTHONUTF8=1 で UTF-8 にそろう（PYTHONIOENCODING では直らない）。aws を呼ぶ道具はみなこの部品を通すのでここで1回
export PYTHONUTF8=1

declare -gA ENVMAP_ACCOUNT=() ENVMAP_REGION=() ENVMAP_PROFILE=()
ENVMAP_NAMES="ops master team1 team2 team3 team4 team5 team6"

envmap_load() {
  local root; root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
  local f=${TP_ENVS_CONF:-$root/ops/envs.conf}
  [ -f "$f" ] || { echo "環境とアカウントの対応表が無い: $f" >&2; return 2; }
  ENVMAP_ACCOUNT=() ENVMAP_REGION=() ENVMAP_PROFILE=()
  local n=0 name acct region prof extra line
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%%#*}; line=${line//$'\r'/}; line=${line#$'\xef\xbb\xbf'}   # Windows の改行と、メモ帳が先頭に付ける BOM を取る
    [ -z "${line//[[:space:]]/}" ] && continue
    n=$((n+1))
    read -r name acct region prof extra <<<"$line"
    case " $ENVMAP_NAMES " in *" $name "*) ;; *) echo "対応表の $n 行目: 知らない名前 $name（$ENVMAP_NAMES）" >&2; return 2 ;; esac
    [ -z "${ENVMAP_ACCOUNT[$name]+x}" ] || { echo "対応表: $name が2回ある" >&2; return 2; }
    [[ "$acct" =~ ^[0-9]{12}$ ]] || { echo "対応表: $name のアカウント ID が12桁の数字でない（$acct）" >&2; return 2; }
    [[ "$region" =~ ^[a-z]{2}-[a-z]+-[0-9]$ ]] || { echo "対応表: $name のリージョンの形が違う（$region）" >&2; return 2; }
    [[ "$prof" == - || "$prof" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "対応表: $name のプロファイルの形が違う（$prof）" >&2; return 2; }
    [ -z "${extra:-}" ] || { echo "対応表: $name の行に余分な列がある（$extra）" >&2; return 2; }
    ENVMAP_ACCOUNT[$name]=$acct; ENVMAP_REGION[$name]=$region; ENVMAP_PROFILE[$name]=$prof
  done < "$f"
  for name in $ENVMAP_NAMES; do
    [ -n "${ENVMAP_ACCOUNT[$name]+x}" ] || { echo "対応表に $name の行が無い" >&2; return 2; }
  done
  # 運営アカウントの外の行は、確認済みの ID と一致すること（誤った ID とその ID に入るプロファイルを組で書くと、入れているかの確かめは通る。
  # 名前は変えられるので名前だけでも足りない。12/7 GPT の再レビュー）。一覧が無い・読めないときも止める
  local cf=${TP_ACCT_CONFIRMED:-$root/ops/acct-confirmed.conf}
  for name in $ENVMAP_NAMES; do
    [ "${ENVMAP_ACCOUNT[$name]}" = "${ENVMAP_ACCOUNT[ops]}" ] && continue
    [ -f "$cf" ] || { echo "確認済みのアカウントの一覧が無い: $cf（$name が運営アカウントの外）" >&2; return 2; }
    tr -d '\r' < "$cf" | sed 's/#.*//' | awk -v n="$name" -v a="${ENVMAP_ACCOUNT[$name]}" '$1 == n && $2 == a { f = 1 } END { exit !f }' \
      || { echo "対応表: $name のアカウント ID ${ENVMAP_ACCOUNT[$name]} が確認済みの一覧（$cf）に無い。岩田さんが作った ID か確かめる（docs/acct-arrival-runbook.md 8.）" >&2; return 2; }
  done
  return 0
}

envmap_get() {
  local name=$1 field=$2
  case "$field" in
    account) printf '%s\n' "${ENVMAP_ACCOUNT[$name]:?対応表に $name が無い}" ;;
    region) printf '%s\n' "${ENVMAP_REGION[$name]:?対応表に $name が無い}" ;;
    profile) printf '%s\n' "${ENVMAP_PROFILE[$name]:?対応表に $name が無い}" ;;
    *) echo "envmap_get: 知らない項目 $field" >&2; return 2 ;;
  esac
}

# その環境の state の置き場（運営アカウントの state バケットの中の鍵）。teams.sh と participant-check.sh が使う（1か所で決める）。
# 運営アカウントの外の環境はアカウントごとに分ける（同じ名前の環境を別のアカウントで立て直しても混ざらない）
envmap_state_key() {
  local name=$1
  if [ "${ENVMAP_ACCOUNT[$name]:?対応表に $name が無い}" != "${ENVMAP_ACCOUNT[ops]:?対応表に ops が無い}" ]; then
    echo "teams-acct/${ENVMAP_ACCOUNT[$name]}/$name/terraform.tfstate"; return
  fi
  case "$name" in master) echo "master/terraform.tfstate" ;; *) echo "teams/$name/terraform.tfstate" ;; esac
}

# その名前のアカウントで aws を呼ぶ。プロファイルが「-」なら今の AWS_PROFILE のまま（今の使い方と同じ）
aws_in() {
  local name=$1; shift
  local region=${ENVMAP_REGION[$name]:?対応表に $name が無い} prof=${ENVMAP_PROFILE[$name]}
  if [ "$prof" = - ]; then
    AWS_REGION=$region AWS_DEFAULT_REGION=$region "$AWS" "$@"
  else
    AWS_PROFILE=$prof AWS_REGION=$region AWS_DEFAULT_REGION=$region "$AWS" "$@"
  fi
}

# 今その名前のプロファイルで入っているアカウントが、表の値かを確かめる
# 失敗（ログイン切れ・通信）も「違う」と同じく止める。aws の行末の \r（Windows）は取り除く
envmap_check() {
  local name=$1 got want
  want=${ENVMAP_ACCOUNT[$name]:?対応表に $name が無い}
  if ! got=$(aws_in "$name" sts get-caller-identity --query Account --output text 2>/dev/null); then
    local prof=${ENVMAP_PROFILE[$name]}; [ "$prof" = - ] && prof=${AWS_PROFILE:-techcon}   # 未設定なら運営の techcon を案内（export AWS_PROFILE=techcon も要る）
    echo "$name: AWS にログインしていない（プロファイル $prof。PowerShell なら & \"C:\\Program Files\\Amazon\\AWSCLIV2\\aws.exe\" sso login --profile $prof）"
    return 1
  fi
  got=${got//$'\r'/}; got=${got//[[:space:]]/}
  [ "$got" = "$want" ] || { echo "$name: 入っているアカウントが違う（今 $got・対応表 $want）。プロファイルか ops/envs.conf を確かめる"; return 1; }
  # 運営アカウントの外は名前も確かめる（岩田さんの付け方 mc-techcon-2026-<名前>）。反映・初期化・採点など全部の道具の必須にする（12/7 GPT の再レビュー：事前点検だけだった）。読めなければ止める
  if [ "$want" != "${ENVMAP_ACCOUNT[ops]}" ]; then
    local nm
    nm=$(aws_in "$name" account get-account-information --query AccountName --output text 2>/dev/null) || nm=""
    nm=${nm//[[:space:]]/}
    [ "$nm" = "mc-techcon-2026-$name" ] || { echo "$name: アカウント名が mc-techcon-2026-$name ではない（${nm:-読めない}）。ops/envs.conf の ID が岩田さんの作ったアカウントか確かめる"; return 1; }
  fi
  return 0
}
