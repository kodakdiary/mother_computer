#!/usr/bin/env bash
# ops/judge-logins.sh（採点の審査用ログインを作る・揃える。台帳 L-88）の検査：偽物の AWS（Cognito のユーザー・グループ・パスワードをファイルで持つ）と偽物の curl。
# 本物の AWS には触らない。login.json は一時リポジトリに書く。
set -u
main() {
  local source_root; source_root=$(cd "$(dirname "$0")/../.." && pwd) || return 1
  T=$(mktemp -d) || return 1
  trap 'rm -rf -- "$T"' EXIT
  local ROOT="$T/repo" E=team5
  local LJ="$ROOT/ops/.out/judge/$E/login.json"
  mkdir -p "$ROOT/ops/lib" || return 1
  cp "$source_root/.gitignore" "$ROOT/" || return 1
  cp "$source_root/ops/judge-logins.sh" "$source_root/ops/partner.sh" "$ROOT/ops/" || return 1
  cp "$source_root/ops/lib/envmap.sh" "$source_root/ops/lib/pwrule.sh" "$ROOT/ops/lib/" || return 1
  git init -q "$ROOT" || return 1
  git -C "$ROOT" check-ignore -q "ops/.out/judge/$E/login.json" || return 1
  . "$source_root/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"
  single_envs "$source_root/ops/envs.conf" > "$T/single.conf"; export TP_ENVS_CONF="$T/single.conf"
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
  "cognito-idp list-user-pool-clients")
    [ -f "$S/flag-noops" ] && { printf 'None\r\n'; exit 0; }
    echo "$ALL" | grep -q "ClientName=='tp-team5-ops'" || { echo "運営用のクライアントを名前で選んでいない" >&2; exit 98; }
    printf 'opsclient\r\n' ;;
  "cognito-idp describe-user-pool-client") printf 'shh-secret\r\n' ;;
  "cognito-idp get-group") [ -f "$S/g-$(arg group-name)" ] || exit 254 ;;
  "cognito-idp create-group") touch "$S/g-$(arg group-name)" ;;
  "cognito-idp admin-get-user") [ -f "$S/u-$u" ] || exit 254 ;;
  "cognito-idp admin-create-user") echo "$u" >> "$S/created"; touch "$S/u-$u" ;;
  "cognito-idp admin-add-user-to-group") g=$(arg group-name); grep -qx "$g" "$S/m-$u" 2>/dev/null || echo "$g" >> "$S/m-$u" ;;
  "cognito-idp admin-list-groups-for-user") cat "$S/m-$u" 2>/dev/null | tr '\n' '\t'; printf '\r\n' ;;
  "cognito-idp admin-set-user-password") printf '%s' "$(arg password)" > "$S/pw-$u" ;;
  "cognito-idp admin-enable-user") echo True > "$S/u-$u" ;;
  "cognito-idp initiate-auth")
    p=$(echo "$ALL" | grep -oE 'USERNAME=[^,]+,PASSWORD=[^,]+,SECRET_HASH=[^ ]+')
    un=${p#USERNAME=}; un=${un%%,*}; pw=${p#*PASSWORD=}; pw=${pw%%,*}; h=${p##*SECRET_HASH=}
    want=$(printf '%s' "$un$(arg client-id)" | openssl dgst -sha256 -hmac shh-secret -binary | base64)
    [ "$(arg client-id)" = opsclient ] && [ "$h" = "$want" ] && [ -f "$S/pw-$un" ] && [ "$(cat "$S/pw-$un")" = "$pw" ] || exit 254
    printf 'tok%0120d.%s\r\n' 0 "$un" ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  # 偽物の curl：トークンの末尾のユーザー名から、本部（staff）か事業者（partner＋op-）かを返す（API の /api/admin/me と同じ形）
  cat > "$T/curl" <<'FAKE'
#!/usr/bin/env bash
S=__S__
tok=$(echo "$*" | grep -oE 'Bearer [^ ]+' | awk '{print $2}'); u=${tok##*.}
if grep -qx staff "$S/m-$u" 2>/dev/null; then echo '{"role":"hq"}'
else op=$(grep '^op-' "$S/m-$u" | head -1); echo "{\"role\":\"partner\",\"operator\":\"${op#op-}\"}"; fi
FAKE
  sed -i "s#__S__#$S#" "$T/curl"; chmod +x "$T/curl"
  run() { AWS_CLI="$T/aws" CURL="$T/curl" bash "$ROOT/ops/judge-logins.sh" "$@" > "$T/out" 2>&1; echo $?; }
  lj() { node -e "const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log($1)" "$LJ" | tr -d '\r'; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -8; ng=$((ng+1)); fi; }
  reset() { rm -f "$S"/* "$LJ"; touch "$S/g-staff"; mkdir -p "$(dirname "$LJ")"; printf '{"base":"http://alb.example","password":"Common-Pw-1","edge":{"base":"https://x.cloudfront.net","user":"e","password":"p"}}' > "$LJ"; }

  reset; rc=$(run $E)
  check "4人を作り、本部は staff・事業者は partner と op-<会社> だけ" '[ "$rc" = 0 ] && [ "$(sort "$S/m-judge-hq" | tr "\n" " ")" = "staff " ] && [ "$(sort "$S/m-judge-veltoria" | tr "\n" " ")" = "op-VELTORIA partner " ] && [ "$(sort "$S/m-judge-pockestay" | tr "\n" " ")" = "op-POCKESTAY partner " ] && [ -f "$S/m-judge-miora" ]'
  check "API が同じ役割と見る（本部＝hq・事業者＝partner/会社）" 'grep -q "OK  judge-hq: API が hq" "$T/out" && grep -q "OK  judge-pockestay: API が partner/POCKESTAY" "$T/out" && grep -q "OK 4 / NG 0" "$T/out"'
  check "login.json に users・passwords・運営用のクライアントを書き、base・edge・共通の password は残す" '[ "$(lj "j.users.HQ+\" \"+j.users.MIORA+\" \"+j.clientId+\" \"+j.clientSecret+\" \"+j.base+\" \"+j.edge.user+\" \"+j.password")" = "judge-hq judge-miora opsclient shh-secret http://alb.example e Common-Pw-1" ]'
  check "パスワードは login.json と Cognito で同じ・決まりに合う・画面に出さない" '[ "$(lj "j.passwords.VELTORIA")" = "$(cat "$S/pw-judge-veltoria")" ] && [[ "$(cat "$S/pw-judge-hq")" =~ [A-Z] ]] && ! grep -qF "$(cat "$S/pw-judge-hq")" "$T/out"'
  check "参加者のユーザー（team0NID・事業者コード）は触らない" '! grep -E -- "--username (team0[1-6]ID|veltoria|miora|pockestay)( |$)" "$S/calls"'
  local before created; before=$(cat "$S/pw-judge-hq"); created=$(wc -l < "$S/created"); rc=$(run $E)
  check "もう一度流しても同じ（作り直さない・パスワードを変えない）" '[ "$rc" = 0 ] && [ "$created" = 4 ] && [ "$(wc -l < "$S/created")" = 4 ] && [ "$(cat "$S/pw-judge-hq")" = "$before" ]'
  rm -f "$S/u-judge-miora"; rc=$(run $E)
  check "消えた審査用ユーザーは作り直し、パスワードも新しくする" '[ "$rc" = 0 ] && [ "$(cat "$S/pw-judge-miora")" = "$(lj "j.passwords.MIORA")" ]'

  reset; echo partner > "$S/m-judge-hq"; touch "$S/u-judge-hq"; rc=$(run $E)
  check "judge-hq が事業者のグループに入っていれば本部にしない（NG）" '[ "$rc" = 1 ] && grep -q "NG judge-hq: 事業者のグループ" "$T/out" && ! grep -qx staff "$S/m-judge-hq"'
  reset; touch "$S/flag-noops"; rc=$(run $E)
  check "運営用のクライアントが無ければ何も作らずに止める" '[ "$rc" = 2 ] && [ ! -f "$S/created" ]'
  reset; rm -f "$LJ"; rc=$(run $E)
  check "login.json が無くても作り、base が無いことを知らせる" '[ "$rc" = 0 ] && grep -q "base（http://<ALB の名前>）が無い" "$T/out" && [ "$(lj "j.users.POCKESTAY")" = judge-pockestay ]'
  reset; rc=$(run master)
  check "team1〜6 だけ" '[ "$rc" = 2 ] && [ ! -f "$S/calls" ]'

  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
