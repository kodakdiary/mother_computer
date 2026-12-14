#!/usr/bin/env bash
# ops/sso.sh の検査：偽物の AWS（Identity Center をファイルで持つ）で確かめる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"
  # チーム別アカウント（架空の ID）の表と、全部が運営アカウントの表（割り当てを止めることの確認用）
  single_envs "$ROOT/ops/envs.conf" > "$T/single.conf"
  awk '/^team[1-6] / { n = substr($1, 5); printf "%-6s %s%s%s%s%s%s%s%s%s%s%s%s %s -\n", $1, n,n,n,n,n,n,n,n,n,n,n,n, $3; next } { print }' "$T/single.conf" > "$T/teams.conf"
  export TP_ENVS_CONF="$T/teams.conf" TP_SSO_POLL=0 TP_SSO_TRIES=5
  # 今の時刻を固定する（締め切り後の凍結の時刻 12/17 15:00Z より前。CI をいつ流しても同じ結果に）
  export TP_SSO_NOW=2026-12-10T00:00:00Z
  local S=$T/s; mkdir -p "$S"
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
printf '%s\n' "$*" | tr '\n' ' ' >> "$S/calls"; echo >> "$S/calls"
A=("$@")
arg() { local k=--$1 i; for ((i = 0; i < ${#A[@]}; i++)); do [ "${A[$i]}" = "$k" ] && { printf '%s' "${A[$((i+1))]}"; return; }; done; }
nf() { echo "An error occurred (ResourceNotFoundException) when calling the $1 operation: not found" >&2; exit 254; }
altval() { arg alternate-identifier | sed 's/.*"AttributeValue":"\([^"]*\)".*/\1/'; }
touch "$S/ps" "$S/groups" "$S/users" "$S/mem" "$S/assign" "$S/managed" "$S/prov"
# 許可セットの反映の状態：$S/prov に「アカウント LATEST|STALE」。中身を変えると全部 STALE、反映（provision）で LATEST
setprov() { awk -v a="$1" '$1 != a' "$S/prov" > "$S/prov.new"; [ -n "$2" ] && echo "$1 $2" >> "$S/prov.new"; mv "$S/prov.new" "$S/prov"; }
allstale() { awk '{ print $1, "STALE" }' "$S/prov" > "$S/prov.new"; mv "$S/prov.new" "$S/prov"; }
case "$1 $2" in
  "sts get-caller-identity") printf '999999999999\r\n' ;;
  "organizations describe-organization") printf '777777777777\r\n' ;;
  # 組織の置き場（持ち主 777777777777）。flag-acctinst があれば、委任先のアカウントだけの置き場（持ち主 999999999999）も見える（12/11 実例）
  # flag-orginst2 は組織の置き場が2つ見える異常
  "sso-admin list-instances")
    extra=0; [ -f "$S/flag-acctinst" ] && extra=1
    org=1; [ -f "$S/flag-orginst2" ] && org=2
    case "$(arg query)" in
      'length(Instances)') printf '%s\r\n' $((org + extra)) ;;
      "length(Instances[?OwnerAccountId=='777777777777'])") printf '%s\r\n' "$org" ;;
      "Instances[?OwnerAccountId=='777777777777'] | [0].[InstanceArn,IdentityStoreId]") printf 'arn:aws:sso:::instance/ssoins-0123456789abcdef\td-0123456789\r\n' ;;
      *) exit 9 ;;
    esac ;;
  "sso-admin list-permission-sets") cut -d' ' -f2 "$S/ps" | tr '\n' '\t'; echo ;;
  # ps-admin は会社の管理者の許可セット（AdministratorAccess。$S/ps には載せない＝作る許可セットの番号をずらさない）
  "sso-admin describe-permission-set") a=$(arg permission-set-arn); [ "${a##*/}" = ps-admin ] && { echo AdministratorAccess; exit 0; }; awk -v a="$a" '$2 == a { print $1 }' "$S/ps" ;;
  "sso-admin create-permission-set")
    a="arn:aws:sso:::permissionSet/ssoins-0123456789abcdef/ps-$(wc -l < "$S/ps")abc"
    echo "$(arg name) $a" >> "$S/ps"; echo "$a" ;;
  "sso-admin list-managed-policies-in-permission-set") tr '\n' '\t' < "$S/managed"; echo ;;
  "sso-admin attach-managed-policy-to-permission-set") arg managed-policy-arn >> "$S/managed"; echo >> "$S/managed"; allstale ;;
  # インラインのポリシーは許可セットごと（最初に作ったもの＝本番の tp-participant は $S/inline、ほかは $S/inline-<ps-…>）
  "sso-admin get-inline-policy-for-permission-set") b=$(arg permission-set-arn); b=${b##*/}; f=$S/inline; [ "$b" = ps-0abc ] || f=$S/inline-$b; [ -f "$f" ] && cat "$f" || echo "" ;;
  "sso-admin put-inline-policy-to-permission-set") b=$(arg permission-set-arn); b=${b##*/}; f=$S/inline; [ "$b" = ps-0abc ] || f=$S/inline-$b; arg inline-policy > "$f"; allstale ;;
  "sso-admin list-accounts-for-provisioned-permission-set")
    case "$(arg provisioning-status)" in
      "") cut -d' ' -f1 "$S/prov" ;;
      LATEST_PERMISSION_SET_PROVISIONED) awk '$2 == "LATEST" { print $1 }' "$S/prov" ;;
      LATEST_PERMISSION_SET_NOT_PROVISIONED) awk '$2 == "STALE" { print $1 }' "$S/prov" ;;
      *) exit 9 ;;
    esac | tr '\n' '\t'; echo ;;
  "sso-admin provision-permission-set")
    # 1アカウントずつ（ALL_PROVISIONED_ACCOUNTS は承認外のアカウントにも届くので使わせない）
    [ "$(arg target-type)" = AWS_ACCOUNT ] && [ -n "$(arg target-id)" ] || exit 9
    a=$(arg target-id); echo "$a" >> "$S/provisioned"
    if [ -f "$S/flag-provfail-$a" ]; then echo "req-pf-$a"
    elif [ -f "$S/flag-provhang" ]; then echo "req-ph-$a"
    else [ -f "$S/flag-provlie" ] || setprov "$a" LATEST; echo "req-p-$a"; fi ;;
  "sso-admin describe-permission-set-provisioning-status")
    case "$(arg query)" in
      PermissionSetProvisioningStatus.FailureReason) echo "fake provisioning error" ;;
      *) case "$(arg provision-permission-set-request-id)" in req-pf-*) echo FAILED ;; req-ph-*) echo IN_PROGRESS ;; *) echo SUCCEEDED ;; esac ;;
    esac ;;
  "sso-admin list-account-assignments") awk -v a="$(arg account-id)" '$1 == a { print $2 }' "$S/assign" | tr '\n' '\t'; echo ;;
  "sso-admin create-account-assignment")
    [ "$(arg target-type)" = AWS_ACCOUNT ] && [ "$(arg principal-type)" = GROUP ] || exit 9
    echo "$(arg target-id) $(arg principal-id)" > "$S/pending"; echo "$(arg target-id) $(arg principal-id) $(arg permission-set-arn)" > "$S/pendps"; echo "req-c-$(arg target-id)" ;;
  "sso-admin describe-account-assignment-creation-status")
    if [ "$(arg query)" = AccountAssignmentCreationStatus.FailureReason ]; then echo "Received a 404 status error: fake"; exit 0; fi
    n=$(cat "$S/inprog" 2>/dev/null || echo 0)
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$S/inprog"; echo IN_PROGRESS; exit 0; fi
    [ -f "$S/flag-fail" ] && { echo FAILED; exit 0; }
    [ -f "$S/pending" ] && { cat "$S/pending" >> "$S/assign"; cat "$S/pendps" >> "$S/assignps"; setprov "$(cut -d' ' -f1 "$S/pending")" LATEST; rm -f "$S/pending" "$S/pendps"; }
    echo SUCCEEDED ;;
  "sso-admin delete-account-assignment")
    awk -v a="$(arg target-id)" -v g="$(arg principal-id)" '!($1 == a && $2 == g)' "$S/assign" > "$S/assign.new"; mv "$S/assign.new" "$S/assign"
    grep -q "^$(arg target-id) " "$S/assign" || setprov "$(arg target-id)" ""   # 最後の割り当てが外れると許可セットも外れる
    echo req-d ;;
  "sso-admin describe-account-assignment-deletion-status") echo SUCCEEDED ;;
  "identitystore get-group-id") v=$(altval); id=$(awk -v n="$v" '$1 == n { print $2 }' "$S/groups"); [ -n "$id" ] || nf GetGroupId; echo "$id" ;;
  "identitystore create-group") id="g-$(arg display-name)"; echo "$(arg display-name) $id" >> "$S/groups"; echo "$id" ;;
  "identitystore get-user-id") v=$(altval); id=$(awk -v n="$v" '$1 == n { print $2 }' "$S/users"); [ -n "$id" ] || nf GetUserId; echo "$id" ;;
  "identitystore get-group-membership-id")
    u=$(arg member-id); u=${u#UserId=}
    grep -qx "$(arg group-id) $u" "$S/mem" || nf GetGroupMembershipId; echo m-1 ;;
  "identitystore create-group-membership") u=$(arg member-id); echo "$(arg group-id) ${u#UserId=}" >> "$S/mem"; echo m-new ;;
  "identitystore list-group-memberships")
    case "$(arg query)" in
      'GroupMemberships[].MemberId.UserId') awk -v g="$(arg group-id)" '$1 == g { print $2 }' "$S/mem" | tr '\n' '\t'; echo ;;
      *) grep -c "^$(arg group-id) " "$S/mem" || true ;;
    esac ;;
  "identitystore describe-user") awk -v i="$(arg user-id)" '$2 == i { print $1 }' "$S/users" ;;
  # ユーザーが入れるアカウントと許可セット（1行に「アカウント 許可セットの ARN」）：$S/access に「ユーザーID アカウント [許可セットの ARN]」
  # （省くと ps-admin）。チームのグループの割り当ては $S/mem と $S/assign から（許可セットは $S/assignps、無ければ最初に作った tp-participant）
  "sso-admin list-account-assignments-for-principal")
    [ "$(arg query)" = 'AccountAssignments[].[AccountId,PermissionSetArn]' ] || exit 9
    u=$(arg principal-id); P0=arn:aws:sso:::permissionSet/ssoins-0123456789abcdef
    awk -v u="$u" -v d="$P0/ps-admin" '$1 == u { printf "%s\t%s\r\n", $2, ($3 == "" ? d : $3) }' "$S/access" 2>/dev/null
    for g in $(awk -v u="$u" '$2 == u { print $1 }' "$S/mem"); do
      awk -v g="$g" '$2 == g { print $1 }' "$S/assign" | while read -r a; do
        p=$(awk -v a="$a" -v g="$g" '$1 == a && $2 == g { print $3; exit }' "$S/assignps" 2>/dev/null); printf '%s\t%s\r\n' "$a" "${p:-$P0/ps-0abc}"
      done
    done ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  run() { AWS_CLI="$T/aws" bash "$ROOT/ops/sso.sh" "$@" > "$T/out" 2>&1; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -6; ng=$((ng+1)); fi; }
  reset() { rm -f "$S"/*; printf 'taro.a g-u1\nhanako.b g-u2\njiro.c g-u3\n' > "$S/users"; }
  writes() { grep -cE '^(sso-admin|identitystore) (create|put|attach|delete|provision)' "$S/calls" 2>/dev/null || true; }
  local rc

  # 12/12 予行で実例：許可セットがまだ無いと status が「UNAPPROVED: unbound variable」で止まり、残りの確かめを飛ばした
  reset; rc=$(run status)
  check "status：許可セットがまだ無くても最後まで流れる（未設定の変数で止まらない）" '! grep -q "unbound variable" "$T/out" && grep -q "まだ無い" "$T/out" && grep -qE "^team6 " "$T/out"'
  reset; rc=$(run prepare)
  check "prepare（試し）：何も変えない・予定を出す" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ] && grep -q "予定: 許可セット tp-participant を作る" "$T/out" && grep -q "予定: グループ tp-team5 を作る" "$T/out"'
  rc=$(run prepare --yes)
  check "prepare --yes：許可セット・ReadOnlyAccess・追加の許可・グループ6つを作る" '[ "$rc" = 0 ] && grep -q "^tp-participant " "$S/ps" && grep -qx "arn:aws:iam::aws:policy/ReadOnlyAccess" "$S/managed" && [ "$(wc -l < "$S/groups")" = 6 ]'
  check "prepare --yes：追加の許可・拒否はファイルの中身そのまま" '[ "$(tr -d " \r\n\t" < "$S/inline")" = "$(tr -d " \r\n\t" < "$ROOT/ops/policy/participant-permset.json")" ]'
  check "prepare --yes：ログインの長さ 8時間" 'grep -q -- "--session-duration PT8H" "$S/calls"'
  : > "$S/calls"; rc=$(run prepare --yes)
  check "prepare をもう一度：何も変えない（何度流しても同じ）" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ] && grep -q "同じ: 追加の許可" "$T/out"'
  echo '{"Version":"2012-10-17","Statement":[]}' > "$S/inline"; echo "111111111111 g-tp-team1" >> "$S/assign"; echo "111111111111 LATEST" >> "$S/prov"; : > "$S/calls"
  rc=$(run prepare --yes)
  check "中身が違えば書き直し、割り当て済みのアカウントへ反映し直す" '[ "$rc" = 0 ] && grep -q "put-inline-policy" "$S/calls" && [ -f "$S/provisioned" ] && grep -q "反映し直した" "$T/out"'
  echo "arn:aws:iam::aws:policy/AdministratorAccess" >> "$S/managed"; rc=$(run prepare)
  check "想定外の管理ポリシー（AdministratorAccess）が付いていれば NG" '[ "$rc" = 1 ] && grep -q "想定外の管理ポリシー" "$T/out"'

  reset; run prepare --yes >/dev/null; : > "$S/calls"
  rc=$(run members tp-team1 taro.a hanako.b)
  check "members（試し）：入れない" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ] && grep -q "予定: taro.a を tp-team1 に入れる" "$T/out"'
  rc=$(run members tp-team1 taro.a hanako.b --yes)
  check "members --yes：2人を入れる" '[ "$rc" = 0 ] && [ "$(grep -c "^g-tp-team1 " "$S/mem")" = 2 ]'
  : > "$S/calls"; rc=$(run members tp-team1 taro.a --yes)
  check "members をもう一度：入っていれば何もしない" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ] && grep -q "入っている: taro.a" "$T/out"'
  rc=$(run members tp-team2 jiro.c nobody.x --yes)
  check "いないユーザーが1人でもいれば誰も入れない" '[ "$rc" = 1 ] && ! grep -q "^g-tp-team2 " "$S/mem" && grep -q "nobody.x" "$T/out"'
  rc=$(run members tp-team2 taro.a --yes)
  check "ほかのチームのグループに入っている人は入れない" '[ "$rc" = 1 ] && ! grep -q "^g-tp-team2 " "$S/mem" && grep -q "tp-team1 に入っている" "$T/out"'
  rc=$(run members admins taro.a --yes)
  check "tp-team1〜6 以外のグループは止める" '[ "$rc" = 2 ]'

  : > "$S/calls"; rc=$(run assign team1)
  check "assign（試し）：割り当てない" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ] && grep -q "予定: tp-team1（2人）→ team1（111111111111）" "$T/out"'
  rc=$(run assign team1 --yes)
  check "assign --yes：teamN のアカウント・グループ・許可セットで割り当てる" '[ "$rc" = 0 ] && grep -qx "111111111111 g-tp-team1" "$S/assign" && grep -q -- "--principal-type GROUP" "$S/calls" && grep -q -- "--permission-set-arn arn:aws:sso:::permissionSet/" "$S/calls"'
  : > "$S/calls"; rc=$(run assign team1 --yes)
  check "assign をもう一度：割り当て済みなら何もしない" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ] && grep -q "割り当て済み" "$T/out"'
  echo 2 > "$S/inprog"; rc=$(run assign team2 --yes)
  check "IN_PROGRESS の間は待ち、SUCCEEDED で割り当てた" '[ "$rc" = 0 ] && grep -qx "222222222222 g-tp-team2" "$S/assign" && [ "$(grep -c "describe-account-assignment-creation-status" "$S/calls")" -ge 3 ]'
  check "0人のグループは注意を出す" 'grep -q "tp-team2 は0人" "$T/out"'
  touch "$S/flag-fail"; rc=$(run assign team3 --yes)
  check "FAILED なら NG（成功と言わない）・理由を出す" '[ "$rc" = 1 ] && ! grep -q "^OK" "$T/out" && grep -q "404" "$T/out" && ! grep -q "^333333333333" "$S/assign"'
  rm -f "$S/flag-fail"; echo 99 > "$S/inprog"; rc=$(run assign team3 --yes)
  check "終わらなければ待ちきれないで NG" '[ "$rc" = 1 ] && grep -q "終わらない" "$T/out"'
  rm -f "$S/inprog" "$S/pending"
  : > "$S/calls"; rc=$(run assign master --yes)
  check "master は止める（AWS を呼ぶ前）" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  rc=$(run assign team9 --yes)
  check "知らないチームは止める（AWS を呼ぶ前）" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  rc=$(TP_ENVS_CONF="$T/single.conf" run assign team4 --yes)
  check "運営アカウント 481116707014 の行のチームは止める" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ] && grep -q "運営アカウント" "$T/out"'
  sed 's/^team4 .*/team4  123456789012 ap-northeast-1 -/' "$T/teams.conf" > "$T/unknown.conf"
  rc=$(TP_ENVS_CONF="$T/unknown.conf" run assign team4 --yes)
  check "確認済みの一覧に無いアカウントは止める" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  : > "$S/calls"
  rc=$(run assign team1 team6 --yes)
  check "参考組への本番割当は混在時も AWS 呼び出し前に拒否" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ] && grep -q "参加者割り当ての対象外" "$T/out"'
  rc=$(run assign team1 team2 team3 team4 team5)
  check "複数のチームを並べて試せる" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ]'
  : > "$S/calls"; rc=$(run assign)
  check "assign の既定は team1〜5（team6 は含めない）" '[ "$rc" = 0 ] && grep -q "team5（555555555555）" "$T/out" && ! grep -q "team6" "$T/out"'

  sed -i 's/^111111111111 LATEST$/111111111111 STALE/' "$S/prov"; rc=$(run status)
  check "status：表を出す（割り当て・人数・反映）" '[ "$rc" = 0 ] && grep -E "^team1 +111111111111 +2 +あり +未反映" "$T/out" >/dev/null && grep -E "^team6 +666666666666 +0 +なし" "$T/out" >/dev/null'
  sed -i 's/^111111111111 STALE$/111111111111 LATEST/' "$S/prov"; rc=$(run status team1)
  check "status：反映が最新なら「最新」" '[ "$rc" = 0 ] && grep -E "^team1 .* 最新" "$T/out" >/dev/null'
  echo "111111111111 g-tp-team3" >> "$S/assign"; rc=$(run status team1)
  check "status：ほかのチームのグループが割り当てられていれば「他1」" 'grep -q "あり＋他1" "$T/out"'
  sed -i '/^111111111111 g-tp-team3$/d' "$S/assign"
  rc=$(run status --yes)
  check "status に --yes は要らない（止める）" '[ "$rc" = 2 ]'

  # 12/11 実例：参加者（弓岡さん）が会社のグループ経由で管理アカウントに入れた＝全チームに乗り移れる。status が NG で出す
  u1=$(awk 'NR == 1 { print $2 }' "$S/mem"); n1=$(awk -v i="$u1" '$2 == i { print $1 }' "$S/users")
  echo "$u1 777777777777" > "$S/access"; rc=$(run status team1 team2)
  check "参加者がほかのアカウント（管理アカウント）にも入れたら NG・名前と「乗り移れる」を出す" '[ "$rc" = 1 ] && grep -q "NG .* $n1 がほかのアカウントにも入れる: 777777777777（管理アカウント" "$T/out" && ! grep -q "^OK status" "$T/out"'
  printf '%s 組織の管理者\n' "$n1" > "$T/exc.conf"; rc=$(TP_SSO_EXCEPTIONS="$T/exc.conf" run status team1 team2)
  check "例外に書いた人は注意だけ（NG にしない）" '[ "$rc" = 0 ] && grep -q "注意（例外に記載" "$T/out" && grep -q "^OK status" "$T/out"'
  # GPT ⑮：アカウントだけでなく許可セットも照合する。自チームのアカウントでも tp-participant 以外（AdministratorAccess）なら NG
  : > "$S/access"; rc=$(run status team1 team2)
  check "自チームのアカウントに tp-participant だけなら NG にしない" '[ "$rc" = 0 ] && grep -q "^OK status" "$T/out" && ! grep -q "ほかのアカウントにも入れる" "$T/out"'
  echo "$u1 111111111111" > "$S/access"; rc=$(run status team1 team2)
  check "自チームのアカウントに AdministratorAccess も持っていれば NG（許可セットの名前を出す）" '[ "$rc" = 1 ] && grep -q "NG .* $n1 がほかのアカウントにも入れる: 111111111111（自チームのアカウントだが許可セット AdministratorAccess" "$T/out" && ! grep -q "^OK status" "$T/out"'
  rc=$(TP_SSO_EXCEPTIONS="$T/exc.conf" run status team1 team2)
  check "自チームの別の許可セットも、例外に書いた人は注意だけ" '[ "$rc" = 0 ] && grep -q "注意（例外に記載.*自チームのアカウントだが許可セット AdministratorAccess" "$T/out"'
  echo "$u1 111111111111 arn:aws:sso:::permissionSet/ssoins-0123456789abcdef/ps-0abc" > "$S/access"; rc=$(run status team1 team2)
  check "自チームのアカウントに個人でも tp-participant なら NG にしない" '[ "$rc" = 0 ] && grep -q "^OK status" "$T/out"'
  printf '%s 777777777777\n%s 777777777777 arn:aws:sso:::permissionSet/ssoins-0123456789abcdef/ps-0abc\n' "$u1" "$u1" > "$S/access"; rc=$(run status team1 team2)
  check "ほかのアカウントに許可セット2つでも、アカウントは1回だけ出す" '[ "$rc" = 1 ] && [ "$(grep -o "777777777777（管理" "$T/out" | wc -l)" = 1 ]'
  : > "$S/access"

  # 12/11 実例：委任先の大会用アカウントに空のアカウントインスタンスがあり、置き場が2つ見えて止まった
  touch "$S/flag-acctinst"; rc=$(run status team1)
  check "アカウントだけの置き場が見えても、組織の置き場を選んで進む（注意を出す）" '[ "$rc" = 0 ] && grep -q "アカウントだけの置き場が 1 個" "$T/out" && grep -q "ssoins-0123456789abcdef" "$T/out" && grep -E "^team1 +111111111111" "$T/out" >/dev/null'
  rm -f "$S/flag-acctinst"; touch "$S/flag-orginst2"; : > "$S/calls"; rc=$(run prepare --yes)
  check "組織の置き場が2つ見えたら何も変えずに止める" '[ "$rc" != 0 ] && grep -q "組織の Identity Center の置き場が1つではない（2" "$T/out" && [ "$(writes)" = 0 ]'
  rm -f "$S/flag-orginst2"

  : > "$S/calls"; rc=$(run unassign team1)
  check "unassign（試し）：外さない" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ] && grep -q "予定: tp-team1 → team1" "$T/out"'
  rc=$(run unassign team1 team2 --yes)
  check "unassign --yes：外す" '[ "$rc" = 0 ] && ! grep -q "^111111111111 " "$S/assign" && ! grep -q "^222222222222 " "$S/assign"'
  : > "$S/calls"; rc=$(run unassign team1 --yes)
  check "unassign をもう一度：何もしない" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ] && grep -q "割り当て無し" "$T/out"'
  rc=$(run unassign master --yes)
  check "unassign も master は止める" '[ "$rc" = 2 ]'

  # 許可セットの反映（provision）：途中の失敗を次の prepare／assign が拾う・承認外のアカウントに入っていれば止める
  run assign team1 team2 --yes >/dev/null
  echo '{"Version":"2012-10-17","Statement":[{"Effect":"Deny","Action":"x:Old","Resource":"*"}]}' > "$S/inline"
  touch "$S/flag-provfail-222222222222"; rc=$(run prepare --yes)
  check "反映し直しが一部のアカウントで FAILED なら NG（OK と言わない）・理由を出す" '[ "$rc" = 1 ] && ! grep -q "^OK" "$T/out" && grep -q "fake provisioning error" "$T/out" && grep -qx "111111111111 LATEST" "$S/prov" && grep -qx "222222222222 STALE" "$S/prov"'
  rc=$(run status team1 team2)
  check "status：チームごとに「最新／未反映」" '[ "$rc" = 0 ] && grep -E "^team1 .* 最新$" "$T/out" >/dev/null && grep -E "^team2 .* 未反映$" "$T/out" >/dev/null'
  : > "$S/calls"; rc=$(run prepare)
  check "prepare（試し）：中身が同じでも未反映のアカウントを反映し直す予定に出す" '[ "$rc" = 0 ] && [ "$(writes)" = 0 ] && grep -q "予定: team2（222222222222）に許可セットの最新の中身を反映し直す" "$T/out" && ! grep -q "予定: team1" "$T/out"'
  rc=$(run assign team2 --yes)
  check "assign：割り当て済みでも未反映なら反映し直し、FAILED なら NG" '[ "$rc" = 1 ] && grep -q "割り当て済み: tp-team2" "$T/out" && grep -q "fake provisioning error" "$T/out" && ! grep -q "^OK" "$T/out"'
  rm -f "$S/flag-provfail-222222222222"; : > "$S/calls"; rc=$(run prepare --yes)
  check "もう一度 prepare --yes：中身は同じのまま、未反映のアカウントだけを1つずつ反映し直す" '[ "$rc" = 0 ] && grep -q "^OK prepare" "$T/out" && ! grep -q "put-inline-policy" "$S/calls" && [ "$(grep -c "provision-permission-set " "$S/calls")" = 1 ] && grep -q "provision-permission-set .*--target-type AWS_ACCOUNT --target-id 222222222222" "$S/calls" && grep -qx "222222222222 LATEST" "$S/prov"'
  sed -i 's/^111111111111 LATEST$/111111111111 STALE/' "$S/prov"; rc=$(run assign team1 --yes)
  check "assign：割り当て済みで未反映なら反映し直して最新を確かめてから OK" '[ "$rc" = 0 ] && grep -q "反映し直した: team1" "$T/out" && grep -qx "111111111111 LATEST" "$S/prov" && grep -q "^OK assign" "$T/out"'
  sed -i 's/^111111111111 LATEST$/111111111111 STALE/' "$S/prov"; touch "$S/flag-provlie"; rc=$(run assign team1 --yes)
  check "SUCCEEDED と返っても読み直して未反映なら NG" '[ "$rc" = 1 ] && grep -q "まだ未反映" "$T/out" && ! grep -q "^OK" "$T/out"'
  rm -f "$S/flag-provlie"; touch "$S/flag-provhang"; rc=$(run prepare --yes)
  check "反映し直しが終わらなければ待ちきれないで NG" '[ "$rc" = 1 ] && grep -q "終わらない" "$T/out" && ! grep -q "^OK" "$T/out"'
  rm -f "$S/flag-provhang"; run prepare --yes >/dev/null
  echo "123456789012 LATEST" >> "$S/prov"; sed -i 's/^111111111111 LATEST$/111111111111 STALE/' "$S/prov"
  : > "$S/calls"; rc=$(run prepare --yes)
  check "承認していないアカウントに許可セットが入っていれば prepare は何も変えずに NG" '[ "$rc" = 1 ] && [ "$(writes)" = 0 ] && grep -q "承認していないアカウント 123456789012" "$T/out"'
  : > "$S/calls"; rc=$(run assign team1 --yes)
  check "承認していないアカウントがあれば assign も何も変えずに NG" '[ "$rc" = 1 ] && [ "$(writes)" = 0 ] && grep -q "承認していないアカウント 123456789012" "$T/out"'
  rc=$(run status)
  check "承認していないアカウントがあれば status も NG（表は出す）" '[ "$rc" = 1 ] && grep -E "^team1 .* 未反映$" "$T/out" >/dev/null && grep -q "承認していないアカウント 123456789012" "$T/out"'
  sed -i 's/^123456789012 LATEST$/481116707014 STALE/' "$S/prov"; : > "$S/calls"; rc=$(run prepare --yes)
  check "運営アカウント 481116707014 に入っていても NG（反映し直さない）" '[ "$rc" = 1 ] && [ "$(writes)" = 0 ] && grep -q "承認していないアカウント 481116707014" "$T/out"'
  sed -i '/^481116707014 /d' "$S/prov"
  check "反映し直しは1アカウントずつ（ALL_PROVISIONED_ACCOUNTS を使わない）" '! grep -q "ALL_PROVISIONED_ACCOUNTS" "$ROOT/ops/sso.sh"'

  # 締め切り後の凍結（DenyAllAfterContestEnd。docs/sso-runbook.md「締め切り後の凍結」）。文の形の検査そのものは ops/test/freeze-test.sh
  reset; run prepare --yes >/dev/null
  rc=$(run prepare)
  check "凍結：prepare は止まる時刻を日本時間で出す" '[ "$rc" = 0 ] && grep -q "止まる時刻（tp-participant）: 2026-12-17T15:00:00Z（2026-12-18 00:00:00 JST）" "$T/out"'
  rc=$(run status team1)
  check "凍結：status は今入っている中身の止まる時刻を出す" '[ "$rc" = 0 ] && grep -q "今入っている中身）: 2026-12-17T15:00:00Z（2026-12-18 00:00:00 JST）" "$T/out"'
  sed -i 's/2026-12-17T15:00:00Z/2026-12-17T14:00:00Z/' "$S/inline"; rc=$(run status team1)
  check "凍結：今入っている中身の時刻が決めた値と違えば status は NG" '[ "$rc" = 1 ] && grep -q "決めた値）と違う" "$T/out"'
  : > "$S/calls"; rc=$(run prepare --yes)
  check "凍結：違う時刻の中身は prepare --yes で決めた値に書き直す" '[ "$rc" = 0 ] && grep -q "put-inline-policy" "$S/calls" && grep -q "2026-12-17T15:00:00Z" "$S/inline"'
  echo '{"Version":"2012-10-17","Statement":[]}' > "$S/inline"; rc=$(run status team1)
  check "凍結：今入っている中身に凍結の文が無ければ status は NG" '[ "$rc" = 1 ] && grep -q "凍結の文が無いか" "$T/out"'
  # 開始前の止め具（DenyAllBeforeContestStart。12/11 夜 藤原さん：12/14 09:00 JST より前は全部拒否）
  run prepare --yes >/dev/null
  rc=$(run prepare)
  check "開始前：prepare は始められる時刻を日本時間で出し、それまでは何もできない＝正常と言う" '[ "$rc" = 0 ] && grep -q "始められる時刻（tp-participant）: 2026-12-14T00:00:00Z（2026-12-14 09:00:00 JST）。それまでは参加者は入れても何もできない＝正常" "$T/out"'
  rc=$(run status team1)
  check "開始前：status は今入っている中身の始められる時刻を出す" '[ "$rc" = 0 ] && grep -q "今入っている中身）: 2026-12-14T00:00:00Z（2026-12-14 09:00:00 JST）" "$T/out"'
  rc=$(TP_SSO_NOW=2026-12-14T01:00:00Z run status team1)
  check "開始前：開始の後の status は「もう過ぎた」と出す（NG にしない）" '[ "$rc" = 0 ] && grep -q "2026-12-14 09:00:00 JST）。もう過ぎた" "$T/out"'
  rc=$(TP_SSO_NOW=2026-12-14T01:00:00Z run prepare)
  check "開始前：開始の後の prepare も止めない（締め切りの前なら書き直せる）" '[ "$rc" = 0 ] && grep -q "もう過ぎた（開始前の止め具は効いていない）" "$T/out"'
  sed -i 's/2026-12-14T00:00:00Z/2026-12-14T03:00:00Z/' "$S/inline"; rc=$(run status team1)
  check "開始前：今入っている中身の始められる時刻が決めた値と違えば status は NG" '[ "$rc" = 1 ] && grep -q "始められる時刻が 2026-12-14T00:00:00Z（決めた値）と違う" "$T/out"'
  : > "$S/calls"; rc=$(run prepare --yes)
  check "開始前：違う時刻の中身は prepare --yes で決めた値に書き直す" '[ "$rc" = 0 ] && grep -q "put-inline-policy" "$S/calls" && grep -q "2026-12-14T00:00:00Z" "$S/inline" && ! grep -q "2026-12-14T03:00:00Z" "$S/inline"'
  node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));p.Statement=p.Statement.filter((x)=>x.Sid!=="DenyAllBeforeContestStart");fs.writeFileSync(process.argv[1],JSON.stringify(p))' "$S/inline"
  rc=$(run status team1)
  check "開始前：今入っている中身に開始前の止め具が無ければ status は NG（古い中身のまま）" '[ "$rc" = 1 ] && grep -q "開始前の止め具なし" "$T/out" && grep -q "始められる時刻が 2026-12-14T00:00:00Z（決めた値）と違う" "$T/out"'
  node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));p.Statement=p.Statement.filter((x)=>x.Sid!=="DenyAllBeforeContestStart"&&!x.Sid.startsWith("DenyAllDuringNight"));fs.writeFileSync(process.argv[2],JSON.stringify(p))' "$ROOT/ops/policy/participant-permset.json" "$T/nostart.json"
  run prepare --yes >/dev/null
  node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));p.Statement=p.Statement.filter((x)=>x.Sid!=="DenyAllDuringNight3");fs.writeFileSync(process.argv[1],JSON.stringify(p))' "$S/inline"
  rc=$(run status team1)
  check "夜間：3夜すべての時刻つきの拒否が本番 status に必要" '[ "$rc" = 1 ] && grep -q "ops/contest/schedule.json と一致しない" "$T/out"'

  run prepare --yes >/dev/null; : > "$S/calls"
  rc=$(TP_SSO_NOW=2026-12-17T15:00:00Z run prepare --yes)
  check "凍結：止まる時刻を過ぎた後の prepare --yes は何も変えずに NG" '[ "$rc" = 1 ] && [ "$(writes)" = 0 ] && grep -q "もう過ぎている" "$T/out"'
  # 予行：別の許可セット・team6 だけ・本番の tp-participant の中身は変えない
  cp "$S/inline" "$T/prod-inline"; : > "$S/calls"
  rc=$(TP_FREEZE_REHEARSAL_AT=2026-12-10T05:30:00Z run prepare --yes)
  check "予行：tp-participant-rehearsal を作り、止まる時刻だけ差し替える（本番の中身は同じ）" '[ "$rc" = 0 ] && grep -q "^tp-participant-rehearsal " "$S/ps" && grep -q "2026-12-10T05:30:00Z" "$S/inline-ps-1abc" && ! grep -q "2026-12-17T15:00:00Z" "$S/inline-ps-1abc" && cmp -s "$S/inline" "$T/prod-inline" && grep -q "2026-12-10 14:30:00 JST" "$T/out"'
  check "予行：中身は、最終締め切りを差し替え、開始前・夜間の拒否を外した形" '[ "$(sed "s/2026-12-10T05:30:00Z/X/" "$S/inline-ps-1abc" | tr -d " \r\n\t")" = "$(cd "$ROOT" && node ops/lib/freeze.cjs render "$T/nostart.json" | sed "s/2026-12-17T15:00:00Z/X/" | tr -d " \r\n\t")" ]'
  check "予行：開始前の止め具を外す（予行が 12/14 まで全部拒否にならない）と出す" '! grep -q DenyAllBeforeContestStart "$S/inline-ps-1abc" && grep -q "始められる時刻（tp-participant-rehearsal）: 開始前の止め具なし" "$T/out"'
  check "予行：グループは作らない" '! grep -q "create-group " "$S/calls"'
  : > "$S/calls"; rc=$(TP_FREEZE_REHEARSAL_AT=2026-12-10T05:30:00Z run assign team1 --yes)
  check "予行：team6 のほかは AWS を呼ぶ前に止める" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  run members tp-team6 jiro.c --yes >/dev/null
  rc=$(TP_FREEZE_REHEARSAL_AT=2026-12-10T05:30:00Z run assign --yes)
  check "予行：assign の既定は team6 で、予行の許可セットで割り当てる" '[ "$rc" = 0 ] && grep -qx "666666666666 g-tp-team6" "$S/assign" && grep -q -- "--permission-set-arn arn:aws:sso:::permissionSet/ssoins-0123456789abcdef/ps-1abc" "$S/calls"'
  rc=$(TP_FREEZE_REHEARSAL_AT=2026-12-10T05:30:00Z run status)
  check "予行：status は team6 だけ・予行の時刻を出す（開始前の止め具なしで OK）" '[ "$rc" = 0 ] && grep -q "2026-12-10T05:30:00Z" "$T/out" && ! grep -qE "^team1 " "$T/out" && grep -q "今入っている中身）: 開始前の止め具なし" "$T/out"'
  : > "$S/calls"; rc=$(TP_FREEZE_REHEARSAL_AT=2026-12-09T23:00:00Z run prepare --yes)
  check "予行：過ぎた時刻は AWS を呼ぶ前に止める" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  rc=$(TP_FREEZE_REHEARSAL_AT=2026-12-17T15:00:00Z run prepare --yes)
  check "予行：24時間より先は止める（本番の時刻と取り違えない）" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  rc=$(TP_FREEZE_REHEARSAL_AT=2026-12-10T5:30:00Z run prepare --yes)
  check "予行：時刻の形が違えば止める" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  rc=$(TP_FREEZE_REHEARSAL_AT=2026-12-10T05:30:00Z run unassign --yes)
  check "予行：unassign の既定は team6（予行の割り当てを外す）" '[ "$rc" = 0 ] && ! grep -q "^666666666666 " "$S/assign"'

  check "鍵の形（AKIA…）を出さず、渡さない" '! grep -qE "AKIA[0-9A-Z]{16}" "$S/calls" "$T/out"'
  check "IAM ユーザー・鍵を作る呼び出しが無い" '! grep -qE "^iam " "$S/calls" && ! grep -qE "aws iam|create-access-key|create-user" "$ROOT/ops/sso.sh"'
  rc=$(run nope)
  check "知らないコマンドは使い方を出す" '[ "$rc" = 2 ] && grep -q "使い方" "$T/out"'

  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
