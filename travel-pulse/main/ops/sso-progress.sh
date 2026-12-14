#!/usr/bin/env bash
# 参加者の登録（パスワードの設定）の進み具合を一覧にする（読み取りだけ・運営専用）。
# 使い方：AWS_PROFILE=techcon bash ops/sso-progress.sh
#
# 判定の決まり（推測。AWS の公式の説明ではない。12/11 の調べ）：
#   describe-user の UpdatedBy が Identity Center 自身（セッション名が i- で始まる）＝本人がリンクからパスワードを設定した とみなす。
#   運営の人の名前のまま＝まだ。運営があとでユーザーを書き換えると「まだ」に戻って見えるので注意。
# MFA は公開の API が無く、ここでは分からない。コンソールの各ユーザーの「MFA デバイス」で目で見る。
set -uo pipefail
export PYTHONUTF8=1   # Windows の aws が日本語を Shift-JIS で出すのを UTF-8 に（ops/lib/envmap.sh・12/13 朝）
export MSYS_NO_PATHCONV=1
R=${AWS_REGION:-ap-northeast-1}
IDS=${TP_IDENTITY_STORE:-d-95679deabe}
a() { aws --region "$R" "$@"; }
done_n=0; todo_n=0
printf '%-8s %-22s %-6s %s\n' チーム ユーザー 状態 最後の更新
for n in 1 2 3 4 5; do
  g=tp-team$n
  gid=$(a identitystore get-group-id --identity-store-id "$IDS" \
        --alternate-identifier "{\"UniqueAttribute\":{\"AttributePath\":\"displayName\",\"AttributeValue\":\"$g\"}}" \
        --query GroupId --output text) || { echo "$g：グループが読めない（ログイン切れ？ aws sso login --profile techcon）"; exit 2; }
  for u in $(a identitystore list-group-memberships --identity-store-id "$IDS" --group-id "$gid" \
             --query 'GroupMemberships[].MemberId.UserId' --output text); do
    read -r name status at by < <(a identitystore describe-user --identity-store-id "$IDS" --user-id "$u" \
      --query '[UserName,UserStatus,UpdatedAt,UpdatedBy]' --output text)
    if [ "$status" != ENABLED ]; then s="無効"; todo_n=$((todo_n+1))
    elif [[ "$by" == *:i-* ]]; then s="済み"; done_n=$((done_n+1))
    else s="まだ"; todo_n=$((todo_n+1)); fi
    printf '%-8s %-22s %-6s %s\n' "$g" "$name" "$s" "${at%%.*}"
  done
done
echo "済み $done_n 人・まだ $todo_n 人（パスワードの設定。MFA はコンソールで見る）"
