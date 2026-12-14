#!/usr/bin/env bash
# 参加者の AWS へのログイン（IAM Identity Center＝SSO）を準備・割り当て・外す道具。手順と流れは docs/sso-runbook.md。
# Identity Center を管理できるアカウント（会社の管理アカウント、または委任された管理者のアカウント）のプロファイルで流す。
#
#   ops/sso.sh prepare [--yes]                 許可セット tp-participant（AWS 管理の ReadOnlyAccess ＋ ops/policy/participant-permset.json）と、
#                                              グループ tp-team1〜6 をそろえる（tp-team6 は確かめ用）。何度流しても同じ。
#                                              許可セットが入っているアカウントのうち最新の中身が未反映のもの（前回の途中の失敗も）を1つずつ反映し直す
#   ops/sso.sh members <グループ> <ユーザー名…> [--yes]   ユーザー（Identity Center のユーザー名）をグループに入れる。入っていれば何もしない
#   ops/sso.sh assign [team…] [--yes]          グループ tp-teamN を teamN のアカウント（ops/envs.conf）に許可セットで割り当て、SUCCEEDED まで待つ。
#                                              省くと team1〜5（参考組への本番割当は禁止）。割り当て済みでも許可セットの反映が最新かを確かめ、未反映なら反映し直す
#   ops/sso.sh unassign [team…] [--yes]        その割り当てを外す（省くと team1〜5）
#   ops/sso.sh status [team…]                  チーム・アカウント・グループの人数・割り当て・許可セットの反映を一覧にする（省くと team1〜6）
#
# 変える操作は既定で「試し」（何をするかを出すだけ・AWS は読むだけ）。--yes を付けたときだけ変える。
# 運営アカウント（ops／master の行のアカウント＝481116707014）と、ops/envs.conf・ops/acct-confirmed.conf に無いアカウントには割り当てない。
# そうしたアカウントにこの許可セットが入っていたら、prepare・assign は何も変えずに NG、status も NG（反映し直しの対象にもしない）。
# 反映（provision）は SUCCEEDED を待ち、読み直して全部が最新と出るまで OK と言わない。
# プロファイルは TP_SSO_PROFILE（省くと今の AWS_PROFILE）。リージョンは ap-northeast-1 固定（Identity Center の置き場）。
# AWS_CLI（既定 aws）を差し替えると偽物の AWS で試せる（ops/test/sso-test.sh）。待ち方は TP_SSO_POLL（秒・既定 5）・TP_SSO_TRIES（回・既定 60）。
# 秘密の値は扱わない（パスワード・MFA は本人が招待メールから設定する。この道具は名前と ID だけを読む）
#
# 参加者操作の時刻は ops/contest/schedule.json。prepare・status は許可セットの開始前・夜間・最終締め切りの拒否を照合する。
# prepare は拒否の形が違う・最終締め切りが過ぎていれば何も変えずに NG（ops/lib/freeze.cjs。node が要る）。
# 予行（team6 だけ）：TP_FREEZE_REHEARSAL_AT=<UTC の ISO。今から24時間以内> を付けると、別の許可セット tp-participant-rehearsal を
# 最終締め切りを差し替え、開始前・夜間の拒否を外して作る。assign・unassign・status は team6 だけを扱う。
set -uo pipefail

PS_NAME=tp-participant
PS_DESC="TRAVEL-PULSE contest participant (ReadOnly + participant-permset.json)"
PS_SESSION=PT8H
RO_ARN=arn:aws:iam::aws:policy/ReadOnlyAccess
SSO_REGION=ap-northeast-1
ALL_TEAMS=""
CONTEST_TEAMS=""

usage() {
  cat <<'EOF'
使い方: ops/sso.sh prepare [--yes]
        ops/sso.sh members <tp-team1〜6> <ユーザー名…> [--yes]
        ops/sso.sh assign [参加チーム…] [--yes]     （省くと team1〜5）
        ops/sso.sh unassign [参加チーム…] [--yes]   （省くと team1〜5）
        ops/sso.sh status [team1〜6…]             （省くと team1〜6）
変える操作は --yes を付けたときだけ。付けなければ何をするかを出すだけ（docs/sso-runbook.md）
EOF
}

# aws を呼ぶ。標準エラーは $ERRF に取っておく（見つからないの判定と、失敗の理由を出すため）。Windows の \r は取る
q() {
  local out rc
  out=$("$AWS" "$@" 2>"$ERRF"); rc=$?
  out=${out//$'\r'/}
  out=${out//$'\t'/ }   # --output text の一覧はタブ区切り。空白にそろえて「 ID 」で探せるようにする
  printf '%s' "$out"
  return $rc
}
# 直前の aws の失敗の理由を短く出す（中に秘密の値は無い：ARN・ID・エラー名だけ）
why() { head -c 400 "$ERRF" | tr -d '\r' | sed 's/^/      /'; }
notfound() { grep -q 'ResourceNotFoundException' "$ERRF"; }

# Identity Center の置き場（InstanceArn・IdentityStoreId）を読む。組織の置き場（会社の管理アカウントが持つもの）が1つでなければ止める
# 委任された管理者のアカウントからは、組織の置き場のほかに、そのアカウントだけの置き場（アカウントインスタンス）も見える。
# 12/11 実例：大会用アカウントに 12/9 に作られた空のアカウントインスタンスがあり、「1つではない（2）」で止まった。参加者のユーザー・グループ・許可セットは組織の置き場にしか無いので、持ち主で選ぶ
sso_instance() {
  local n all mgmt out
  all=$(q sso-admin list-instances --query 'length(Instances)' --output text) || { echo "NG Identity Center を読めない（ログイン切れか、管理の権限が無い。管理アカウントか委任された管理者のプロファイルで。TP_SSO_PROFILE）"; why; return 1; }
  mgmt=$(q organizations describe-organization --query 'Organization.MasterAccountId' --output text) || { echo "NG 組織の管理アカウントを読めない"; why; return 1; }
  [[ "$mgmt" =~ ^[0-9]{12}$ ]] || { echo "NG 組織の管理アカウントの形が想定と違う: ${mgmt:-空}"; return 1; }
  n=$(q sso-admin list-instances --query "length(Instances[?OwnerAccountId=='$mgmt'])" --output text) || { echo "NG Identity Center を読めない"; why; return 1; }
  [ "$n" = 1 ] || { echo "NG 組織の Identity Center の置き場が1つではない（$n。見えている置き場は全部で $all）。プロファイルを確かめる"; return 1; }
  [ "$all" = 1 ] || echo "注意: 組織の置き場のほかに、アカウントだけの置き場が $((all - 1)) 個見える（使わない。消すかは人が決める）"
  MGMT=$mgmt
  out=$(q sso-admin list-instances --query "Instances[?OwnerAccountId=='$mgmt'] | [0].[InstanceArn,IdentityStoreId]" --output text) || { echo "NG Identity Center を読めない"; why; return 1; }
  read -r INST IDS <<<"$out"
  [[ "${INST:-}" =~ ^arn:aws:sso:::instance/(sso)?ins-[A-Za-z0-9-]+$ ]] || { echo "NG InstanceArn の形が想定と違う: ${INST:-空}"; return 1; }
  [[ "${IDS:-}" =~ ^[A-Za-z0-9-]{1,64}$ ]] || { echo "NG IdentityStoreId の形が想定と違う: ${IDS:-空}"; return 1; }
  local me; me=$(q sts get-caller-identity --query Account --output text) || me="読めない"
  echo "Identity Center: $INST（ユーザーの置き場 $IDS・流しているアカウント $me）"
}

# 許可セット tp-participant の ARN を PS_ARN に（無ければ空）
find_ps() {
  local arns a name
  PS_ARN=""
  arns=$(q sso-admin list-permission-sets --instance-arn "$INST" --query 'PermissionSets' --output text) || { echo "NG 許可セットの一覧を読めない"; why; return 1; }
  [ "$arns" = None ] && arns=""
  for a in $arns; do
    name=$(q sso-admin describe-permission-set --instance-arn "$INST" --permission-set-arn "$a" --query 'PermissionSet.Name' --output text) || { echo "NG 許可セット $a を読めない"; why; return 1; }
    [ "$name" = "$PS_NAME" ] && { PS_ARN=$a; return 0; }
  done
  return 0
}

# グループの ID を出す（無ければ空で 0。読めなければ 1）
group_id() {
  local out
  if out=$(q identitystore get-group-id --identity-store-id "$IDS" \
      --alternate-identifier "{\"UniqueAttribute\":{\"AttributePath\":\"displayName\",\"AttributeValue\":\"$1\"}}" \
      --query GroupId --output text); then
    printf '%s' "$out"; return 0
  fi
  notfound && return 0
  echo "NG グループ $1 を読めない" >&2; why >&2; return 1
}

# ユーザーの ID を出す（無ければ空で 0。読めなければ 1）
user_id() {
  local out
  if out=$(q identitystore get-user-id --identity-store-id "$IDS" \
      --alternate-identifier "{\"UniqueAttribute\":{\"AttributePath\":\"userName\",\"AttributeValue\":\"$1\"}}" \
      --query UserId --output text); then
    printf '%s' "$out"; return 0
  fi
  notfound && return 0
  echo "NG ユーザー $1 を読めない" >&2; why >&2; return 1
}

# グループに入っているか（入っていれば 0・いなければ 1・読めなければ 2）
is_member() {
  q identitystore get-group-membership-id --identity-store-id "$IDS" --group-id "$1" --member-id "UserId=$2" --query MembershipId --output text >/dev/null && return 0
  notfound && return 1
  return 2
}

member_count() {
  q identitystore list-group-memberships --identity-store-id "$IDS" --group-id "$1" --query 'length(GroupMemberships)' --output text
}

# そのアカウントに許可セットで割り当てられているグループの ID の一覧（空白区切り）
assigned_groups() {
  local out
  out=$(q sso-admin list-account-assignments --instance-arn "$INST" --account-id "$1" --permission-set-arn "$PS_ARN" \
        --query "AccountAssignments[?PrincipalType=='GROUP'].PrincipalId" --output text) || return 1
  [ "$out" = None ] && out=""
  printf '%s' "$out"
}

# 依頼の結果を待つ。種類（provision / create / delete）と依頼の ID。SUCCEEDED で 0、FAILED・待ちきれない・読めないで 1
wait_req() {
  local kind=$1 rid=$2 i st reason
  local -a cmd
  case "$kind" in
    provision) cmd=(describe-permission-set-provisioning-status --provision-permission-set-request-id "$rid"); local p=PermissionSetProvisioningStatus ;;
    create) cmd=(describe-account-assignment-creation-status --account-assignment-creation-request-id "$rid"); local p=AccountAssignmentCreationStatus ;;
    delete) cmd=(describe-account-assignment-deletion-status --account-assignment-deletion-request-id "$rid"); local p=AccountAssignmentDeletionStatus ;;
  esac
  for ((i = 0; i < TRIES; i++)); do
    st=$(q sso-admin "${cmd[@]}" --instance-arn "$INST" --query "$p.Status" --output text) || { echo "NG 結果を読めない（依頼 $rid）"; why; return 1; }
    case "$st" in
      SUCCEEDED) return 0 ;;
      FAILED)
        reason=$(q sso-admin "${cmd[@]}" --instance-arn "$INST" --query "$p.FailureReason" --output text) || reason="読めない"
        echo "NG 失敗した（依頼 $rid）：$reason"; return 1 ;;
      IN_PROGRESS) sleep "$POLL" ;;
      *) echo "NG 想定外の状態 $st（依頼 $rid）"; return 1 ;;
    esac
  done
  echo "NG $((TRIES * POLL)) 秒待っても終わらない（依頼 $rid）。少し後に ops/sso.sh status で確かめる"; return 1
}

# チームの名前を確かめてアカウントを出す。運営アカウント・master・表に無い名前は止める
team_account() {
  local t=$1 acct
  [ -n "$REHEARSAL_AT" ] && [ "$t" != team6 ] && { echo "止めました: 予行（TP_FREEZE_REHEARSAL_AT）は team6 だけ（$t は扱わない）" >&2; return 2; }
  case "$t" in team[1-6]) ;; master|ops) echo "止めました: $t は運営の環境（参加者を割り当てない）" >&2; return 2 ;; *) echo "止めました: 知らないチーム $t（team1〜6）" >&2; return 2 ;; esac
  acct=$(envmap_get "$t" account) || return 2
  [ "$acct" != "$(envmap_get ops account)" ] && [ "$acct" != "$(envmap_get master account)" ] && [ "$acct" != 481116707014 ] \
    || { echo "止めました: $t のアカウント $acct は運営アカウント（参加者を割り当てない。ops/envs.conf の $t の行を確かめる）" >&2; return 2; }
  printf '%s' "$acct"
}

# 承認済みのチームのアカウント（team1〜6 のうち ops/envs.conf・ops/acct-confirmed.conf を通り、運営アカウントでないもの）を「アカウント:チーム」で APPROVED に
approved_accounts() {
  local t a
  APPROVED=""
  for t in $ALL_TEAMS; do a=$(team_account "$t" 2>/dev/null) || continue; APPROVED+=" $a:$t"; done
}
team_of() { local x; for x in $APPROVED; do [ "${x%%:*}" = "$1" ] && { printf '%s' "${x#*:}"; return 0; }; done; return 1; }
has() { [[ " $1 " == *" $2 "* ]]; }

# 許可セットが入っているアカウントと、その反映が最新かを読む。
#   PROV_ALL＝入っているアカウントすべて・PROV_STALE＝最新の中身が反映されていないもの（LATEST_PERMISSION_SET_NOT_PROVISIONED）・
#   UNAPPROVED＝承認済みのチームのアカウントでないもの（ops/envs.conf・ops/acct-confirmed.conf に無い／運営アカウント）
read_prov() {
  local a stale
  PROV_ALL=""; PROV_STALE=""; UNAPPROVED=""
  [ -n "$PS_ARN" ] || return 0
  PROV_ALL=$(q sso-admin list-accounts-for-provisioned-permission-set --instance-arn "$INST" --permission-set-arn "$PS_ARN" \
             --query 'AccountIds' --output text) || { echo "NG 許可セットが入っているアカウントを読めない"; why; return 1; }
  stale=$(q sso-admin list-accounts-for-provisioned-permission-set --instance-arn "$INST" --permission-set-arn "$PS_ARN" \
          --provisioning-status LATEST_PERMISSION_SET_NOT_PROVISIONED --query 'AccountIds' --output text) || { echo "NG 反映が最新でないアカウントを読めない"; why; return 1; }
  [ "$PROV_ALL" = None ] && PROV_ALL=""
  [ "$stale" = None ] && stale=""
  for a in $stale; do has "$PROV_ALL" "$a" || PROV_ALL+=" $a"; done
  PROV_STALE=$stale
  for a in $PROV_ALL; do
    [[ "$a" =~ ^[0-9]{12}$ ]] || { echo "NG アカウント ID の形が想定と違う: $a"; return 1; }
    team_of "$a" >/dev/null || UNAPPROVED+=" $a"
  done
  return 0
}

# 承認していないアカウントにこの許可セットが入っていれば NG（反映し直しも割り当てもしない。外すかは人が決める）
unapproved_ng() {
  local a u=${UNAPPROVED:-}   # 許可セットがまだ無いと read_prov を通らず未設定（12/12 予行の実例）
  [ -z "${u// /}" ] && return 0
  for a in $u; do
    echo "NG 承認していないアカウント $a に許可セット $PS_NAME が入っている（ops/envs.conf・ops/acct-confirmed.conf の teamN に無い、または運営アカウント。何もしないで止める。外すかを藤原さんに相談）"
  done
  return 1
}

# 対象のアカウント（承認済みだけ）を最新の中身にそろえる。force=1 なら最新と出ていても反映し直す（中身を書き直した直後）。
# 1つずつ頼んで SUCCEEDED まで待ち、最後に読み直して全部が最新かを確かめる。最新でないものが残れば 1
sync_latest() {
  local force=$1 targets=$2 a t rid ng=0 need=""
  for a in $targets; do
    t=$(team_of "$a") || { echo "NG $a は承認済みのチームのアカウントでない（反映しない）"; ng=1; continue; }
    if [ "$force" = 1 ] || has "$PROV_STALE" "$a" || ! has "$PROV_ALL" "$a"; then need+=" $a"; else echo "最新: $t（$a）"; fi
  done
  for a in $need; do
    t=$(team_of "$a")
    if [ "$YES" != 1 ]; then echo "予定: $t（$a）に許可セットの最新の中身を反映し直す"; continue; fi
    rid=$(q sso-admin provision-permission-set --instance-arn "$INST" --permission-set-arn "$PS_ARN" --target-type AWS_ACCOUNT --target-id "$a" \
          --query 'PermissionSetProvisioningStatus.RequestId' --output text) || { echo "NG $t（$a）への反映し直しを頼めない"; why; ng=1; continue; }
    if wait_req provision "$rid"; then echo "反映し直した: $t（$a）"; else echo "NG $t（$a）は未反映のまま"; ng=1; fi
  done
  [ "$YES" = 1 ] && [ -n "${targets// /}" ] || return $ng
  # 成功と返っても、読み直して最新と出るまでは OK と言わない
  read_prov || return 1
  for a in $targets; do
    t=$(team_of "$a") || continue
    if has "$PROV_STALE" "$a" || ! has "$PROV_ALL" "$a"; then echo "NG $t（$a）はまだ未反映（もう一度流すか、少し後に ops/sso.sh status）"; ng=1; fi
  done
  return $ng
}

# 止まる時刻を確かめて出す。ポリシーの中身を WANT に（本番はファイルそのまま・予行は時刻だけ差し替え）。形が違う・過ぎていれば 1
freeze_policy() {
  local at msg
  command -v node >/dev/null || { echo "NG node が無い（締め切り後の凍結の確かめに使う。ops/lib/freeze.cjs）"; return 1; }
  at=$(fz at ops/policy/participant-permset.json) || { echo "$at"; echo "NG ops/policy/participant-permset.json の凍結の文（DenyAllAfterContestEnd）の形が違う。何も変えない"; return 1; }
  if [ -n "$REHEARSAL_AT" ]; then
    WANT=$(fz render ops/policy/participant-permset.json "$REHEARSAL_AT") || { echo "$WANT"; return 1; }
    at=$REHEARSAL_AT
  else
    WANT=$(fz render ops/policy/participant-permset.json) || { echo "NG ops/policy/participant-permset.json を読めない"; return 1; }
  fi
  if [ -z "$REHEARSAL_AT" ]; then
    local night_check
    night_check=$(printf '%s' "$WANT" | fz verify -) || { echo "$night_check"; return 1; }
  fi
  echo "参加者の操作が止まる時刻（$PS_NAME）: $at（$(fz jst "$at")）"
  msg=$(fz future "$at") || { echo "$msg"; echo "NG 止まる時刻がもう過ぎている。この中身を書くと参加者はすぐ何もできなくなる。何も変えない"; return 1; }
  start_line "$PS_NAME" "$(printf '%s' "$WANT" | fz start -)" || { echo "NG 開始前の止め具（DenyAllBeforeContestStart）の形が違う。何も変えない"; return 1; }
  [ -n "$REHEARSAL_AT" ] || [ "$START_LAST" != none ] || { echo "NG ops/policy/participant-permset.json に開始前の止め具（DenyAllBeforeContestStart）が無い。何も変えない"; return 1; }
}

# 始められる時刻（開始前の止め具）を1行で出す。$1 何の中身か $2 fz start の結果（none＝止め具なし）。形が違えば 1
start_line() {
  START_LAST=$2
  [ -n "$2" ] && [[ "$2" != NG* ]] || { [ -n "$2" ] && echo "$2"; return 1; }
  if [ "$2" = none ]; then echo "参加者が始められる時刻（$1）: 開始前の止め具なし"; return 0; fi
  if fz future "$2" >/dev/null; then echo "参加者が始められる時刻（$1）: $2（$(fz jst "$2")）。それまでは参加者は入れても何もできない＝正常"
  else echo "参加者が始められる時刻（$1）: $2（$(fz jst "$2")）。もう過ぎた（開始前の止め具は効いていない）"; fi
}

cmd_prepare() {
  local changed=0 pending=0 ng=0 gid t g cur want extra arns
  freeze_policy || return 1
  find_ps || return 1
  approved_accounts
  # 先に、承認していないアカウントに入っていないかを見る（入っていれば何も変えずに止める）
  read_prov || return 1
  unapproved_ng || return 1
  if [ -z "$PS_ARN" ]; then
    if [ "$YES" = 1 ]; then
      PS_ARN=$(q sso-admin create-permission-set --instance-arn "$INST" --name "$PS_NAME" --description "$PS_DESC" --session-duration "$PS_SESSION" \
               --query 'PermissionSet.PermissionSetArn' --output text) || { echo "NG 許可セット $PS_NAME を作れない"; why; return 1; }
      echo "作った: 許可セット $PS_NAME"; changed=1
    else
      echo "予定: 許可セット $PS_NAME を作る（ReadOnlyAccess ＋ 参加者の追加の許可・拒否。ログインの長さ 8時間）"
    fi
  else
    echo "ある: 許可セット $PS_NAME"
  fi

  # AWS 管理のポリシー：ReadOnlyAccess だけ。ほかが付いていれば止める（参加者に広い権限が渡る。外すかは人が決める）
  if [ -n "$PS_ARN" ]; then
    arns=$(q sso-admin list-managed-policies-in-permission-set --instance-arn "$INST" --permission-set-arn "$PS_ARN" \
           --query 'AttachedManagedPolicies[].Arn' --output text) || { echo "NG 付いている管理ポリシーを読めない"; why; return 1; }
    [ "$arns" = None ] && arns=""
    for extra in $arns; do
      [ "$extra" = "$RO_ARN" ] || { echo "NG 許可セットに想定外の管理ポリシーが付いている: $extra（参加者に広い権限が渡る。外すかを藤原さんに相談）"; ng=1; }
    done
  else
    arns=""
  fi
  if [[ " $arns " == *" $RO_ARN "* ]]; then
    echo "ある: ReadOnlyAccess"
  elif [ "$YES" = 1 ]; then
    q sso-admin attach-managed-policy-to-permission-set --instance-arn "$INST" --permission-set-arn "$PS_ARN" --managed-policy-arn "$RO_ARN" >/dev/null \
      || { echo "NG ReadOnlyAccess を付けられない"; why; return 1; }
    echo "付けた: ReadOnlyAccess"; changed=1
  else
    echo "予定: ReadOnlyAccess を付ける"; pending=1
  fi

  # 追加の許可・拒否（インラインのポリシー）：ファイルと違えば書き直す（空白・改行の違いは見ない）
  want=$WANT
  cur=""
  if [ -n "$PS_ARN" ]; then
    cur=$(q sso-admin get-inline-policy-for-permission-set --instance-arn "$INST" --permission-set-arn "$PS_ARN" --query InlinePolicy --output text) \
      || { echo "NG 今のインラインのポリシーを読めない"; why; return 1; }
    [ "$cur" = None ] && cur=""
  fi
  if [ -n "$cur" ] && [ "$(printf '%s' "$cur" | tr -d ' \t\r\n')" = "$(printf '%s' "$want" | tr -d ' \t\r\n')" ]; then
    echo "同じ: 追加の許可・拒否（ops/policy/participant-permset.json）"
  elif [ "$YES" = 1 ]; then
    q sso-admin put-inline-policy-to-permission-set --instance-arn "$INST" --permission-set-arn "$PS_ARN" --inline-policy "$want" >/dev/null \
      || { echo "NG 追加の許可・拒否を書けない"; why; return 1; }
    echo "書いた: 追加の許可・拒否（ops/policy/participant-permset.json）"; changed=1
  else
    if [ -n "$cur" ]; then echo "予定: 追加の許可・拒否を書き直す（今の中身が ops/policy/participant-permset.json と違う）"
    else echo "予定: 追加の許可・拒否を書く（ops/policy/participant-permset.json）"; fi
    pending=1
  fi

  # 許可セットが入っているアカウント（承認済みのチームだけ）を最新の中身にそろえる。
  # 中身を変えた（変える予定）なら全部、変えていなくても前回の反映が途中で失敗して未反映のものがあれば、それを反映し直す
  if [ -n "$PS_ARN" ]; then
    local force=0
    [ "$changed" = 1 ] || [ "$pending" = 1 ] && force=1
    if [ "$changed" = 1 ]; then read_prov || return 1; unapproved_ng || return 1; fi
    sync_latest "$force" "$PROV_ALL" || ng=1
  fi

  # 予行はグループを作らない（tp-team6 は本番の prepare で作ったものを使う）
  [ -n "$REHEARSAL_AT" ] && { [ "$YES" = 1 ] || echo "（試しだけ。何も変えていない。変えるには --yes）"; [ "$ng" = 0 ] || return 1; echo "OK prepare（予行 $PS_NAME）"; return 0; }
  for t in $ALL_TEAMS; do
    g=tp-$t
    gid=$(group_id "$g") || return 1
    if [ -n "$gid" ]; then
      echo "ある: グループ $g"
    elif [ "$YES" = 1 ]; then
      q identitystore create-group --identity-store-id "$IDS" --display-name "$g" --description "TRAVEL-PULSE $t participants" --query GroupId --output text >/dev/null \
        || { echo "NG グループ $g を作れない（ユーザーの置き場が外部の IdP なら、グループは向こうで作る。docs/sso-runbook.md）"; why; return 1; }
      echo "作った: グループ $g"
    else
      echo "予定: グループ $g を作る"
    fi
  done
  [ "$YES" = 1 ] || echo "（試しだけ。何も変えていない。変えるには --yes）"
  [ "$ng" = 0 ] || return 1
  echo "OK prepare"
}

cmd_members() {
  local g=${ARGS[0]:-} u uid gid other ogid rc ng=0
  [[ "$g" =~ ^tp-team[1-6]$ ]] || { echo "グループは tp-team1〜6: ${g:-なし}"; return 2; }
  [ "${#ARGS[@]}" -ge 2 ] || { usage; return 2; }
  for u in "${ARGS[@]:1}"; do
    [[ "$u" =~ ^[A-Za-z0-9._@+-]{1,128}$ ]] || { echo "ユーザー名の形が違う: $u"; return 2; }
  done
  gid=$(group_id "$g") || return 1
  [ -n "$gid" ] || { echo "NG グループ $g が無い（先に ops/sso.sh prepare --yes）"; return 1; }
  # 先に全員を確かめる（1人でもだめなら誰も入れない）
  local -a add_names=() add_ids=()
  for u in "${ARGS[@]:1}"; do
    uid=$(user_id "$u") || return 1
    [ -n "$uid" ] || { echo "NG ユーザー $u が Identity Center にいない（招待がまだか、名前の違い）"; ng=1; continue; }
    for other in $ALL_TEAMS; do
      [ "tp-$other" = "$g" ] && continue
      ogid=$(group_id "tp-$other") || return 1
      [ -n "$ogid" ] || continue
      is_member "$ogid" "$uid"; rc=$?
      [ "$rc" = 2 ] && { echo "NG $u がほかのグループに入っているかを読めない"; why; return 1; }
      [ "$rc" = 0 ] && { echo "NG $u はすでに tp-$other に入っている（2つのチームのアカウントが見えてしまう）"; ng=1; }
    done
    is_member "$gid" "$uid"; rc=$?
    case "$rc" in
      0) echo "入っている: $u → $g" ;;
      1) add_names+=("$u"); add_ids+=("$uid") ;;
      *) echo "NG $u が $g に入っているかを読めない"; why; return 1 ;;
    esac
  done
  [ "$ng" = 0 ] || { echo "（誰も入れていない）"; return 1; }
  local i
  for i in "${!add_names[@]}"; do
    if [ "$YES" = 1 ]; then
      q identitystore create-group-membership --identity-store-id "$IDS" --group-id "$gid" --member-id "UserId=${add_ids[$i]}" --query MembershipId --output text >/dev/null \
        || { echo "NG ${add_names[$i]} を $g に入れられない"; why; return 1; }
      echo "入れた: ${add_names[$i]} → $g"
    else
      echo "予定: ${add_names[$i]} を $g に入れる"
    fi
  done
  [ "$YES" = 1 ] || echo "（試しだけ。何も変えていない。変えるには --yes）"
  echo "OK members $g"
}

# assign / unassign の共通の下ごしらえ：チームを確かめ（AWS を呼ぶ前）、許可セットを探す
teams_or_default() {
  local def=$1 t
  TEAMS=("${ARGS[@]}")
  [ "${#TEAMS[@]}" -gt 0 ] || read -ra TEAMS <<<"$def"
  for t in "${TEAMS[@]}"; do team_account "$t" >/dev/null || return 2; done
}

cmd_assign() {
  local t acct gid cnt have rid ng=0 targets="" a
  [ -n "$PS_ARN" ] || { echo "NG 許可セット $PS_NAME が無い（先に ops/sso.sh prepare --yes）"; return 1; }
  approved_accounts
  read_prov || return 1
  unapproved_ng || return 1
  for t in "${TEAMS[@]}"; do
    acct=$(team_account "$t") || return 2
    gid=$(group_id "tp-$t") || return 1
    [ -n "$gid" ] || { echo "NG グループ tp-$t が無い（先に ops/sso.sh prepare --yes）"; ng=1; continue; }
    cnt=$(member_count "$gid") || { echo "NG tp-$t の人数を読めない"; why; return 1; }
    [ "$cnt" = 0 ] && echo "注意: tp-$t は0人（割り当てても誰も入れない。ops/sso.sh members）"
    have=$(assigned_groups "$acct") || { echo "NG $t（$acct）の割り当てを読めない"; why; return 1; }
    if [[ " $have " == *" $gid "* ]]; then
      echo "割り当て済み: tp-$t → $t（$acct）"; targets+=" $acct"; continue
    fi
    if [ "$YES" != 1 ]; then
      echo "予定: tp-$t（${cnt}人）→ $t（$acct）を $PS_NAME で割り当てる"; continue
    fi
    rid=$(q sso-admin create-account-assignment --instance-arn "$INST" --target-id "$acct" --target-type AWS_ACCOUNT \
          --permission-set-arn "$PS_ARN" --principal-type GROUP --principal-id "$gid" \
          --query 'AccountAssignmentCreationStatus.RequestId' --output text) || { echo "NG tp-$t → $t の割り当てを頼めない"; why; ng=1; continue; }
    if wait_req create "$rid"; then
      have=$(assigned_groups "$acct") || { echo "NG $t の割り当てを読み直せない"; why; ng=1; continue; }
      if [[ " $have " == *" $gid "* ]]; then echo "割り当てた: tp-$t → $t（$acct）"; targets+=" $acct"; else echo "NG $t：成功と返ったが一覧に出ない"; ng=1; fi
    else
      ng=1
    fi
  done
  # 割り当て済み・割り当てたアカウントは、許可セットの最新の中身が反映されているか（前回の反映し直しが途中で失敗していないか）まで確かめる
  if [ "$YES" = 1 ]; then read_prov || return 1; fi
  sync_latest 0 "$targets" || ng=1
  for a in $PROV_STALE; do has "$targets" "$a" || echo "注意: $(team_of "$a")（$a）も未反映（ops/sso.sh prepare --yes で反映し直す）"; done
  [ "$YES" = 1 ] || echo "（試しだけ。何も変えていない。変えるには --yes）"
  [ "$ng" = 0 ] || { echo "NG assign（上の NG を見る。成功したチームはそのまま。直してもう一度流せば残りだけ割り当てる）"; return 1; }
  echo "OK assign ${TEAMS[*]}"
}

cmd_unassign() {
  local t acct gid have rid ng=0
  [ -n "$PS_ARN" ] || { echo "許可セット $PS_NAME が無い（割り当ても無い）"; echo "OK unassign"; return 0; }
  for t in "${TEAMS[@]}"; do
    acct=$(team_account "$t") || return 2
    gid=$(group_id "tp-$t") || return 1
    [ -n "$gid" ] || { echo "グループ tp-$t が無い（割り当ても無い）"; continue; }
    have=$(assigned_groups "$acct") || { echo "NG $t（$acct）の割り当てを読めない"; why; return 1; }
    [[ " $have " == *" $gid "* ]] || { echo "割り当て無し: tp-$t → $t（$acct）"; continue; }
    if [ "$YES" != 1 ]; then echo "予定: tp-$t → $t（$acct）の割り当てを外す"; continue; fi
    rid=$(q sso-admin delete-account-assignment --instance-arn "$INST" --target-id "$acct" --target-type AWS_ACCOUNT \
          --permission-set-arn "$PS_ARN" --principal-type GROUP --principal-id "$gid" \
          --query 'AccountAssignmentDeletionStatus.RequestId' --output text) || { echo "NG tp-$t → $t を外せない"; why; ng=1; continue; }
    if wait_req delete "$rid"; then echo "外した: tp-$t → $t（$acct）"; else ng=1; fi
  done
  [ "$YES" = 1 ] || echo "（試しだけ。何も変えていない。変えるには --yes）"
  [ "$ng" = 0 ] || { echo "NG unassign"; return 1; }
  echo "OK unassign ${TEAMS[*]}"
}

# 参加者（tp-teamN のメンバー）が、自分のチームのアカウント以外にも入れるかを見る。
# 12/11 実例：弓岡さん（team2）が会社のグループ（mc-developers）経由で管理アカウントの管理者＝全チームのアカウントに乗り移れた。名簿と Identity Center の突き合わせでは見えず、敵対レビューで見つかった。
# 外せない人（組織の管理者など）は ops/sso-exceptions.conf に「ユーザー名 理由」で書く（注意として出す）。書いていない人がほかのアカウントに入れたら NG
# 「アカウント＋許可セット」で照合する（GPT ⑮）：自チームのアカウントでも、参加者の許可セット（tp-participant・予行の tp-participant-rehearsal）
# 以外（例 AdministratorAccess）を持っていれば、凍結の拒否を持たない入口＝ほかのアカウントと同じ扱いで NG
declare -A PS_NAMES=()
# 許可セットの ARN → 名前を PSN に（読んだものは覚えておく。$( ) で呼ぶと覚えられないので変数で返す）
ps_name_of() {
  local n
  if [ -z "${PS_NAMES[$1]+x}" ]; then
    n=$(q sso-admin describe-permission-set --instance-arn "$INST" --permission-set-arn "$1" --query 'PermissionSet.Name' --output text) || return 1
    PS_NAMES[$1]=$n
  fi
  PSN=${PS_NAMES[$1]}
}
other_access() {
  local t acct gid uids u name rows a p seen extra exc ng=0
  exc=$(grep -vE '^[[:space:]]*(#|$)' "${TP_SSO_EXCEPTIONS:-$ROOT/ops/sso-exceptions.conf}" 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ')
  for t in "${TEAMS[@]}"; do
    acct=$(team_account "$t") || return 2
    gid=$(group_id "tp-$t") || return 1
    [ -n "$gid" ] || continue
    uids=$(q identitystore list-group-memberships --identity-store-id "$IDS" --group-id "$gid" --query 'GroupMemberships[].MemberId.UserId' --output text) \
      || { echo "NG tp-$t のメンバーを読めない"; why; return 1; }
    [ "$uids" = None ] && uids=""
    for u in $uids; do
      name=$(q identitystore describe-user --identity-store-id "$IDS" --user-id "$u" --query UserName --output text) || { echo "NG ユーザー $u を読めない"; why; return 1; }
      rows=$(q sso-admin list-account-assignments-for-principal --instance-arn "$INST" --principal-id "$u" --principal-type USER \
              --query 'AccountAssignments[].[AccountId,PermissionSetArn]' --output text) || { echo "NG $name の入れるアカウントを読めない"; why; return 1; }
      [ "$rows" = None ] && rows=""
      extra=""; seen=""
      while read -r a p; do
        [ -n "$a" ] || continue
        if [ "$a" = "$acct" ]; then
          [ -n "$p" ] || { echo "NG $name の $a の許可セットを読めない（空）"; return 1; }
          ps_name_of "$p" || { echo "NG 許可セット $p を読めない"; why; return 1; }
          case "$PSN" in tp-participant|tp-participant-rehearsal) continue ;; esac
          extra="$extra $a（自チームのアカウントだが許可セット ${PSN}＝参加者の許可セットではない。凍結の拒否も効かない）"
          continue
        fi
        has "$seen" "$a" && continue
        seen="$seen $a"
        extra="$extra $a"
        [ "$a" = "${MGMT:-}" ] && extra="$extra（管理アカウント＝全チームのアカウントに乗り移れる）"
      done < <(printf '%s\n' "$rows" | sort -u)
      [ -n "$extra" ] || continue
      if has "$exc" "$name"; then
        echo "注意（例外に記載・口頭でお願いする人）: $t の $name はほかのアカウントにも入れる:$extra"
      else
        echo "NG $t の $name がほかのアカウントにも入れる:$extra。大会の間は外す（外せない人は ops/sso-exceptions.conf に理由と一緒に書き、口頭でお願いする）"; ng=1
      fi
    done
  done
  return $ng
}

cmd_status() {
  local t acct gid cnt have assigned prov others g ng=0
  approved_accounts
  if [ -n "$PS_ARN" ]; then
    read_prov || return 1
  else
    echo "許可セット $PS_NAME: まだ無い（ops/sso.sh prepare）"
  fi
  if [ -n "$PS_ARN" ]; then
    local cur at want_at
    cur=$(q sso-admin get-inline-policy-for-permission-set --instance-arn "$INST" --permission-set-arn "$PS_ARN" --query InlinePolicy --output text) \
      || { echo "NG 今のインラインのポリシーを読めない"; why; return 1; }
    want_at=${REHEARSAL_AT:-$(fz at ops/policy/participant-permset.json)} || { echo "NG ops/policy/participant-permset.json の凍結の文の形が違う"; ng=1; }
    if [ -z "$REHEARSAL_AT" ]; then
      local night_check
      night_check=$(printf '%s' "$cur" | fz verify -) || { echo "$night_check"; ng=1; }
    fi
    if at=$(printf '%s' "$cur" | fz at -); then
      echo "参加者の操作が止まる時刻（$PS_NAME に今入っている中身）: $at（$(fz jst "$at")）"
      [ "$at" = "$want_at" ] || { echo "NG 今の中身の止まる時刻が ${want_at}（決めた値）と違う。ops/sso.sh prepare --yes で書き直す"; ng=1; }
      # 開始前の止め具：本番は決めた値・予行は無い（none）こと
      local st want_st
      if [ -n "$REHEARSAL_AT" ]; then want_st=none; else want_st=$(fz start ops/policy/participant-permset.json) || { echo "NG ops/policy/participant-permset.json の開始前の止め具の形が違う"; ng=1; }; fi
      st=$(printf '%s' "$cur" | fz start -)
      if start_line "$PS_NAME に今入っている中身" "$st"; then
        [ "$st" = "$want_st" ] || { echo "NG 今の中身の始められる時刻が ${want_st}（決めた値）と違う。ops/sso.sh prepare --yes で書き直す"; ng=1; }
      else
        echo "NG $PS_NAME に今入っている中身の開始前の止め具の形が違う（ops/sso.sh prepare --yes で書き直す）"; ng=1
      fi
    else
      echo "NG $PS_NAME に今入っている中身に凍結の文が無いか形が違う（ops/sso.sh prepare --yes で書き直す）"; ng=1
    fi
  fi
  printf '%-6s %-13s %-6s %-12s %s\n' チーム アカウント 人数 割り当て 許可セットの反映（最新／未反映）
  for t in "${TEAMS[@]}"; do
    acct=$(team_account "$t") || return 2
    gid=$(group_id "tp-$t") || return 1
    if [ -n "$gid" ]; then cnt=$(member_count "$gid") || { echo "NG tp-$t の人数を読めない"; why; return 1; }; else cnt="グループ無し"; fi
    assigned="-"; prov="-"
    if [ -n "$PS_ARN" ]; then
      have=$(assigned_groups "$acct") || { echo "NG $t の割り当てを読めない"; why; return 1; }
      assigned="なし"
      [ -n "$gid" ] && [[ " $have " == *" $gid "* ]] && assigned="あり"
      others=0
      for g in $have; do [ "$g" = "$gid" ] || others=$((others + 1)); done
      [ "$others" = 0 ] || assigned="$assigned＋他${others}"
      if has "$PROV_STALE" "$acct"; then prov="未反映"
      elif has "$PROV_ALL" "$acct"; then prov="最新"
      elif [ "$assigned" != なし ]; then prov="未反映"; fi
    fi
    printf '%-6s %-13s %-6s %-12s %s\n' "$t" "$acct" "$cnt" "$assigned" "$prov"
  done
  echo "（「他N」はこのチームのグループ以外がこの許可セットで割り当てられている。意図したものか確かめる。「未反映」は ops/sso.sh prepare --yes で反映し直す）"
  unapproved_ng || ng=1
  other_access || ng=1
  [ "$ng" = 0 ] && echo "OK status"
  return $ng
}

# ops/lib/freeze.cjs を呼ぶ（Windows の node に /c/… の形のパスを渡さないよう、リポジトリの根で相対パスで呼ぶ）
fz() { (cd "$ROOT" && node ops/lib/freeze.cjs "$@"); }

main() {
  export MSYS_NO_PATHCONV=1 AWS_PAGER=""
  AWS=${AWS_CLI:-aws}
  POLL=${TP_SSO_POLL:-5}; TRIES=${TP_SSO_TRIES:-60}
  [[ "$POLL" =~ ^[0-9]+$ && "$TRIES" =~ ^[1-9][0-9]*$ ]] || { echo "TP_SSO_POLL・TP_SSO_TRIES は数字"; return 2; }
  ROOT=$(cd "$(dirname "$0")/.." && pwd)
  . "$ROOT/ops/lib/contest-teams.sh" && contest_teams_load || return 2
  ALL_TEAMS=$EXECUTION_TEAMS
  CONTEST_TEAMS=$PARTICIPANT_TEAMS
  REHEARSAL_AT=${TP_FREEZE_REHEARSAL_AT:-}
  if [ -n "$REHEARSAL_AT" ]; then
    command -v node >/dev/null || { echo "NG node が無い"; return 2; }
    local m; m=$(fz future "$REHEARSAL_AT" 24) || { echo "$m"; echo "止めました: 予行の時刻（TP_FREEZE_REHEARSAL_AT）は今から24時間以内の UTC（例 2026-12-12T05:30:00Z）"; return 2; }
    PS_NAME=tp-participant-rehearsal
    PS_DESC="TRAVEL-PULSE freeze rehearsal (team6 only)"
    ALL_TEAMS=$REFERENCE_TEAMS; CONTEST_TEAMS=$REFERENCE_TEAMS
    echo "予行：許可セット $PS_NAME・team6 だけ（本番の tp-participant には触らない）"
  fi
  local cmd=${1:-} a
  [ $# -gt 0 ] && shift
  YES=0; ARGS=()
  for a in "$@"; do
    case "$a" in --yes) YES=1 ;; -*) usage; return 2 ;; *) ARGS+=("$a") ;; esac
  done
  case "$cmd" in prepare|members|assign|unassign|status) ;; *) usage; return 2 ;; esac
  [ "$cmd" = status ] && [ "$YES" = 1 ] && { echo "status は見るだけ（--yes は要らない）"; return 2; }
  [ "$cmd" = prepare ] && [ "${#ARGS[@]}" -gt 0 ] && { usage; return 2; }
  # 予行ではグループの出入りを扱わない（ほかのチームのグループとの重なりを見られないため。members は予行を外して流す）
  [ -n "$REHEARSAL_AT" ] && [ "$cmd" = members ] && { echo "止めました: 予行（TP_FREEZE_REHEARSAL_AT）では members を使わない"; return 2; }

  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  # チームの名前とアカウントは AWS を呼ぶ前に確かめる（運営アカウント・master・知らない名前はここで止まる）
  case "$cmd" in
    assign|unassign) teams_or_default "$CONTEST_TEAMS" || return 2 ;;
    status) teams_or_default "$ALL_TEAMS" || return 2 ;;
  esac

  # 参加者用許可セットを運営基準に割り当てない。誤割当の解除と明示的な別許可セットの予行は維持。
  if [ "$cmd" = assign ] && [ -z "$REHEARSAL_AT" ]; then
    for a in "${TEAMS[@]}"; do
      [[ " $PARTICIPANT_TEAMS " == *" $a "* ]] || { echo "止めました: $a は参加者割り当ての対象外"; return 2; }
    done
  fi
  [ -n "${TP_SSO_PROFILE:-}" ] && export AWS_PROFILE=$TP_SSO_PROFILE
  export AWS_REGION=$SSO_REGION AWS_DEFAULT_REGION=$SSO_REGION
  ERRF=$(mktemp); trap 'rm -f "$ERRF"' EXIT
  sso_instance || return 1
  case "$cmd" in
    prepare) cmd_prepare ;;
    members) cmd_members ;;
    *) find_ps || return 1; "cmd_$cmd" ;;
  esac
}

main "$@"
