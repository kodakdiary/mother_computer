#!/usr/bin/env bash
# ops/edge-pass.sh の検査：偽物の AWS（KVS をファイルで持つ）で確かめる。本物の AWS には触らない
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
case "$1 $2" in
  "sts get-caller-identity") printf '481116707014\r\n' ;;
  "account get-account-information") printf 'mc-techcon-2026-%s\r\n' "${AWS_PROFILE#tp-}" ;;
  "cloudfront list-key-value-stores")
    [ -f "$S/flag-nokvs" ] && { printf 'None\r\n'; exit 0; }
    printf 'arn:aws:cloudfront::481116707014:key-value-store/0a1b2c3d-1111-2222-3333-444455556666\r\n' ;;
  "cloudfront-keyvaluestore describe-key-value-store") printf 'ETAG1\r\n' ;;
  "cloudfront-keyvaluestore put-key")
    [ -f "$S/flag-putfail" ] && exit 1
    [ "$(arg if-match)" = ETAG1 ] || exit 3
    arg value > "$S/cred" ;;
  "cloudfront-keyvaluestore get-key") [ -f "$S/cred" ] || exit 254; printf '%s\r\n' "$(cat "$S/cred")" ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  local PW='Team6-Secret-2026'
  run() { local in=$1; shift; printf '%s' "$in" | AWS_CLI="$T/aws" bash "$ROOT/ops/edge-pass.sh" "$@" > "$T/out" 2>&1; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -4; ng=$((ng+1)); fi; }
  reset() { rm -f "$S"/*; }
  local want; want=$(printf '%s' "team6:$PW" | sha256sum | cut -c1-64)

  reset; rc=$(run "$PW"$'\n'"$PW"$'\n' set team6)
  check "set：「チーム名:パスワード」の sha256 を cred に置く" '[ "$rc" = 0 ] && [ "$(cat "$S/cred")" = "$want" ]'
  check "set：パスワードの平文は呼び出しの引数にも出力にも出ない" '! grep -q "$PW" "$S/calls" && ! grep -q "$PW" "$T/out"'
  check "set：ETag を付けて書く（同時の書き換えを上書きしない）" 'grep -q -- "--if-match ETAG1" "$S/calls"'
  rc=$(run "" check team6)
  check "check：登録済みなら OK・値は出さない" '[ "$rc" = 0 ] && grep -q "登録済み" "$T/out" && ! grep -q "$want" "$T/out"'
  reset; rc=$(run "" check team6)
  check "check：未登録なら NG（誰も入れない）" '[ "$rc" = 1 ] && grep -q "未登録" "$T/out"'
  reset; rc=$(run "$PW"$'\n'"Other-Secret-2026"$'\n' set team6)
  check "2回の入力が違えば書かない" '[ "$rc" = 2 ] && [ ! -f "$S/cred" ]'
  reset; rc=$(run "short1"$'\n'"short1"$'\n' set team6)
  check "10文字未満は書かない" '[ "$rc" = 2 ] && [ ! -f "$S/cred" ]'
  reset; rc=$(run "teamonepass1"$'\n'"teamonepass1"$'\n' set team6)
  check "大文字が無いパスワードは書かない（ops/lib/pwrule.sh と Cognito に合わせる）" '[ "$rc" = 2 ] && [ ! -f "$S/cred" ]'
  reset; rc=$(run "Sample01Key"$'\n'"Sample01Key"$'\n' set team1 team01ID)
  want2=$(printf '%s:%s' team01ID Sample01Key | sha256sum | cut -c1-64)
  check "ユーザー名を指定できる（12/9：team01ID の形）" '[ "$rc" = 0 ] && [ "$(cat "$S/cred")" = "$want2" ]'
  reset; rc=$(run "" set team1 "bad user")
  check "ユーザー名に空白などは使えない" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ]'
  reset; rc=$(run "OnlyLettersHere"$'\n'"OnlyLettersHere"$'\n' set team6)
  check "数字が無いパスワードは書かない" '[ "$rc" = 2 ] && [ ! -f "$S/cred" ]'
  reset; rc=$(run "Team6:Secret-2026"$'\n'"Team6:Secret-2026"$'\n' set team6)
  check "「:」を含むパスワードは書かない" '[ "$rc" = 2 ] && [ ! -f "$S/cred" ]'
  reset; touch "$S/flag-nokvs"; rc=$(run "$PW"$'\n'"$PW"$'\n' set team6)
  check "KVS が無い（edge_auth が off）なら止まる" '[ "$rc" = 2 ] && grep -q "tp-team6-edge" "$T/out"'
  reset; touch "$S/flag-putfail"; rc=$(run "$PW"$'\n'"$PW"$'\n' set team6)
  check "書き込みに失敗したら NG（成功と言わない）" '[ "$rc" = 1 ] && ! grep -q "^OK" "$T/out"'
  reset; rc=$(run "" set team9)
  check "知らない環境は止まる" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ]'
  reset; rc=$(run "" set)
  check "環境の指定が無ければ使い方を出す" '[ "$rc" = 2 ] && grep -q "使い方" "$T/out"'

  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
