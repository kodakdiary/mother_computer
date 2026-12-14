#!/usr/bin/env bash
# ops/audit-cross-access.sh の検査：偽物の AWS（CloudTrail の Event history をファイルで持つ）で確かめる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"
  # チーム別アカウント（架空の ID 111…〜666…・プロファイル tp-teamN）。運営アカウントは 481116707014（プロファイル「-」）
  single_envs "$ROOT/ops/envs.conf" | awk '/^team[1-6] / { n = substr($1, 5); printf "%-6s %s%s%s%s%s%s%s%s%s%s%s%s %s tp-%s\n", $1, n,n,n,n,n,n,n,n,n,n,n,n, $3, $1; next } { print }' > "$T/teams.conf"
  printf 'iwata  組織の管理者（検査用）\n' > "$T/exceptions.conf"
  export TP_ENVS_CONF="$T/teams.conf" TP_SSO_EXCEPTIONS="$T/exceptions.conf" TP_AUDIT_OUT_DIR="$T/audit"
  unset AWS_PROFILE
  local S=$T/s; mkdir -p "$S/ev"
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
printf '%s\n' "$*" | tr '\n' ' ' >> "$S/calls"; echo >> "$S/calls"
A=("$@")
arg() { local k=--$1 i; for ((i = 0; i < ${#A[@]}; i++)); do [ "${A[$i]}" = "$k" ] && { printf '%s' "${A[$((i+1))]}"; return; }; done; }
case "${AWS_PROFILE:-}" in tp-team[1-6]) n=${AWS_PROFILE#tp-team}; acct=$n$n$n$n$n$n$n$n$n$n$n$n; nm=mc-techcon-2026-team$n ;; "") acct=481116707014; nm=ops ;; *) exit 9 ;; esac
case "$1 $2" in
  "sts get-caller-identity") [ -f "$S/failcheck-$acct" ] && { echo "The SSO session has expired" >&2; exit 255; }; printf '%s\r\n' "$acct" ;;
  "account get-account-information") echo "$nm" ;;
  "cloudtrail lookup-events")
    [ -f "$S/fail-$acct" ] && { echo "An error occurred (AccessDeniedException) when calling the LookupEvents operation" >&2; exit 254; }
    [ "$(arg max-results)" = 50 ] && [ -n "$(arg start-time)" ] && [ -n "$(arg end-time)" ] || exit 8
    f=$S/ev/$acct-$(arg region); touch "$f"
    size=$(cat "$S/pagesize" 2>/dev/null || echo 2)
    t=$(arg next-token); p=${t#tok-}; [ -n "$t" ] || p=1
    total=$(wc -l < "$f"); s=$(( (p - 1) * size + 1 )); e=$(( p * size ))
    echo "{"; echo '    "Events": ['
    sed -n "${s},${e}p" "$f" | sed 's/^/        /' | sed '$!s/$/,/'
    if [ "$e" -lt "$total" ]; then
      echo '    ],'
      if [ -f "$S/stucktoken" ]; then echo '    "NextToken": "tok-1"'; else echo "    \"NextToken\": \"tok-$((p + 1))\""; fi
    else echo '    ]'; fi
    echo "}" ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"

  # 出来事を1行の JSON で足す： ev <アカウント> <リージョン> <ID> <時刻> <出来事の名前> <userIdentity の JSON> [requestParameters の JSON]
  ev() {
    local inner
    inner="{\"eventTime\":\"$4\",\"eventName\":\"$5\",\"recipientAccountId\":\"$1\",\"sourceIPAddress\":\"203.0.113.9\",\"userIdentity\":$6,\"requestParameters\":${7:-null}}"
    inner=${inner//\"/\\\"}
    printf '{"EventId": "%s", "EventName": "%s", "EventTime": "%s", "CloudTrailEvent": "%s"}\n' "$3" "$5" "$4" "$inner" >> "$S/ev/$1-$2"
  }
  sso() { echo "{\"type\":\"AssumedRole\",\"arn\":\"arn:aws:sts::$1:assumed-role/AWSReservedSSO_$2_0123456789abcdef/$3\",\"accountId\":\"$1\",\"sessionContext\":{\"sessionIssuer\":{\"type\":\"Role\",\"userName\":\"AWSReservedSSO_$2_0123456789abcdef\",\"accountId\":\"$1\",\"arn\":\"arn:aws:iam::$1:role/aws-reserved/sso.amazonaws.com/ap-northeast-1/AWSReservedSSO_$2_0123456789abcdef\"}}}"; }
  role() { echo "{\"type\":\"AssumedRole\",\"arn\":\"arn:aws:sts::$1:assumed-role/$2/sess-1\",\"accountId\":\"$1\",\"sessionContext\":{\"sessionIssuer\":{\"type\":\"Role\",\"userName\":\"$2\",\"accountId\":\"$1\",\"arn\":\"arn:aws:iam::$1:role/$2\"}}}"; }
  local T1=111111111111 T2=222222222222 T3=333333333333 T4=444444444444 OPS=481116707014
  clean_set() {
    rm -rf "$S"/*; mkdir -p "$S/ev"
    local i
    ev $T1 ap-northeast-1 e1 2026-12-14T01:00:00Z DescribeServices "$(sso $T1 tp-participant iwata)"
    ev $T1 ap-northeast-1 e2 2026-12-14T02:00:00Z GetMetricData "$(role $T1 tp-team1-ops-watch)"
    ev $T1 ap-northeast-1 e3 2026-12-14T02:05:00Z AssumeRole '{"type":"AWSService","invokedBy":"ecs-tasks.amazonaws.com"}'
    ev $T1 us-east-1 e4 2026-12-14T03:00:00Z ConsoleLogin "$(sso $T1 tp-participant iwata)"
    ev $T1 ap-northeast-1 e5 2026-12-14T04:00:00Z RunTask "$(role $T1 tp-team1-ops-watch-scheduler)"
    for i in 1 2 3 4 5; do ev $T2 ap-northeast-1 e2$i 2026-12-15T0$i:00:00Z DescribeTasks "$(sso $T2 tp-participant bob)"; done
    ev $T2 ap-northeast-1 e26 2026-12-15T06:00:00Z UpdateService "$(sso $T2 AdministratorAccess fujiwara)"
    ev $OPS ap-northeast-1 e30 2026-12-15T06:00:00Z PutImage "$(role $OPS github-terraform-apply)"
    ev $OPS ap-northeast-1 e31 2026-12-15T06:10:00Z ListBuckets "$(sso $OPS AdministratorAccess fujiwara)"
    ev $OPS ap-northeast-1 e32 2026-12-15T06:20:00Z CreateLogStream "$(role $OPS AWSServiceRoleForECS | sed 's#:role/AWSServiceRoleForECS#:role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS#')"
  }
  run() { AWS_CLI="$T/aws" bash "$ROOT/ops/audit-cross-access.sh" "$@" > "$T/out" 2>&1; echo $?; }
  lastjson() { ls -t "$T/audit"/*.json 2>/dev/null | head -1; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -25; ng=$((ng+1)); fi; }
  local rc

  clean_set; rc=$(run)
  check "問題なし：参加者は自分のチーム・見張り・運営・CI・サービスだけ → 0" '[ "$rc" = 0 ] && grep -q "結果: 見つからなかった" "$T/out"'
  check "問題なし：JSON に clean・全アカウント（運営＋team1〜6＝7）を読んだ" 'j=$(lastjson); [ -n "$j" ] && grep -q "\"result\": \"clean\"" "$j" && [ "$(grep -c "\"readOk\": true" "$j")" = 7 ]'
  check "ページを最後までたどる（team2 の6件を2件ずつ＝3ページ・全部数える）" 'grep -q "team2（$T2）: ok" "$T/out" && grep -q "出来事 6 件・ページ ap-northeast-1 3" "$T/out" && grep -q -- "--next-token tok-3" "$S/calls"'
  check "us-east-1 も読む（グローバルの出来事）" 'grep -q "region us-east-1" "$S/calls" && grep -q "ConsoleLogin" "$(lastjson)"'
  check "既定の期間を UTC で渡す（12/13 18:00 JST＝紐づけの前〜12/18 18:00 JST＝採点の確定の後）" 'grep -q -- "--start-time 2026-12-13T09:00:00Z --end-time 2026-12-18T09:00:00Z" "$S/calls"'
  check "読む呼び出しのほかは呼ばない（柵）" '! grep -vE "^(sts get-caller-identity|account get-account-information|cloudtrail lookup-events) " "$S/calls" | grep -q .'
  check "aws は柵（ro_aws）の中からだけ呼ぶ" '[ "$(grep -c "\"\$AWS_REAL\"" "$ROOT/ops/audit-cross-access.sh")" = 1 ] && ! grep -qE "(^|[^_])aws (iam|s3|ec2|ecs|sso-admin|organizations) " "$ROOT/ops/audit-cross-access.sh"'

  # ここから下は、手元の Windows では1回の実行が重い（12/11 実測で1回 約15分）ので、見つかるものを1回にまとめ、リージョンは東京だけで流す（us-east-1 を読むことは上で確かめた）
  local R1=(--region ap-northeast-1)
  clean_set
  ev $T3 ap-northeast-1 e40 2026-12-16T12:00:00Z AssumeRole '{"type":"AWSAccount","principalId":"AROAEXAMPLE:someone@example.com","accountId":"541867563184"}' "{\"roleArn\":\"arn:aws:iam::$T3:role/OrganizationAccountAccessRole\",\"roleSessionName\":\"someone\"}"
  ev $T3 ap-northeast-1 e41 2026-12-16T12:01:00Z DescribeDBInstances "$(role $T3 OrganizationAccountAccessRole)"
  ev $T4 ap-northeast-1 e50 2026-12-16T01:00:00Z GetLogEvents "$(sso $T4 tp-participant bob)"
  ev $T3 ap-northeast-1 e52 2026-12-16T01:00:00Z DescribeTasks "$(sso $T3 AdministratorAccess iwata)"
  ev $OPS ap-northeast-1 e53 2026-12-16T01:00:00Z DescribeRepositories "$(sso $OPS tp-participant carol)"
  ev $T1 ap-northeast-1 e54 2026-12-16T01:00:00Z ListUsers '{"type":"IAMUser","arn":"arn:aws:iam::111111111111:user/backdoor","accountId":"111111111111"}'
  rc=$(run "${R1[@]}")
  check "OrganizationAccountAccessRole への引き受け（管理アカウントから）→ 1" '[ "$rc" = 1 ] && grep -q "会社の管理アカウント" "$T/out" && grep -q "① OrganizationAccountAccessRole への引き受け: 1 件" "$T/out"'
  check "その役割での操作も NG・時刻は日本時間・IP を出す" 'grep -qE "NG \| AssumedRole $T3/OrganizationAccountAccessRole" "$T/out" && grep -q "2026-12-16 21:01:00 JST" "$T/out" && grep -q "203.0.113.9" "$T/out" && grep -q "\"result\": \"findings\"" "$(lastjson)"'
  check "同じ参加者がほかのチームのアカウントに（名簿なし）→ NG" 'grep -q "複数のチームのアカウントに入った" "$T/out"'
  check "外せない人（iwata）が運営の入り口（AdministratorAccess）を使えば NG" 'grep -q "外せない人（ops/sso-exceptions.conf）が運営の入り口" "$T/out"'
  check "運営アカウントに参加者の役割 → NG" 'grep -q "運営アカウントに参加者の役割" "$T/out"'
  check "IAM ユーザー → NG" 'grep -q "NG | IAMUser arn:aws:iam::111111111111:user/backdoor" "$T/out"'
  check "自分のチームでの iwata（参加者の許可セット）は NG にしない" 'grep -q "OK | AssumedRole $T1/AWSReservedSSO_tp-participant_0123456789abcdef #iwata" "$T/out"'

  # 次の2回は記録の名前の時刻を同じ秒に固定する（CI では実際に同じ秒に流れ、前の回のページが混ざって数が増えていた。12/11）
  mkdir -p "$T/bin"; printf '#!/usr/bin/env bash\n[ "$*" = "+%%Y%%m%%d-%%H%%M%%S" ] && { echo 20261218-030000; exit 0; }\nexec %s "$@"\n' "$(command -v date)" > "$T/bin/date"; chmod +x "$T/bin/date"
  printf 'iwata team1\nbob team2\nalice team1\n' > "$T/members"
  clean_set; ev $T2 ap-northeast-1 e51 2026-12-16T01:00:00Z ListTables "$(sso $T2 tp-participant alice)"
  ev $T1 ap-northeast-1 e55 2026-12-16T01:00:00Z ListUsers "$(role $T1 SomeOtherRole)"
  rc=$(PATH="$T/bin:$PATH" run "${R1[@]}" --members "$T/members" --allow-role 'Some*Role')
  check "名簿あり：team1 の人が team2 のアカウントに参加者の役割で → 1（名簿どおりの bob は OK）" '[ "$rc" = 1 ] && grep -q "ほかのチーム（team1）の参加者" "$T/out" && grep -q "OK | AssumedRole $T2/AWSReservedSSO_tp-participant_0123456789abcdef #bob" "$T/out"'
  check "--allow-role で足した役割は許す" 'grep -q "OK | AssumedRole $T1/SomeOtherRole" "$T/out"'

  clean_set; touch "$S/fail-555555555555" "$S/failcheck-666666666666"
  ev $T3 ap-northeast-1 e60 2026-12-16T12:00:00Z ListRoles "$(role $T3 OrganizationAccountAccessRole)"
  rc=$(PATH="$T/bin:$PATH" run "${R1[@]}")
  check "読めないアカウントがある → 3（0 にしない）" '[ "$rc" = 3 ] && grep -q "読めないアカウントがある" "$T/out" && grep -q "AccessDeniedException" "$T/out" && grep -q "\"result\": \"incomplete\"" "$(lastjson)"'
  check "ログイン切れも読めない扱い・見つかったものも出す（3 を優先）" 'grep -q "AWS にログインしていない" "$T/out" && grep -q "見つかったもの 1 件" "$T/out" && grep -q "確かめられていない" "$T/out"'
  check "同じ秒にもう一度流しても前の回のページを混ぜない（記録は別の名前）" '[ -d "$T/audit/20261218-030000-raw" ] && [ -d "$T/audit/20261218-030000-2-raw" ] && grep -q "20261218-030000-2.json" "$T/out" && ! grep -q "SomeOtherRole" "$T/out"'
  clean_set; touch "$S/stucktoken"
  rc=$(run "${R1[@]}")
  check "続きの印が進まない → 3（無限に読まない）" '[ "$rc" = 3 ] && grep -q "続きの印が前と同じ" "$T/out"'
  clean_set; echo 1 > "$S/pagesize"; ev $T2 ap-northeast-1 e70 2026-12-17T10:00:00Z GetSecretValue "$(role $T2 OrganizationAccountAccessRole)"
  rc=$(run "${R1[@]}")
  check "1件ずつのページでも最後のページの NG を見つける" '[ "$rc" = 1 ] && grep -q "ページ ap-northeast-1 7" "$T/out" && grep -qE "NG \| AssumedRole $T2/OrganizationAccountAccessRole" "$T/out"'
  clean_set; echo 1 > "$S/pagesize"
  rc=$(TP_AUDIT_MAX_PAGES=3 run "${R1[@]}")
  check "ページの上限を超えたら読めない扱い → 3" '[ "$rc" = 3 ] && grep -q "ページが 3 を超えた" "$T/out"'

  clean_set; : > "$S/calls"
  rc=$(run --from 2026-12-14 ); check "時刻の形が違う → 2（AWS を呼ばない）" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  rc=$(run --from 2026-12-18T03:00+09:00 --to 2026-12-14T09:00+09:00); check "--from が --to より後 → 2" '[ "$rc" = 2 ] && [ ! -s "$S/calls" ]'
  rc=$(run --nope); check "知らない引数 → 2" '[ "$rc" = 2 ] && grep -q "使い方" "$T/out"'
  rc=$(run --members "$T/none"); check "名簿が無い → 2" '[ "$rc" = 2 ]'
  rc=$(run --from 2026-12-15T00:00Z --to 2026-12-15T12:00+09:00 --region ap-northeast-1)
  check "--from/--to/--region を渡す" '[ "$rc" = 0 ] && grep -q -- "--start-time 2026-12-15T00:00:00Z --end-time 2026-12-15T03:00:00Z" "$S/calls" && ! grep -q "region us-east-1" "$S/calls"'

  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
