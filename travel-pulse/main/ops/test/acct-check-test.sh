#!/usr/bin/env bash
# ops/acct-check.sh の検査：偽物の aws で、新しいアカウントの点検が「合格」と「止まるべきところ」を言い分けるかを確かめる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"   # 確認済みの一覧（検査用。12/7）
  # 偽物の aws。プロファイルごとにアカウントを返す（tp-team2＝333333333333、ほか＝481116707014）。行末に \r（Windows の aws と同じ）
  cat > "$T/aws" <<'FAKE'
#!/usr/bin/env bash
T=__T__
echo "[${AWS_PROFILE:--}] $*" >> "$T/calls"
has() { [ -f "$T/flag-$1" ]; }
case "$1 $2" in
  "sts get-caller-identity") if [ "${AWS_PROFILE:-}" = tp-team2 ]; then a=$(cat "$T/acct-team2" 2>/dev/null || echo 333333333333); else a=481116707014; fi; printf '%s\r\n' "$a" ;;
  "account get-account-information") has noname && exit 254; if [ "${AWS_PROFILE:-}" = tp-team2 ]; then n=$(cat "$T/name-team2" 2>/dev/null || echo mc-techcon-2026-team2); else n=mc-techcon-2026; fi; printf '%s\r\n' "$n" ;;
  "service-quotas get-service-quota") has noquota && exit 254; case "$*" in *L-3032A538*) printf '%s\r\n' "$(cat "$T/fargate" 2>/dev/null || echo 6.0)" ;; *) printf '5.0\r\n' ;; esac ;;
  # 既定の上限は読める（今の上限は読めないのに、既定値に切り替えて合格させないかを見る）
  "service-quotas get-aws-default-service-quota") printf '6.0\r\n' ;;
  # 使っている vCPU（無い＝None：新しいアカウント）。flag-nometric＝読めない
  "cloudwatch get-metric-statistics") has nometric && exit 254; printf '%s\r\n' "$(cat "$T/usage" 2>/dev/null || echo None)" ;;
  "ec2 describe-vpcs") printf '%s\r\n' "$(cat "$T/vpcs" 2>/dev/null || echo 1)" ;;
  "ecr describe-images") has notag && { echo "An error occurred (ImageNotFoundException) when calling the DescribeImages operation" >&2; exit 254; }; printf '1\r\n' ;;
  # 取り出しの許可（既定は infra/shared が作る形。$T/policy で差し替え）。flag-nopolicy＝まだ反映していない
  "ecr get-repository-policy")
    has nopolicy && { echo "An error occurred (RepositoryPolicyNotFoundException) when calling the GetRepositoryPolicy operation" >&2; exit 254; }
    printf '%s\r\n' "$(cat "$T/policy")" ;;
  "resourcegroupstaggingapi get-resources") printf '%s\r\n' "$(cat "$T/tagged" 2>/dev/null || echo 0)" ;;
  *) echo "偽物の aws が知らない: $*" >&2; exit 99 ;;
esac
FAKE
  sed -i "s#__T__#$T#" "$T/aws"; chmod +x "$T/aws"
  . "$ROOT/ops/test/single-envs.sh"; single_envs "$ROOT/ops/envs.conf" > "$T/single.conf"   # 土台は単一アカウント案（本物の表の今の中身に頼らない）
  sed 's/^team2 .*/team2 333333333333 ap-northeast-1 tp-team2/' "$T/single.conf" > "$T/remote.conf"
  run() { local c=$1; shift; rm -f "$T/calls"; TP_ENVS_CONF=$c AWS_CLI="$T/aws" bash "$ROOT/ops/acct-check.sh" "$@" > "$T/out" 2>&1; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -6; ng=$((ng+1)); fi; }
  GOOD='{"Version":"2012-10-17","Statement":[{"Sid":"TeamExecutionRolesPullOnly","Effect":"Allow","Principal":{"AWS":"arn:aws:iam::333333333333:root"},"Action":["ecr:BatchGetImage","ecr:GetDownloadUrlForLayer","ecr:BatchCheckLayerAvailability"],"Condition":{"ArnEquals":{"aws:PrincipalArn":"arn:aws:iam::333333333333:role/tp-team2-ecs-execution"}}}]}'
  fresh() { rm -f "$T"/flag-* "$T/fargate" "$T/vpcs" "$T/tagged" "$T/acct-team2" "$T/usage" "$T/name-team2"; printf '%s' "$GOOD" > "$T/policy"; }

  fresh; rc=$(run "$T/remote.conf" team2)
  check "そろっていれば合格（0）" '[ "$rc" = 0 ] && grep -q "点検に合格" "$T/out" && ! grep -q "^NG" "$T/out"'
  check "置き場の版と取り出しの許可は運営アカウントで見る（運営の役割で取り出しを試さない＝許可は実行ロールだけなので断られるのが正しい）" 'grep -q "^\[-\] ecr describe-images --repository-name travel-pulse/api --image-ids imageTag=ff61131" "$T/calls" && grep -q "^\[-\] ecr get-repository-policy --repository-name travel-pulse/web" "$T/calls" && ! grep -q "batch-get-image" "$T/calls"'
  check "資源のタグは消えた後に残らない種類だけで探す" 'grep -q "resource-type-filters ec2:vpc rds:db elasticache:replicationgroup elasticloadbalancing:loadbalancer" "$T/calls"'
  check "上限・資源は新しいアカウントで見る（運営アカウントで見ない）" '! grep -q "^\[-\] service-quotas" "$T/calls" && ! grep -q "^\[-\] ec2" "$T/calls" && ! grep -q "^\[-\] resourcegroupstaggingapi" "$T/calls"'
  fresh; rc=$(run "$T/single.conf" team2)
  check "対応表がまだ運営アカウントなら、AWS を呼ばずに止まる" '[ "$rc" = 1 ] && grep -q "まだ運営アカウント" "$T/out" && [ ! -f "$T/calls" ]'
  fresh; echo 999999999999 > "$T/acct-team2"; rc=$(run "$T/remote.conf" team2)
  check "そのプロファイルで別のアカウントに入っていれば、上限も置き場も見ずに止まる" '[ "$rc" = 1 ] && grep -q "アカウントが違う" "$T/out" && ! grep -qE "service-quotas|ecr " "$T/calls"'
  fresh; echo mc-techcon-2026-team3 > "$T/name-team2"; rc=$(run "$T/remote.conf" team2)
  check "ID とプロファイルが組で合っていても、アカウント名が違えば上限も置き場も見ずに止まる（別のチームの ID を書いた）" '[ "$rc" = 1 ] && grep -q "アカウント名が mc-techcon-2026-team2 ではない（mc-techcon-2026-team3）" "$T/out" && ! grep -qE "service-quotas|ecr " "$T/calls"'
  fresh; touch "$T/flag-noname"; rc=$(run "$T/remote.conf" team2)
  check "アカウント名を読めなければ NG（読めない＝合格にしない）" '[ "$rc" = 1 ] && grep -q "ではない（読めない）" "$T/out"'
  fresh; rc=$(run "$T/remote.conf" team2)
  check "アカウント名は新しいアカウントのプロファイルで読む" 'grep -q "^\[tp-team2\] account get-account-information" "$T/calls" && grep -q "OK  アカウント名が mc-techcon-2026-team2" "$T/out"'
  fresh; echo 1.0 > "$T/fargate"; rc=$(run "$T/remote.conf" team2)
  check "Fargate の上限が足りなければ NG" '[ "$rc" = 1 ] && grep -q "NG  Fargate の空きが 1 vCPU" "$T/out"'
  fresh; touch "$T/flag-noquota"; rc=$(run "$T/remote.conf" team2)
  check "上限を読めなければ NG（読めない＝合格にしない・既定値に切り替えない）" '! grep -q get-aws-default-service-quota "$T/calls" && [ "$rc" = 1 ] && grep -q "Fargate の上限・使用量を確かめられない（上限 読めない" "$T/out"'
  fresh; echo 5 > "$T/vpcs"; rc=$(run "$T/remote.conf" team2)
  check "VPC が上限なら NG" '[ "$rc" = 1 ] && grep -q "VPC が上限" "$T/out"'
  fresh; touch "$T/flag-notag"; rc=$(run "$T/remote.conf" team2)
  check "置き場にその版が無ければ NG" '[ "$rc" = 1 ] && grep -q "NG  置き場に travel-pulse/api:ff61131 が無い" "$T/out"'
  fresh; touch "$T/flag-nopolicy"; rc=$(run "$T/remote.conf" team2)
  check "取り出しの許可がまだ無ければ NG（infra/shared を反映していない）" '[ "$rc" = 1 ] && grep -q "NG  置き場 travel-pulse/api の取り出しの許可が想定と違う" "$T/out" && grep -q "RepositoryPolicyNotFoundException" "$T/out"'
  fresh; printf '%s' "${GOOD/,\"Condition\":\{\"ArnEquals\":\{\"aws:PrincipalArn\":\"arn:aws:iam::333333333333:role\/tp-team2-ecs-execution\"\}\}/}" > "$T/policy"; rc=$(run "$T/remote.conf" team2)
  check "許可がアカウント全体（役割で絞っていない）なら NG（参加者も取り出せてしまう）" '[ "$rc" = 1 ] && grep -q "実行ロールで絞る条件" "$T/out"'
  fresh; printf '%s' "${GOOD%]\}}"',{"Effect":"Allow","Principal":{"AWS":"arn:aws:iam::777777777777:root"},"Action":"ecr:BatchGetImage"}]}' > "$T/policy"; rc=$(run "$T/remote.conf" team2)
  check "正しい文に加えて、条件なしの広い文が混ざっていれば NG（文字列が含まれるだけで合格にしない）" '[ "$rc" = 1 ] && grep -q "文2" "$T/out" && grep -q "実行ロールで絞る条件" "$T/out"'
  fresh; printf '%s' "${GOOD/ecr:BatchGetImage/ecr:*}" > "$T/policy"; rc=$(run "$T/remote.conf" team2)
  check "取り出し以外の操作（ecr:*）を許していれば NG" '[ "$rc" = 1 ] && grep -q "取り出し以外の操作" "$T/out"'
  fresh; printf 'not json' > "$T/policy"; rc=$(run "$T/remote.conf" team2)
  check "許可が JSON として読めなければ NG" '[ "$rc" = 1 ] && grep -q "JSON として読めない" "$T/out"'
  fresh; echo 4 > "$T/usage"; rc=$(run "$T/remote.conf" team2)
  check "上限 6・使用中 4 で空きが 2 なら合格（ちょうど足りる）" '[ "$rc" = 0 ] && grep -q "Fargate の空き 2 vCPU" "$T/out"'
  fresh; echo 4.5 > "$T/usage"; rc=$(run "$T/remote.conf" team2)
  check "使用中を引くと空きが 2 vCPU 未満なら NG（上限だけで合格にしない）" '[ "$rc" = 1 ] && grep -q "NG  Fargate の空きが" "$T/out"'
  # 1時間前を作れない date（BSD 等）：幅0の期間で問い合わせて「データ無し＝0」で合格させない
  mkdir -p "$T/bsd"; printf '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = -d ] && exit 1; done\nexec "%s" "$@"\n' "$(command -v date)" > "$T/bsd/date"; chmod +x "$T/bsd/date"
  fresh; rc=$(PATH="$T/bsd:$PATH" run "$T/remote.conf" team2)
  check "1時間前の時刻を作れなければ NG（使用量 0 とみなさない）" '[ "$rc" = 1 ] && grep -q "時刻を作れない" "$T/out"'
  fresh; touch "$T/flag-nometric"; rc=$(run "$T/remote.conf" team2)
  check "使用量を読めなければ NG（0 とみなさない）" '[ "$rc" = 1 ] && grep -q "確かめられない" "$T/out"'
  check "既定の上限には切り替えない（今の上限だけを見る）" '! grep -q "get-aws-default-service-quota" "$T/calls"'
  fresh; rc=$(run "$T/remote.conf" team2)
  check "使用量は vCPU の指標（Resource=vCPU・Class=Standard/OnDemand）で見る（タスク数の指標ではない）" 'grep -q "Name=Resource,Value=vCPU Name=Class,Value=Standard/OnDemand" "$T/calls"'
  fresh; echo 3 > "$T/tagged"; rc=$(run "$T/remote.conf" team2)
  check "同じ環境のタグの資源が既にあれば NG" '[ "$rc" = 1 ] && grep -q "資源が 3 個ある" "$T/out"'
  fresh; sed 's/^team2 .*/team2 333333333333 ap-northeast-1 -/' "$T/single.conf" > "$T/dash.conf"; rc=$(run "$T/dash.conf" team2)
  check "新しいアカウントの行のプロファイルが「-」なら、AWS を呼ばずに止まる" '[ "$rc" = 1 ] && grep -q "プロファイルを書く" "$T/out" && [ ! -f "$T/calls" ]'
  # 確認済みの ID の一覧（ops/acct-confirmed.conf）との突き合わせ（12/7 GPT の再レビュー：名前は変えられるので ID でも確かめる）。対応表を読む部品で止まるので、全部の道具に効く
  printf 'team2 444444444444\n' > "$T/only444.conf"
  fresh; rc=$(TP_ACCT_CONFIRMED="$T/only444.conf" run "$T/remote.conf" team2)
  check "対応表の ID が確認済みの一覧に無ければ、AWS を呼ばずに止まる" '[ "$rc" = 2 ] && grep -q "確認済みの一覧" "$T/out" && [ ! -f "$T/calls" ]'
  fresh; rc=$(TP_ACCT_CONFIRMED="$T/nothing.conf" run "$T/remote.conf" team2)
  check "確認済みの一覧が無ければ止まる（無い＝合格にしない）" '[ "$rc" = 2 ] && grep -q "一覧が無い" "$T/out" && [ ! -f "$T/calls" ]'
  sed 's/^team2 .*/team2 591542268389 ap-northeast-1 tp-team2/' "$T/single.conf" > "$T/real2.conf"
  fresh; echo 591542268389 > "$T/acct-team2"; GOOD2=${GOOD//333333333333/591542268389}; printf '%s' "$GOOD2" > "$T/policy"
  rm -f "$T/calls"; rc=$( (unset TP_ACCT_CONFIRMED; TP_ENVS_CONF="$T/real2.conf" AWS_CLI="$T/aws" bash "$ROOT/ops/acct-check.sh" team2 > "$T/out" 2>&1; echo $?) )
  check "本物の確認済みの一覧（ops/acct-confirmed.conf）にある team2 の ID なら読み込める" '[ "$rc" = 0 ] && ! grep -q "確認済みの一覧" "$T/out"'
  printf '%s' "$GOOD" > "$T/policy"
  fresh; rc=$(run "$T/remote.conf" master)
  check "チーム環境以外は止まる" '[ "$rc" = 2 ]'
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
