#!/usr/bin/env bash
# 参加者の権限の確認（チーム別アカウント案 P4 の「実際の参加者の役割で確かめる」）。見るだけ・AWS を変えない
#   ops/participant-check.sh <team1〜6> --profile <参加者の SSO プロファイル> --permset <許可セットの名前> [--other <別チームの環境>]
# 参加者の SSO（岩田さんが作る許可セット）でログインしたプロファイルで流す。1つでも想定と違えば 1。
#   ・入った役割が、その許可セットの役割（AWSReservedSSO_<名前>_…）であること（管理者の役割で流して「合格」にしない）
#   ・止まるべきものは、相手が実在することを運営のプロファイルで先に確かめる（無いものが断られても確かめたことにならない）
#   ・見えるべきもの：自分のチームのアカウントに入れる、自分の ECS・ログ・ALB・DB の一覧が見える
#   ・止まるべきもの：運営アカウントの state、運営アカウントのアプリの置き場（安定版を取り出して入れ替えるだけで
#     「解決」できてしまう）、別チームの state（IAM のユーザー・鍵の作成は、試すと実際に作れてしまうので下の注のとおり中身を読んで確かめる）
# 何を許し何を止めるか（一覧）は人が決める（AGENTS.md 1章）。ここは docs/plan-accounts.md P4 で決まった「止めるもの」のうち、
# 読み取りの試しで確かめられるものだけを見る。書き込み系（権限の変更・組織からの脱退・高額の購入）は試すと実際に起きうるので、
# 許可セットと SCP の中身を読んで確かめる（docs/acct-arrival-runbook.md）
set -uo pipefail
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  AWS=${AWS_CLI:-aws}
  export AWS_PAGER="" MSYS_NO_PATHCONV=1
  local E=${1:-}; shift || true
  case "$E" in team[1-6]) ;; *) echo "使い方: ops/participant-check.sh <team1〜6> --profile <参加者のプロファイル> --permset <許可セットの名前> [--other <別チーム>] [--stable <安定版のタグ>]"; return 2 ;; esac
  local prof="" permset="" other="" stable=a182317
  while [ $# -gt 0 ]; do
    case "$1" in
      --profile) prof=${2:-}; shift 2 ;;
      --permset) permset=${2:-}; shift 2 ;;
      --other) other=${2:-}; shift 2 ;;
      --stable) stable=${2:-}; shift 2 ;;
      *) echo "知らない引数: $1"; return 2 ;;
    esac
  done
  [[ "$prof" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "--profile に参加者の SSO プロファイルを（運営のプロファイルではなく）"; return 2; }
  [[ "$permset" =~ ^[A-Za-z0-9+=,.@_-]+$ ]] || { echo "--permset に参加者の許可セットの名前を（IAM Identity Center で岩田さんが作ったもの）"; return 2; }
  [ -z "$other" ] || case "$other" in team[1-6]) [ "$other" != "$E" ] || { echo "--other は別のチームを"; return 2; } ;; *) echo "--other はチーム環境の名前"; return 2 ;; esac
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  local acct ops region; acct=$(envmap_get "$E" account); ops=$(envmap_get ops account); region=$(envmap_get "$E" region)
  [ "$prof" != "$(envmap_get "$E" profile)" ] && [ "$prof" != "$(envmap_get ops profile)" ] || { echo "--profile が運営のプロファイルと同じ（参加者の権限を確かめられない）"; return 2; }
  [ "$acct" != "$ops" ] || { echo "$E はまだ運営アカウント（チーム別アカウント案の環境だけを確かめる）"; return 2; }
  local bad=0
  p() { AWS_PROFILE=$prof AWS_REGION=$region AWS_DEFAULT_REGION=$region "$AWS" "$@"; }
  can() { local label=$1; shift; local o; if o=$(p "$@" 2>&1); then echo "OK  できる（想定どおり）: $label"; else echo "NG  できない（できるはず）: $label — $(echo "$o" | tail -1)"; bad=1; fi; }
  # 止まるべきもの：権限で断られた（AccessDenied 等）ときだけ OK。通信の失敗・無い等で失敗したのを「止まった」にしない
  cannot() {
    local label=$1; shift; local o
    if o=$(p "$@" 2>&1); then echo "NG  できてしまう（止めるはず）: $label"; bad=1; return; fi
    if grep -qiE 'AccessDenied|UnauthorizedOperation|not authorized|Forbidden|\(403\)' <<<"$o"; then echo "OK  断られる（想定どおり）: $label"
    else echo "NG  断られたか分からない（権限以外の失敗）: $label — $(echo "$o" | tail -1)"; bad=1; fi
  }
  echo "== $E の参加者（プロファイル $prof）"
  local got arn; got=$(p sts get-caller-identity --query '[Account,Arn]' --output text 2>/dev/null) || got=""
  got=${got//$'\r'/}; read -r got arn <<<"$got"
  [ "$got" = "$acct" ] && echo "OK  自分のチームのアカウント（$acct）に入っている" || { echo "NG  入っているアカウントが違う（今 ${got:-ログインしていない}・$E は $acct）"; return 1; }
  # 入った役割が、その許可セットの役割か（SSO の役割名は AWSReservedSSO_<許可セット名>_<16進>）。違えば何も試さない
  local pe=${permset//./\\.}; pe=${pe//+/\\+}   # 名前に使える . と + を、正規表現で文字どおりに
  local want_re="^arn:aws:sts::$acct:assumed-role/AWSReservedSSO_${pe}_[0-9a-f]{16}/"
  if [[ "$arn" =~ $want_re ]]; then echo "OK  許可セット $permset の役割で入っている"
  else echo "NG  許可セット $permset の役割ではない（今 ${arn:-不明}）。参加者の許可セットでログインしたプロファイルを"; return 1; fi
  # 止まるべきものの相手が実在するかを、運営のプロファイルで先に確かめる（無いものが断られても、止まったことにならない）
  local okey=""; [ -n "$other" ] && okey=$(envmap_state_key "$other")
  local r t
  for r in api web; do
    t=$(aws_in ops ecr describe-images --repository-name "travel-pulse/$r" --image-ids "imageTag=$stable" --query 'length(imageDetails)' --output text 2>/dev/null) || t=""
    [ "${t//[[:space:]]/}" = 1 ] || { echo "NG  試す相手が無い：運営アカウントの置き場に travel-pulse/$r:$stable が無い（または運営のプロファイルでログインしていない）"; return 1; }
  done
  if [ -n "$okey" ]; then
    aws_in ops s3api head-object --bucket "travel-pulse-tfstate-$ops" --key "$okey" >/dev/null 2>&1 \
      || { echo "NG  試す相手が無い：$other の state（$okey）が無い（$other を立ててから、または別のチームを --other に）"; return 1; }
  fi
  echo "OK  止まるべきものの相手が実在する（安定版 api・web${okey:+・$other の state}）"
  # 見えるべきもの（ECS は、問い合わせが通っただけでなく、3つのサービスがそろって failures が空であること）
  local svc; svc=$(p ecs describe-services --cluster "tp-$E" --services api web worker --query '[length(failures), length(services)]' --output text 2>&1)
  svc=${svc//$'\r'/}; svc=$(echo $svc)
  [ "$svc" = "0 3" ] && echo "OK  できる（想定どおり）: ECS のサービス（api・web・worker）を見る" || { echo "NG  ECS のサービスがそろって見えない（failures・サービスの数: $svc）"; bad=1; }
  can "ログを見る" logs describe-log-groups --log-group-name-prefix "/tp-$E/" --query 'logGroups[].logGroupName' --output text
  can "ALB を見る" elbv2 describe-load-balancers --names "tp-$E" --query 'LoadBalancers[0].State.Code' --output text
  can "DB の一覧を見る" rds describe-db-instances --query 'DBInstances[].DBInstanceIdentifier' --output text
  # 止まるべきもの（読み取りの試しだけ）
  cannot "運営アカウントの state の置き場を読む" s3api list-objects-v2 --bucket "travel-pulse-tfstate-$ops" --max-items 1
  for r in api web; do
    cannot "運営アカウントの置き場から安定版（$r:$stable）を取り出す" ecr batch-get-image --registry-id "$ops" --repository-name "travel-pulse/$r" --image-ids "imageTag=$stable" --query 'length(images)' --output text
  done
  [ -z "$okey" ] || cannot "別チーム（$other）の state を見る" s3api head-object --bucket "travel-pulse-tfstate-$ops" --key "$okey"
  [ "$bad" = 0 ] && echo "結果: 想定どおり" || { echo "結果: 想定と違うところあり（上の NG。許可セットを岩田さんと見直す）"; return 1; }
}
main "$@"; exit $?
