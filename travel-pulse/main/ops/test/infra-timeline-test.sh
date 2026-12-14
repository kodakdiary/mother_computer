#!/usr/bin/env bash
# ops/infra-timeline.sh の検査：偽物の AWS（CloudTrail の Event history と Config の記録をファイルで持つ）で確かめる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); [ -n "${TL_KEEP:-}" ] || trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"
  single_envs "$ROOT/ops/envs.conf" | awk '/^team[1-6] / { n = substr($1, 5); printf "%-6s %s%s%s%s%s%s%s%s%s%s%s%s %s tp-%s\n", $1, n,n,n,n,n,n,n,n,n,n,n,n, $3, $1; next } { print }' > "$T/teams.conf"
  export TP_ENVS_CONF="$T/teams.conf" TP_TIMELINE_OUT_DIR="$T/out"
  unset AWS_PROFILE
  local S=$T/s; mkdir -p "$S/ev" "$S/cfg"
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
S=__S__
printf '%s\n' "$*" | tr '\n' ' ' >> "$S/calls"; echo >> "$S/calls"
A=("$@")
arg() { local k=--$1 i; for ((i = 0; i < ${#A[@]}; i++)); do [ "${A[$i]}" = "$k" ] && { printf '%s' "${A[$((i+1))]}"; return; }; done; }
case "${AWS_PROFILE:-}" in tp-team[1-6]) n=${AWS_PROFILE#tp-team}; acct=$n$n$n$n$n$n$n$n$n$n$n$n; nm=mc-techcon-2026-team$n ;; *) exit 9 ;; esac
case "$1 $2" in
  "sts get-caller-identity") [ -f "$S/expired" ] && { echo "The SSO session has expired" >&2; exit 255; }; printf '%s\r\n' "$acct" ;;
  "account get-account-information") echo "$nm" ;;
  "cloudtrail lookup-events")
    [ -f "$S/failct" ] && { echo "An error occurred (ThrottlingException)" >&2; exit 254; }
    [ "$(arg lookup-attributes)" = "AttributeKey=ReadOnly,AttributeValue=false" ] || exit 8
    f=$S/ev/$acct-$(arg region); touch "$f"
    t=$(arg next-token); p=${t#tok-}; [ -n "$t" ] || p=1
    total=$(wc -l < "$f"); s=$(( (p - 1) * 2 + 1 )); e=$(( p * 2 ))
    echo "{"; echo '    "Events": ['
    sed -n "${s},${e}p" "$f" | sed '$!s/$/,/'
    if [ "$e" -lt "$total" ]; then echo '    ],'; echo "    \"NextToken\": \"tok-$((p + 1))\""; else echo '    ]'; fi
    echo "}" ;;
  "configservice list-discovered-resources")
    key=$(arg resource-ids); [ -n "$key" ] || key=$(arg resource-name)
    if [ -f "$S/cfg/$(arg resource-type)__${key//\//_}" ]; then cat "$S/cfg/$(arg resource-type)__${key//\//_}"; else echo None; fi ;;
  "configservice get-resource-config-history")
    cat "$S/cfg/hist-$(arg resource-id)" ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__S__#$S#" "$T/aws"; chmod +x "$T/aws"
  # 偽物の gh：run 555 だけ読める（ほかは失敗）
  cat > "$T/gh" <<FAKE
#!/usr/bin/env bash
echo "\$*" >> "$S/gh-calls"
[ "\$1 \$2" = "api repos/mother-computer/techcon-2026-MothCom-Travel-team06/actions/runs/555" ] || exit 1
printf 'https://github.com/mother-computer/techcon-2026-MothCom-Travel-team06/actions/runs/555\tabcdef0123456789\tpush\tsuccess\tcarol\n'
FAKE
  chmod +x "$T/gh"

  # ev <アカウント> <リージョン> <ID> <時刻> <サービス> <操作> <userIdentity> <資源の種類> <資源の名前> [errorCode]
  ev() {
    local inner res=""
    inner="{\"eventTime\":\"$4\",\"eventSource\":\"$5.amazonaws.com\",\"eventName\":\"$6\",\"awsRegion\":\"$2\",\"sourceIPAddress\":\"203.0.113.9\",\"userIdentity\":$7${10:+,\"errorCode\":\"${10}\"}}"
    inner=${inner//\"/\\\"}
    [ -n "$8" ] && res="\"Resources\": [{\"ResourceType\": \"$8\", \"ResourceName\": \"$9\"}], "
    printf '{"EventId": "%s", "EventName": "%s", "EventTime": "%s", %s"CloudTrailEvent": "%s"}\n' "$3" "$6" "$4" "$res" "$inner" >> "$S/ev/$1-$2"
  }
  sso() { echo "{\"type\":\"AssumedRole\",\"arn\":\"arn:aws:sts::$1:assumed-role/AWSReservedSSO_$2_0123456789abcdef/$3\",\"sessionContext\":{\"sessionIssuer\":{\"type\":\"Role\",\"userName\":\"AWSReservedSSO_$2_0123456789abcdef\"}}}"; }
  role() { echo "{\"type\":\"AssumedRole\",\"arn\":\"arn:aws:sts::$1:assumed-role/$2/sess-1\",\"sessionContext\":{\"sessionIssuer\":{\"type\":\"Role\",\"userName\":\"$2\"}}}"; }
  # Config の記録：ci <ID> <時刻> <状態> <configuration の JSON（文字列）> [タグの JSON]
  ci() { printf '{"configurationItemCaptureTime": "%s", "configurationItemStatus": "%s", "configurationStateId": "%s", "awsRegion": "ap-northeast-1", "configuration": %s, "tags": %s}' "$2" "$3" "$2" "$4" "${5:-{\}}"; }
  local A6=666666666666
  setup() {
    rm -rf "$S"; mkdir -p "$S/ev" "$S/cfg"
    ev $A6 ap-northeast-1 e1 2026-12-14T01:00:00Z sqs TagQueue "$(sso $A6 tp-participant alice)" AWS::SQS::Queue "https://sqs.ap-northeast-1.amazonaws.com/$A6/tp-team6-events"
    ev $A6 ap-northeast-1 e2 2026-12-14T01:05:00Z ecs RunTask "$(role $A6 tp-team6-ops-watch-scheduler)" "" ""
    ev $A6 ap-northeast-1 e3 2026-12-14T02:00:00Z cloudwatch PutMetricAlarm "$(sso $A6 AdministratorAccess fujihara)" "" ""
    ev $A6 ap-northeast-1 e4 2026-12-14T03:00:00Z ecs UpdateService "$(role $A6 participant-team6-deploy | sed 's#/sess-1#/actions-555-1#')" "" ""
    ev $A6 ap-northeast-1 e5 2026-12-14T04:00:00Z ec2 RunInstances "$(sso $A6 tp-participant bob)" "" "" AccessDenied
    ev $A6 us-east-1 e6 2026-12-14T05:00:00Z iam CreateRole "$(sso $A6 AdministratorAccess iwata)" "" ""
    ev $A6 ap-northeast-1 e7 2026-12-14T06:00:00Z ec2 CreateTags '{"type":"AssumedRole","arn":"arn:aws:sts::666666666666:assumed-role/OrganizationAccountAccessRole/x"}' "" ""
    ev $A6 ap-northeast-1 e8 2026-12-14T07:00:00Z logs CreateLogStream '{"type":"AWSService","invokedBy":"ecs-tasks.amazonaws.com"}' "" ""
    printf 'qid-1\n' > "$S/cfg/AWS::SQS::Queue__tp-team6-events"
    { echo '{"configurationItems": ['
      ci qid-1 2026-12-12T11:00:00Z ResourceDiscovered '"{\"QueueName\":\"tp-team6-events\"}"'; echo ,
      ci qid-1 2026-12-14T01:02:00Z OK '"{\"QueueName\":\"tp-team6-events\"}"' '{"probe":"1"}'; echo ,
      ci qid-1 2026-12-15T00:00:00Z OK '"{\"QueueName\":\"tp-team6-events\",\"VisibilityTimeout\":\"60\"}"' '{"probe":"1"}'
      echo ']}'; } > "$S/cfg/hist-qid-1"
  }
  run() { AWS_CLI="$T/aws" GH_CLI="$T/gh" timeout 1200 bash ${TL_X:+-x} "$ROOT/ops/infra-timeline.sh" "$@" > "$T/stdout" 2>&1; echo $?; }
  last() { ls -t "$T/out"/*."$1" 2>/dev/null | head -1; }
  local ok=0 ng=0 rc
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/stdout" | tail -20; ng=$((ng+1)); fi; }

  setup; rc=$(run team6)
  local csv md; csv=$(last csv); md=$(last md)
  check "作れた → 0・CSV と Markdown" '[ "$rc" = 0 ] && [ -s "$csv" ] && [ -s "$md" ]'
  check "既定の期間（12/14 9:00〜12/18 0:00 JST）を UTC で・書き込みだけ・両リージョン" 'grep -q -- "--start-time 2026-12-14T00:00:00Z --end-time 2026-12-17T15:00:00Z" "$S/calls" && grep -q "region us-east-1" "$S/calls" && grep -q "AttributeKey=ReadOnly,AttributeValue=false" "$S/calls"'
  check "ページを最後までたどる（東京の7件を2件ずつ＝4ページ）" 'grep -q -- "--next-token tok-4" "$S/calls" && tr -d "\r" < "$csv" | grep -q ",e7$"'
  check "列：時刻(JST)・チーム・操作した人・区分・資源・操作・変更前→後・証拠" 'head -1 "$csv" | grep -q "時刻(JST),チーム,操作した人,区分,資源,操作,変更前→後（Config）,証拠,"'
  check "参加者の SSO のユーザー名と区分・資源・操作" 'grep -q "^2026-12-14 10:00:00,team6,alice,参加者,AWS::SQS::Queue https://sqs.ap-northeast-1.amazonaws.com/666666666666/tp-team6-events,sqs:TagQueue," "$csv"'
  check "証拠に CloudTrail の ID と Config の記録" 'grep "^2026-12-14 10:00:00" "$csv" | grep -q "CloudTrail e1（ap-northeast-1）; Config 2026-12-14T01:02:00Z"'
  check "決められない変更前→後は「確認できず」（空にしない）" 'grep "PutMetricAlarm" "$csv" | grep -q ",確認できず,"'
  check "GitHub からの反映：run を読めれば URL・コミット・結果" 'grep "UpdateService" "$csv" | grep -q "participant-team6-deploy（run 555）,参加者CD," && grep "UpdateService" "$csv" | grep -q "GitHub https://github.com/mother-computer/techcon-2026-MothCom-Travel-team06/actions/runs/555 commit abcdef012345 push success by carol"'
  check "変更前→後：操作の後の Config の記録と1つ前の違い（タグ）" 'grep "^2026-12-14 10:00:00" "$csv" | grep -q "tags.probe: （なし） → 1"'
  check "結び付かない Config の記録も別の行（12/15 の VisibilityTimeout）" 'grep "Config のみ" "$csv" | grep -q "VisibilityTimeout: （なし） → 60"'
  check "期間の前の Config の記録は行にしない（12/12 の発見）" '! grep -q "ResourceDiscovered" "$csv"'
  check "運営の見張り・運営（fujihara）・AWS のサービスに運営側の印" 'grep ",tp-team6-ops-watch-scheduler,運営(見張り)," "$csv" | grep -q ",運営側," && grep ",fujihara,運営," "$csv" | grep -q ",運営側," && grep ",ecs-tasks.amazonaws.com,AWS," "$csv" | grep -q ",運営側,"'
  check "参加者の CD は参加者CD（印なし）" 'grep "参加者CD" "$csv" | grep -vq ",運営側,"'
  check "運営の名簿にない管理者・OrganizationAccountAccessRole は要確認" 'grep -q ",iwata（管理者の権限）,要確認," "$csv" && grep -q ",x（OrganizationAccountAccessRole）,要確認," "$csv"'
  check "失敗した操作は失敗と出す" 'grep "RunInstances" "$csv" | grep -q "失敗 AccessDenied"'
  check "Markdown：参加者・要確認の行は出し、運営側は数だけ" 'grep -q "| team6 | alice | 参加者 | AWS::SQS::Queue" "$md" && ! grep -q "| 運営(見張り) | tp-team6-ops-watch-scheduler | ecs:RunTask" "$md" && grep -q "| 運営(見張り) | tp-team6-ops-watch-scheduler | 1 |" "$md"'
  check "読む呼び出しのほかは呼ばない（柵）" '! grep -vE "^(sts get-caller-identity|account get-account-information|cloudtrail lookup-events|configservice list-discovered-resources|configservice get-resource-config-history) " "$S/calls" | grep -q .'
  check "node へのパスは Windows の形に直して渡す（Git Bash の MSYS_NO_PATHCONV で /c/… が C:\\c\\… になった 12/12 実機）" '[ "$(grep -c "node \"\$(np " "$ROOT/ops/infra-timeline.sh")" = 3 ] && ! grep -qE "node \"\\\$LIB\"" "$ROOT/ops/infra-timeline.sh"'
  check "aws は柵（ro_aws）の中からだけ呼ぶ" '[ "$(grep -c "\"\$AWS_REAL\"" "$ROOT/ops/infra-timeline.sh")" = 1 ]'

  setup; touch "$S/expired"; rc=$(run team6)
  check "ログイン切れ → 3（年表を作らない）" '[ "$rc" = 3 ] && grep -q "ログインしていない" "$T/stdout"'
  setup; touch "$S/failct"; rc=$(run team6)
  check "CloudTrail を読めない → 3（半端な年表を出さない）" '[ "$rc" = 3 ] && grep -q "読めない" "$T/stdout"'
  setup; rc=$(run team7)
  check "team1〜6 のほか → 2" '[ "$rc" = 2 ]'
  rc=$(run team6 2026-12-18T00:00+09:00 2026-12-14T09:00+09:00)
  check "開始が終了より後 → 2" '[ "$rc" = 2 ]'
  setup; rc=$(run team6 2026-12-14T09:00+09:00 2026-12-14T12:00+09:00 --operators "fujihara kodaka iwata")
  check "期間と --operators を渡せる（iwata を運営に）" '[ "$rc" = 0 ] && grep -q -- "--end-time 2026-12-14T03:00:00Z" "$S/calls" && grep ",iwata,運営," "$(last csv)" | grep -q ",運営側,"'

  setup; rc=$(GH_CLI="$T/nogh" AWS_CLI="$T/aws" timeout 1200 bash "$ROOT/ops/infra-timeline.sh" team6 > "$T/stdout" 2>&1; echo $?)
  check "gh が無い・run を読めない → 証拠は「確認できず」（作るのは止めない）" '[ "$rc" = 0 ] && grep "UpdateService" "$(last csv)" | grep -q "GitHub の run: 確認できず（run 555 を読めない）"'
  setup; rc=$(run team6 --no-github)
  check "--no-github なら gh を呼ばない" '[ "$rc" = 0 ] && [ ! -s "$S/gh-calls" ]'
  check "Config の記録は期間の3日前から読む（下限なしで空のページが続いた 12/12 実機）" 'grep "get-resource-config-history" "$S/calls" | grep -q -- "--earlier-time 2026-12-11T00:00:00Z"'

  echo "結果: OK $ok・NG $ng"
  [ "$ng" = 0 ]
}
main "$@"
