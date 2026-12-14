#!/usr/bin/env bash
# ops/app-logins.sh（参加者のアプリのログインを見る・戻す・手で止める。台帳 L-88）の検査：偽物の AWS（Cognito のユーザーの有効／停止をファイルで持つ）。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"
  single_envs "$ROOT/ops/envs.conf" > "$T/single.conf"; export TP_ENVS_CONF="$T/single.conf"
  local S=$T/s; mkdir -p "$S"
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
echo "$*" >> "$S/calls"
ALL="$*"
arg() { echo "$ALL" | grep -oE -- "--$1 [^ ]+" | awk '{print $2}'; }
u=$(arg username)
case "$1 $2" in
  "sts get-caller-identity") printf '481116707014\r\n' ;;
  "account get-account-information") printf 'mc-techcon-2026-%s\r\n' "${AWS_PROFILE#tp-}" ;;
  "cognito-idp list-user-pools") printf 'ap-northeast-1_pool\r\n' ;;
  "cognito-idp admin-get-user")
    [ -f "$S/flag-getfail" ] && { echo "An error occurred (AccessDeniedException)" >&2; exit 254; }
    [ -f "$S/u-$u" ] || { echo "An error occurred (UserNotFoundException) when calling the AdminGetUser operation: User does not exist." >&2; exit 254; }
    printf '%s\r\n' "$(cat "$S/u-$u")" ;;
  "cognito-idp admin-enable-user") [ -f "$S/flag-enablefail" ] && exit 1; echo True > "$S/u-$u" ;;
  "cognito-idp admin-disable-user") echo False > "$S/u-$u" ;;
  "cognito-idp admin-user-global-sign-out") echo "$u" >> "$S/signout" ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  run() { AWS_CLI="$T/aws" bash "$ROOT/ops/app-logins.sh" "$@" > "$T/out" 2>&1; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -6; ng=$((ng+1)); fi; }
  state() { cat "$S/u-$1" 2>/dev/null || echo none; }
  # 参加者11人（全員止まっている）＋審査用・運営のユーザー（有効）
  reset() {
    rm -f "$S"/*
    local u
    for u in team02ID veltoria miora pockestay aokaji harunagi hodoke kuzunoya lindecross shizuse sotone; do echo False > "$S/u-$u"; done
    for u in judge-hq judge-veltoria judge-miora judge-pockestay score-1-2; do echo True > "$S/u-$u"; done
  }

  reset; rc=$(run status team2)
  check "status：一覧の11人（pockestay を含む）の状態を出し、何も変えない" '[ "$rc" = 0 ] && [ "$(grep -c ": 止まっている" "$T/out")" = 11 ] && grep -q "pockestay: 止まっている" "$T/out" && ! grep -qE "enable|disable" "$S/calls"'
  check "status：審査用（judge-*）・運営のユーザーは見もしない" '! grep -qE "judge-|score-1-2" "$S/calls"'

  reset; rc=$(run enable team2)
  check "enable は --yes が無ければ変えない" '[ "$rc" = 0 ] && [ "$(state veltoria)" = False ] && ! grep -q admin-enable-user "$S/calls" && grep -q "何も変えていない" "$T/out"'
  rc=$(run enable team2 --yes)
  check "enable --yes（採点の後）：参加者11人を全部戻す・審査用は触らない" '[ "$rc" = 0 ] && [ "$(state team02ID)" = True ] && [ "$(state sotone)" = True ] && [ "$(state pockestay)" = True ] && grep -q "変えた 11" "$T/out" && ! grep -q "username judge-" "$S/calls"'
  rc=$(run enable team2 --yes)
  check "もう一度流しても同じ（有効なものは触らない）" '[ "$rc" = 0 ] && grep -q "変えた 0" "$T/out"'

  reset; for u in team02ID veltoria; do echo True > "$S/u-$u"; done; rc=$(run disable team2 --yes)
  check "disable --yes：有効なものだけ止めてサインアウト（予行・見張りが動かなかったとき）・審査用は止めない" '[ "$rc" = 0 ] && [ "$(state team02ID)" = False ] && [ "$(sort "$S/signout" | tr "\n" " ")" = "team02ID veltoria " ] && [ "$(state judge-hq)" = True ]'

  reset; rm -f "$S/u-sotone"; rc=$(run status team2)
  check "いないユーザーは「無い」（失敗にしない）" '[ "$rc" = 0 ] && grep -q "sotone: 無い" "$T/out"'
  reset; touch "$S/flag-getfail"; rc=$(run status team2)
  check "読めない（権限など）は「無い」と取り違えず NG" '[ "$rc" = 1 ] && grep -q "NG team02ID: 読めない" "$T/out" && ! grep -q ": 無い" "$T/out"'
  reset; touch "$S/flag-enablefail"; rc=$(run enable team2 --yes)
  check "戻せなければ 1" '[ "$rc" = 1 ] && grep -q "NG team02ID: 戻せない" "$T/out"'

  reset; rc=$(run enable master --yes)
  check "master は止める対象が無いので断る" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ]'
  reset; rc=$(run disable team2 --only-judge --yes)
  check "--only-judge（3:00 の戻しは無くした）は使い方の誤り" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ]'
  reset; rc=$(run status team6)
  check "team6 は事業者10人だけ（本部の名前はリポジトリに無い）" '[ "$rc" = 0 ] && [ "$(grep -c ": " "$T/out")" = 10 ] && ! grep -q team0 "$T/out"'

  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
