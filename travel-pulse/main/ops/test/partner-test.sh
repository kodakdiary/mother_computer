#!/usr/bin/env bash
# ops/partner.sh の検査：偽物の AWS（Cognito のユーザーとグループをファイルで持つ）で確かめる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"   # 確認済みの一覧（検査用。12/7）
  single_envs "$ROOT/ops/envs.conf" > "$T/single.conf"; export TP_ENVS_CONF="$T/single.conf"   # 本物の表に頼らない（12/8 team1 を自分のアカウントへ移したら落ちた。他の検査と同じ土台）
  local S=$T/s; mkdir -p "$S"
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
echo "[${AWS_PROFILE:--}] $*" >> "$S/calls"   # どのプロファイル（＝どのアカウント）で呼ばれたかも残す
ALL="$*"
arg() { echo "$ALL" | grep -oE -- "--$1 [^ ]+" | awk '{print $2}'; }   # コマンド全体の引数から取る
case "$1 $2" in
  "sts get-caller-identity") if [ -n "${AWS_PROFILE:-}" ] && [ -f "$S/acct-$AWS_PROFILE" ]; then printf '%s\r\n' "$(cat "$S/acct-$AWS_PROFILE")"; else printf '481116707014\r\n'; fi ;;
  "account get-account-information") printf 'mc-techcon-2026-%s\r\n' "${AWS_PROFILE#tp-}" ;;   # アカウント名（プロファイル tp-<名前> の名前。12/7 envmap_check が見る）
  "cognito-idp list-user-pools") echo pool-1 ;;
  "cognito-idp get-group") [ -f "$S/g-$(arg group-name)" ] || exit 254 ;;
  "cognito-idp create-group") touch "$S/g-$(arg group-name)" ;;
  "cognito-idp admin-get-user") [ -f "$S/u-$(arg username)" ] || exit 254 ;;
  "cognito-idp admin-create-user") [ -f "$S/flag-createfail" ] && exit 1; touch "$S/u-$(arg username)" ;;
  "cognito-idp admin-add-user-to-group")
    g=$(arg group-name); u=$(arg username)
    [ -f "$S/flag-addfail-$g" ] && exit 1
    [ -f "$S/g-$g" ] || exit 254
    grep -qx "$g" "$S/m-$u" 2>/dev/null || echo "$g" >> "$S/m-$u" ;;
  "cognito-idp admin-list-groups-for-user") cat "$S/m-$(arg username)" 2>/dev/null | tr '\n' '\t'; printf '\r\n' ;;   # Windows の aws と同じく行末に \r（12/4 実 AWS で発見）
  "cognito-idp list-users-in-group") for f in "$S"/m-*; do [ -f "$f" ] && grep -qx "$(arg group-name)" "$f" && printf '%s\t' "${f##*/m-}"; done; echo ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  run() { printf 'Pw-Strong-12345!\n' | AWS_CLI="$T/aws" bash "$ROOT/ops/partner.sh" "$@" > "$T/out" 2>&1; echo $?; }
  groups_of() { sort "$S/m-$1" 2>/dev/null | tr '\n' ' '; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -4; ng=$((ng+1)); fi; }
  reset() { rm -f "$S"/*; touch "$S/g-staff"; }

  reset; rc=$(run add velt-a VELTORIA team1)
  check "新しい事業者ユーザーは partner と op-VELTORIA の2つだけ・グループが無ければ作る" '[ "$rc" = 0 ] && [ "$(groups_of velt-a)" = "op-VELTORIA partner " ] && [ -f "$S/g-partner" ] && [ -f "$S/g-op-VELTORIA" ]'
  rc=$(run add velt-a VELTORIA team1)
  check "同じ指定でもう一度流しても同じ（重ならない・パスワードは変えない）" '[ "$rc" = 0 ] && [ "$(groups_of velt-a)" = "op-VELTORIA partner " ] && [ "$(grep -c admin-create-user "$S/calls")" = 1 ]'
  reset; touch "$S/u-honbu"; echo staff > "$S/m-honbu"; rc=$(run add honbu VELTORIA team1)
  check "本部（staff）のユーザーには足さずに止める" '[ "$rc" = 2 ] && [ "$(groups_of honbu)" = "staff " ] && grep -q "本部" "$T/out"'
  reset; touch "$S/u-miora-a"; printf 'partner\nop-MIORA\n' > "$S/m-miora-a"; touch "$S/g-partner" "$S/g-op-MIORA"; rc=$(run add miora-a VELTORIA team1)
  check "別の事業者のユーザーには足さずに止める（1人1社）" '[ "$rc" = 2 ] && [ "$(groups_of miora-a)" = "op-MIORA partner " ]'
  reset; touch "$S/flag-addfail-op-VELTORIA"; rc=$(run add velt-b VELTORIA team1)
  check "途中（2つ目のグループ）で失敗したら 1" '[ "$rc" = 1 ] && [ "$(groups_of velt-b)" = "partner " ]'
  rm -f "$S/flag-addfail-op-VELTORIA"; rc=$(run add velt-b VELTORIA team1)
  check "途中で失敗した後にもう一度流すと、足りない分だけそろう" '[ "$rc" = 0 ] && [ "$(groups_of velt-b)" = "op-VELTORIA partner " ] && [ "$(grep -c admin-create-user "$S/calls")" = 1 ]'
  reset; rc=$(run add velt-c velt team1)
  check "事業者コードの形が違えば止める" '[ "$rc" = 2 ]'
  reset; rc=$(run add velt-c VELTORIA team9)
  check "知らない環境は止める" '[ "$rc" = 2 ]'
  reset; rc=$(run add velt-a VELTORIA team1); rc=$(run add miora-b MIORA team1); rc=$(run list team1)
  check "list で事業者ユーザーとグループが見える" '[ "$rc" = 0 ] && grep -q "velt-a: .*op-VELTORIA" "$T/out" && grep -q "miora-b: .*op-MIORA" "$T/out"'
  # 環境とアカウントの対応表（docs/plan-accounts.md P1）：team1 が別アカウントの表で、今いるのが運営アカウントなら、何も触らずに止まる
  sed 's/^team1 .*/team1 222222222222 ap-northeast-1 tp-team1/' <(. "$ROOT/ops/test/single-envs.sh"; single_envs "$ROOT/ops/envs.conf") > "$T/envs.conf"
  reset; rc=$(TP_ENVS_CONF="$T/envs.conf" run add velt-a VELTORIA team1)
  check "対応表のアカウントと今いるアカウントが違えば、ユーザープールに触らずに止まる" '[ "$rc" = 2 ] && grep -q "アカウントが違う" "$T/out" && ! grep -q cognito-idp "$S/calls"'
  reset; echo 222222222222 > "$S/acct-tp-team1"; rc=$(TP_ENVS_CONF="$T/envs.conf" run add velt-a VELTORIA team1)
  check "正しいアカウントなら、ユーザープールの操作も環境のプロファイルで呼ぶ" '[ "$rc" = 0 ] && grep -q "^\[tp-team1\] cognito-idp admin-create-user" "$S/calls" && ! grep -v "^\[tp-team1\]" "$S/calls" | grep -q .'
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
