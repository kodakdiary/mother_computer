#!/usr/bin/env bash
# ops/participant-deploy.sh と ops/lib/check-deploy-plan.cjs の検査（AWS・Docker を使わない・0円）。
# 偽物の aws・terraform・docker・npm・curl・ops/teams.sh で、止まるべきところで止まるかを確かめる
#   bash ops/test/participant-deploy-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=${TP_OPS_SRC:-"$HERE/../participant-deploy.sh"}   # 変異の試験では壊した写しを渡す
CHK=${TP_CHK_SRC:-"$HERE/../lib/check-deploy-plan.cjs"}
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
ok=0; ng=0
pass() { echo "OK  $1"; ok=$((ok+1)); }
fail() { echo "NG  $1"; ng=$((ng+1)); }

# ---- 仮の repo（道具・対応表・チームのフォルダ）----
mkdir -p "$W/repo/ops/lib" "$W/repo/infra/teams/team6" "$W/repo/infra/teams/team3" "$W/fake/bin"
cp "$SRC" "$W/repo/ops/participant-deploy.sh"; chmod +x "$W/repo/ops/participant-deploy.sh"
cp "$HERE/../lib/envmap.sh" "$HERE/../lib/running.sh" "$W/repo/ops/lib/"
cp "$CHK" "$W/repo/ops/lib/check-deploy-plan.cjs"
. "$HERE/single-envs.sh"
# team6 はチーム別アカウント（今の本物と同じ形）。ID は検査用の架空のもの
single_envs "$HERE/../envs.conf" | sed -E 's/^team6 .*/team6  666666666666 ap-northeast-1 tp-team6/' >"$W/repo/ops/envs.conf"
test_confirmed >"$W/confirmed.conf"; export TP_ACCT_CONFIRMED="$W/confirmed.conf"
T="$W/repo/ops/participant-deploy.sh"
F="$W/fake"
OPSREG=481116707014.dkr.ecr.ap-northeast-1.amazonaws.com
export TP_OPS_OUT="$W/out" FAKE="$F" OPSREG TP_VERIFY_SLEEP=0 PATH="$F/bin:$PATH"
# この検査は Docker の代わりに --host（偽物の npm）で流すので、自己試験の明示を付ける。付けないと止まることは下で別に確かめる
export TP_ALLOW_HOST_BUILD=1

# ---- 偽物の ops/teams.sh：引数と partner_portal を記録し、計画のファイルと覚え書きを作る ----
cat >"$W/repo/ops/teams.sh" <<'EOF'
#!/usr/bin/env bash
echo "$* pp=${TF_VAR_partner_portal:-unset}" >>"$FAKE/teams.log"
e=$2; mkdir -p "$TP_OPS_OUT/$e"
[ -f "$FAKE/teams-rc" ] && { echo "| $e | NG |"; exit "$(cat "$FAKE/teams-rc")"; }
echo "plan $RANDOM$RANDOM" >"$TP_OPS_OUT/$e/plan.bin"
id=$(sha256sum "$TP_OPS_OUT/$e/plan.bin" | cut -c1-8)
printf 'mode=create\nid=%s\n' "$id" >"$TP_OPS_OUT/$e/plan.meta"
echo "| $e | 3 | 3 | 3 | 3 | 0 | 0 | 要確認 | 消す・置き換えを含む | $id |"
EOF
chmod +x "$W/repo/ops/teams.sh"

# ---- 偽物の terraform：show -json は $FAKE/plan.json ----
cat >"$F/terraform" <<'EOF'
#!/usr/bin/env bash
echo "$* [${AWS_PROFILE:--}] $(basename "$PWD")" >>"$FAKE/tf.log"
case "$1" in show) [ -f "$FAKE/plan.json" ] && cat "$FAKE/plan.json" || exit 1 ;; esac
EOF
# ---- 偽物の aws ----
cat >"$F/aws" <<'EOF'
#!/usr/bin/env bash
echo "[${AWS_PROFILE:--}] $*" >>"$FAKE/aws.log"
case "$1 $2" in
  "sts get-caller-identity")
    if [ -n "${AWS_PROFILE:-}" ] && [ -f "$FAKE/account-$AWS_PROFILE" ]; then a=$(cat "$FAKE/account-$AWS_PROFILE"); else a=481116707014; fi
    printf '%s\r\n' "$a" ;;
  "account get-account-information") printf 'mc-techcon-2026-%s\r\n' "${AWS_PROFILE#tp-}" ;;
  "ecs describe-services")
    case "$*" in
      *rolloutState*) cat "$FAKE/svc" ;;
      *) s=""; p=""; for a in "$@"; do [ "$p" = --services ] && s=$a; p=$a; done
         printf 'arn:aws:ecs:ap-northeast-1:666666666666:task-definition/tp-team6-%s:1\r\n' "$s" ;;
    esac ;;
  "ecs describe-task-definition")
    td=""; p=""; for a in "$@"; do [ "$p" = --task-definition ] && td=$a; p=$a; done
    s=${td##*tp-team6-}; s=${s%%:*}
    case "$*" in
      *PARTNER_PORTAL*) cat "$FAKE/pp" 2>/dev/null ;;
      *) cat "$FAKE/img-$s" 2>/dev/null || { r=api; [ "$s" = web ] && r=web; echo "$OPSREG/travel-pulse/$r:a9a4445"; } ;;
    esac ;;
  "ec2 describe-security-groups") echo "sg-0abc123" ;;
  "ec2 describe-security-group-rules") cat "$FAKE/rules" ;;
  "elbv2 describe-load-balancers") echo "tp-team6-1.ap-northeast-1.elb.amazonaws.com" ;;
  "ecr describe-images")
    r=""; t=""; p=""; for a in "$@"; do [ "$p" = --repository-name ] && r=${a##*/}; case "$a" in imageTag=*) t=${a#imageTag=} ;; esac; p=$a; done
    [ -f "$FAKE/ecr-$r-$t" ] && echo tag || exit 254 ;;
  "ecr get-login-password") echo "fakepw" ;;
  *) echo "" ;;
esac
EOF
cat >"$F/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $* [${AWS_PROFILE:-}]" >>"$FAKE/docker.log"
case "$1" in
  run) exit "$(cat "$FAKE/docker-rc" 2>/dev/null || echo 0)" ;;
  push) t=${2##*/travel-pulse/}; touch "$FAKE/ecr-${t%%:*}-${t#*:}" ;;
esac
EOF
# npm（--host のとき）：呼ばれた場所と、AWS の認証が見えていないかを記録
cat >"$F/bin/npm" <<'EOF'
#!/usr/bin/env bash
echo "npm $* in=$(basename "$(dirname "$PWD")")/$(basename "$PWD") profile=${AWS_PROFILE:-none} cfg=${AWS_CONFIG_FILE:-none} home=${HOME}" >>"$FAKE/npm.log"
exit "$(cat "$FAKE/npm-rc" 2>/dev/null || echo 0)"
EOF
cat >"$F/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >>"$FAKE/curl.log"
printf '%s' "$(cat "$FAKE/http" 2>/dev/null || echo 200)"
EOF
chmod +x "$F/terraform" "$F/aws" "$F/docker" "$F/bin/npm" "$F/bin/curl"
export TF="$F/terraform" AWS="$F/aws" DOCKER="$F/docker" AWS_PROFILE=techcon
echo 666666666666 >"$F/account-tp-team6"

# ---- 計画の JSON（terraform show -json の形。本物の team6 の計画〔12/8〕と同じ癖：前は AWS の既定値つき、後は設定どおり）----
cat >"$W/mk.cjs" <<'EOF'
const [kind, tag] = process.argv.slice(2);
const reg = '481116707014.dkr.ecr.ap-northeast-1.amazonaws.com';
const rc = [];
for (const s of ['api', 'web', 'worker']) {
  const repo = s === 'web' ? 'web' : 'api';
  const port = s === 'web' ? 8080 : 3000;
  const env = [{ name: 'NODE_ENV', value: 'production' }, { name: 'DB_HOST', value: 'db' }];
  const before = { name: s, image: `${reg}/travel-pulse/${repo}:a9a4445`, essential: true, environment: [...env].reverse(), mountPoints: [], volumesFrom: [], systemControls: [], ...(s !== 'worker' ? { portMappings: [{ containerPort: port, hostPort: port, protocol: 'tcp' }] } : {}) };
  const after = { name: s, image: `${reg}/travel-pulse/${repo}:${kind === 'wrongtag' ? 'deadbee' : tag}`, essential: true, environment: kind === 'envchange' && s === 'api' ? [...env, { name: 'X', value: '1' }] : env, ...(s !== 'worker' ? { portMappings: [{ containerPort: port, protocol: 'tcp' }] } : {}) };
  const tdb = { family: `tp-team6-${s}`, cpu: '256', memory: '512', ipc_mode: '', pid_mode: '', tags: {}, task_role_arn: s === 'web' ? '' : 'arn:aws:iam::666666666666:role/tp-team6-ecs-task', execution_role_arn: 'arn:aws:iam::666666666666:role/tp-team6-ecs-execution', revision: 1, arn: 'x', container_definitions: JSON.stringify([before]) };
  const tda = { ...tdb, ipc_mode: null, pid_mode: null, tags: null, task_role_arn: s === 'web' ? null : tdb.task_role_arn, container_definitions: JSON.stringify([after]) };
  if (kind === 'cpu' && s === 'api') tda.cpu = '1024';
  // 課題の仕掛けの同居コンテナ（infra/modules/app-env/faults.tf）：api・worker に proxy が同居。アプリのコンテナは先頭
  if (kind.startsWith('sidecar') && s !== 'web') {
    const px = { name: 'proxy', image: `${reg}/travel-pulse/api:a9a4445`, essential: true, cpu: 16, command: ['node', '-e', 'x'], environment: [{ name: 'PG_DELAY_MS', value: '30' }] };
    const pxa = kind === 'sidecar-img' ? { ...px, image: `${reg}/travel-pulse/api:${tag}` } : kind === 'sidecar-env' ? { ...px, environment: [{ name: 'PG_DELAY_MS', value: '0' }] } : px;
    tdb.container_definitions = JSON.stringify([{ ...before, cpu: 240 }, px]);
    tda.container_definitions = JSON.stringify(kind === 'sidecar-drop' ? [{ ...after, cpu: 240 }] : [{ ...after, cpu: 240 }, pxa]);
  }
  delete tda.revision; delete tda.arn;
  if (kind === 'svcback' || kind === 'svcback-wrong') {
    // 自動反映の版（:5）から、Terraform の版（:1・作り直さない）へ戻すだけ
    const arn = `arn:td/tp-team6-${s}:1`;
    const keep = { ...tdb, arn, container_definitions: JSON.stringify([{ ...before, image: `${reg}/travel-pulse/${repo}:${kind === 'svcback' ? tag : 'deadbee'}` }]) };
    rc.push({ address: `module.env.aws_ecs_task_definition.${s}`, change: { actions: ['no-op'], before: keep, after: keep, after_unknown: {} } });
    rc.push({ address: `module.env.aws_ecs_service.${s}`, change: { actions: ['update'], before: { name: s, desired_count: 1, task_definition: `arn:td/tp-team6-${s}:5` }, after: { name: s, desired_count: 1, task_definition: arn }, after_unknown: {} } });
  } else if (['nochange', 'nochange-wrong', 'nochange-svcstale', 'nochange-noafter', 'partialback', 'partialback-stale'].includes(kind) || (kind === 'partialrep' && s !== 'api')) {
    // もうこの版で動いている：タスク定義もサービスも no-op（本物の show -json は動かない資源も no-op で並べる）
    // partialback：途中で止まって api だけ別の版を向いている → api だけ Terraform の版へ向け直す（GPT の再レビュー⑩の再現③）
    // partialrep：api だけ版を入れ替え、web・worker はもうその版（途中で止まった後の続き）
    const keep = { ...tdb, arn: `arn:td/tp-team6-${s}:1`, container_definitions: JSON.stringify([{ ...before, image: `${reg}/travel-pulse/${repo}:${kind === 'nochange-wrong' ? 'deadbee' : tag}` }]) };
    rc.push({ address: `module.env.aws_ecs_task_definition.${s}`, change: { actions: ['no-op'], before: keep, after: keep, after_unknown: {} } });
    let sv = { name: s, desired_count: 1, task_definition: keep.arn };
    // GPT の再レビュー⑩の再現②：タスク定義は指定の版だが、api のサービスは別の版（:4）を向いたまま
    if (kind === 'nochange-svcstale' && s === 'api') sv = { ...sv, task_definition: `arn:td/tp-team6-api:4` };
    if (kind === 'partialback-stale' && s === 'worker') sv = { ...sv, task_definition: `arn:td/tp-team6-worker:7` };
    if (kind.startsWith('partialback') && s === 'api') {
      rc.push({ address: `module.env.aws_ecs_service.${s}`, change: { actions: ['update'], before: { ...sv, task_definition: `arn:td/tp-team6-${s}:5` }, after: sv, after_unknown: {} } });
    } else if (kind === 'nochange-noafter' && s === 'api') {
      rc.push({ address: `module.env.aws_ecs_service.${s}`, change: { actions: ['no-op'], before: sv } });
    } else {
      rc.push({ address: `module.env.aws_ecs_service.${s}`, change: { actions: ['no-op'], before: sv, after: sv, after_unknown: {} } });
    }
  } else {
    if (kind === 'wrongreg') tda.container_definitions = JSON.stringify([{ ...after, image: `999999999999.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/${repo}:${tag}` }]);
    const tdu = { arn: true, arn_without_revision: true, id: true, revision: true, enable_fault_injection: true, volume: [] };
    if (kind === 'tdunknown' && s === 'api') tdu.cpu = true;
    if ((kind === 'volhide' || kind === 'volok') && s === 'api') {
      // GPT の再レビュー⑩の再現①：volume の configure_at_launch が未確定でも、同じブロックの名前・パスの変更は見逃さない
      tdb.volume = [{ name: 'data', host_path: '/data', configure_at_launch: false }];
      tda.volume = [kind === 'volhide' ? { name: 'evil', host_path: '/etc', configure_at_launch: null } : { name: 'data', host_path: '/data', configure_at_launch: null }];
      tdu.volume = [{ configure_at_launch: true }];
    }
    rc.push({ address: `module.env.aws_ecs_task_definition.${s}`, change: { actions: ['delete', 'create'], before: kind === 'nobefore' && s === 'web' ? null : tdb, after: tda, after_unknown: tdu } });
    const sb = { name: s, desired_count: 1, task_definition: `arn:td/tp-team6-${s}:1`, tags: {}, network_configuration: [{ subnets: ['subnet-1'], security_groups: ['sg-1'], assign_public_ip: false }] };
    const sa = { ...sb, desired_count: kind === 'desired' && s === 'api' ? 1 : 1, task_definition: null };
    const su = { task_definition: true, network_configuration: [{ subnets: [false], security_groups: [false] }] };
    if (kind === 'unrelated') {
      // GPT ⑨の再現②：向け先が無関係な（既知の）定義・ネットワークの設定が未確定
      sa.task_definition = `arn:td/tp-team6-other:9`; delete su.task_definition;
      delete sa.network_configuration; su.network_configuration = true;
    }
    if (kind === 'desired' && s === 'api') sb.desired_count = 3;
    const svc = { address: `module.env.aws_ecs_service.${s}`, change: { actions: kind === 'svcreplace' && s === 'web' ? ['delete', 'create'] : ['update'], before: sb, after: sa, after_unknown: su } };
    if (kind === 'noactions') {
      // GPT ⑨の再現①：変更の行に actions が無い
      for (const r of [rc[rc.length - 1], svc]) delete r.change.actions;
    }
    rc.push(svc);
  }
}
rc.push({ address: 'module.env.aws_vpc.this', change: { actions: ['no-op'], before: {}, after: {} } });
if (kind === 'extra') rc.push({ address: 'module.env.aws_vpc_security_group_ingress_rule.alb_http["9.9.9.9/32"]', change: { actions: ['delete'], before: {}, after: null } });
if (kind === 'db') rc.push({ address: 'module.env.aws_db_instance.this', change: { actions: ['update'], before: { a: 1 }, after: { a: 2 } } });
// 設定（configuration）：サービスの向け先は同じ系列のタスク定義の arn（infra/modules/app-env/ecs.tf と同じ）
const res = [];
for (const s of ['api', 'web', 'worker']) {
  res.push({ address: `aws_ecs_task_definition.${s}`, mode: 'managed', type: 'aws_ecs_task_definition', name: s, expressions: {} });
  const ref = kind === 'badref' && s === 'web' ? 'aws_ecs_task_definition.api' : `aws_ecs_task_definition.${s}`;
  res.push({ address: `aws_ecs_service.${s}`, mode: 'managed', type: 'aws_ecs_service', name: s, expressions: { task_definition: { references: [`${ref}.arn`, ref] } } });
}
const plan = { format_version: '1.2', resource_changes: rc, configuration: { root_module: { module_calls: { env: { source: '../../modules/app-env', module: { resources: res } } } } } };
if (kind === 'noconfig') delete plan.configuration;
process.stdout.write(JSON.stringify(plan));
EOF
mkplan() { node "$W/mk.cjs" "$1" "$2" >"$F/plan.json"; }

reset() {
  rm -rf "$W/out"; rm -f "$F"/*.log "$F/plan.json" "$F/teams-rc" "$F/pp" "$F"/img-* "$F/svc" "$F/http" "$F/npm-rc" "$F/docker-rc" "$F"/ecr-*
  printf '1.2.3.4/32\t80\t80\r\n5.6.7.8/32\t80\t80\r\n' >"$F/rules"
  echo 666666666666 >"$F/account-tp-team6"
}
run() { "$T" "$@" >"$W/o.txt" 2>&1; echo $?; }
has() { grep -q -- "$1" "$W/o.txt"; }

echo "== 計画の中身の検査（check-deploy-plan.cjs 単体）"
C="node $W/repo/ops/lib/check-deploy-plan.cjs"
chk() { mkplan "$1" "$2"; $C "$F/plan.json" team6 "$2" "$OPSREG" >"$W/o.txt" 2>&1; echo $?; }
[ "$(chk ok p-team6-abc1234)" = 0 ] && has 'イメージだけ' && pass "イメージだけの入れ替えは OK（AWS の既定値・環境変数の並び・hostPort は差にしない）" || { fail "イメージだけの入れ替えが OK にならない"; cat "$W/o.txt"; }
[ "$(chk nochange a9a4445)" = 0 ] && has '変更なし' && pass "変更なしは OK" || fail "変更なしが OK にならない"
[ "$(chk extra p-team6-abc1234)" = 2 ] && has 'alb_http' && pass "入口の許可が動く計画は NG" || fail "入口の許可の変更を見逃した"
[ "$(chk db p-team6-abc1234)" = 2 ] && has 'aws_db_instance' && pass "DB が動く計画は NG" || fail "DB の変更を見逃した"
[ "$(chk envchange p-team6-abc1234)" = 2 ] && has 'environment' && pass "環境変数が変わる計画は NG" || { fail "環境変数の変更を見逃した"; cat "$W/o.txt"; }
[ "$(chk cpu p-team6-abc1234)" = 2 ] && has '（cpu）' && pass "CPU が変わる計画は NG" || fail "CPU の変更を見逃した"
[ "$(chk wrongtag p-team6-abc1234)" = 2 ] && has 'でない' && pass "指定と違うタグの計画は NG" || fail "タグ違いを見逃した"
[ "$(chk svcreplace p-team6-abc1234)" = 2 ] && has 'サービスの更新でない' && pass "サービスの作り直しは NG" || fail "サービスの作り直しを見逃した"
[ "$(chk desired p-team6-abc1234)" = 1 ] && has '台数が 3 → 1' && pass "台数が戻るのは要確認" || { fail "台数が戻るのを見逃した"; cat "$W/o.txt"; }
[ "$(chk svcback a9a4445)" = 1 ] && has 'Terraform の版' && pass "自動反映の版から Terraform の版へ戻すだけの計画は要確認で通す" || { fail "戻すだけの計画の扱いが違う"; cat "$W/o.txt"; }
[ "$(chk svcback-wrong a9a4445)" = 2 ] && has '戻り先のイメージ' && pass "戻すだけの計画でも、戻り先のイメージが指定の版でなければ NG" || { fail "戻り先のイメージ違いを見逃した"; cat "$W/o.txt"; }
echo '{"nope":1}' >"$F/plan.json"; $C "$F/plan.json" team6 p-team6-abc1234 "$OPSREG" >"$W/o.txt" 2>&1
[ $? = 2 ] && has 'resource_changes' && pass "形の違う JSON は NG" || fail "形の違う JSON が通った"
mkplan ok a9a4445; $C "$F/plan.json" team6 'x;rm' "$OPSREG" >"$W/o.txt" 2>&1
[ $? = 2 ] && pass "変なタグは NG" || fail "変なタグが通った"

# GPT の再レビュー⑨（12/9）：形の欠けた計画・想定外の変更を OK にしない
[ "$(chk noactions p-team6-abc1234)" = 2 ] && has 'actions' && pass "変更の行に actions が無い計画は NG（「変更なし」にしない）" || { fail "actions の無い計画を通した"; cat "$W/o.txt"; }
[ "$(chk unrelated p-team6-abc1234)" = 2 ] && pass "サービスの向け先が無関係な定義・ネットワークの設定が未確定の計画は NG" || { fail "無関係な向け先・未確定のネットワークを通した"; cat "$W/o.txt"; }
[ "$(chk unrelated p-team6-abc1234)" = 2 ] && has 'network_configuration' && pass "許可していない未確定の値（network_configuration）を名指しで止める" || { fail "未確定の値を名指ししない"; cat "$W/o.txt"; }
[ "$(chk wrongreg p-team6-abc1234)" = 2 ] && has '置き場' && pass "タグの末尾が同じでも、承認した置き場（運営の ECR）でないイメージは NG" || { fail "置き場違いのイメージを通した"; cat "$W/o.txt"; }
[ "$(chk tdunknown p-team6-abc1234)" = 2 ] && has '（cpu）' && pass "タスク定義の許可していない値（cpu）が未確定なら NG" || { fail "未確定の cpu を通した"; cat "$W/o.txt"; }
[ "$(chk nobefore p-team6-abc1234)" = 2 ] && has 'before' && pass "変更の前（before）が欠けた計画は NG" || { fail "before の無い計画を通した"; cat "$W/o.txt"; }
[ "$(chk noconfig p-team6-abc1234)" = 2 ] && has 'configuration' && pass "設定（configuration）が無く向け先を確かめられない計画は NG" || { fail "configuration の無い計画を通した"; cat "$W/o.txt"; }
[ "$(chk badref p-team6-abc1234)" = 2 ] && has 'aws_ecs_task_definition.web' && pass "サービスの向け先が同じ系列のタスク定義を参照しない設定は NG" || { fail "別の系列を参照する設定を通した"; cat "$W/o.txt"; }
[ "$(chk nochange-wrong a9a4445)" = 2 ] && pass "「変更なし」でも、今の版が指定の版でなければ NG" || { fail "違う版の変更なしを OK にした"; cat "$W/o.txt"; }
mkplan ok p-team6-abc1234; $C "$F/plan.json" team6 p-team6-abc1234 >"$W/o.txt" 2>&1
[ $? = 2 ] && pass "承認した置き場を渡さなければ NG（イメージを確かめられない）" || { fail "置き場なしで通した"; cat "$W/o.txt"; }

# GPT の再レビュー⑩（12/9）：許可した未確定値でブロックごと隠さない・「変更なし」でもサービスの向け先を見る・一部だけ戻す計画を通す
[ "$(chk volhide p-team6-abc1234)" = 2 ] && has 'volume' && pass "volume の configure_at_launch が未確定でも、同じブロックの名前・パスの変更は NG" || { fail "未確定の値で volume の変更を隠した"; cat "$W/o.txt"; }
[ "$(chk volok p-team6-abc1234)" = 0 ] && pass "volume の configure_at_launch だけが未確定（ほかは同じ）なら OK" || { fail "configure_at_launch だけの未確定を止めた"; cat "$W/o.txt"; }
# 課題の仕掛け（12/9 faults.tf）：同居コンテナはそのまま残り、アプリのイメージだけが変わる計画だけを通す
[ "$(chk sidecar-ok p-team6-abc1234)" = 0 ] && pass "同居コンテナ（課題の仕掛け）があっても、アプリのイメージだけの入れ替えは OK" || { fail "同居コンテナつきの正しい計画を止めた"; cat "$W/o.txt"; }
[ "$(chk sidecar-drop p-team6-abc1234)" = 2 ] && has '顔ぶれ' && pass "同居コンテナ（課題の仕掛け）を外す計画は NG" || { fail "仕掛けを外す計画を通した"; cat "$W/o.txt"; }
[ "$(chk sidecar-img p-team6-abc1234)" = 2 ] && has '同居コンテナ proxy' && pass "同居コンテナのイメージが参加者の版に変わる計画は NG" || { fail "同居コンテナのイメージの変更を通した"; cat "$W/o.txt"; }
[ "$(chk sidecar-env p-team6-abc1234)" = 2 ] && has '同居コンテナ proxy' && pass "同居コンテナの設定（遅れ）が変わる計画は NG" || { fail "同居コンテナの設定の変更を通した"; cat "$W/o.txt"; }
[ "$(chk nochange-svcstale p-team6-abc1234)" = 2 ] && has 'api' && pass "「変更なし」でも、サービスが指定の版のタスク定義を向いていなければ NG" || { fail "別のリビジョンを向くサービスを「変更なし」にした"; cat "$W/o.txt"; }
[ "$(chk nochange-noafter p-team6-abc1234)" = 2 ] && pass "no-op の行も形（after）が欠けていれば NG" || { fail "after の無い no-op の行を通した"; cat "$W/o.txt"; }
[ "$(chk partialback a9a4445)" = 1 ] && has 'Terraform の版' && pass "途中で止まった後、api だけ Terraform の版へ向け直す計画は要確認で通す（ほかはそのまま）" || { fail "一部だけ戻す計画を通さない"; cat "$W/o.txt"; }
[ "$(chk partialback-stale a9a4445)" = 2 ] && has 'worker' && pass "一部だけ戻す計画でも、そのままのサービスが指定の版を向いていなければ NG" || { fail "別の版を向くサービスを残した計画を通した"; cat "$W/o.txt"; }
[ "$(chk partialrep p-team6-abc1234)" = 0 ] && pass "api だけ版を入れ替え、web・worker はもう指定の版の計画は OK" || { fail "一部だけ入れ替える計画を通さない"; cat "$W/o.txt"; }

echo "== check（参加者用の自動テストと同じ検査）"
reset
S="$W/sub"; mkdir -p "$S/app/api/src" "$S/app/api/migrations" "$S/app/web/src"
git -C "$S" init -q -b main; git -C "$S" config user.email t@example.com; git -C "$S" config user.name t
echo '{}' >"$S/app/api/package.json"; echo '{}' >"$S/app/web/package.json"; echo 'FROM x' >"$S/app/api/Dockerfile"
echo 'select 1;' >"$S/app/api/migrations/001_init.sql"; echo 'a' >"$S/app/api/src/app.ts"
git -C "$S" add -A; git -C "$S" commit -qm base; BASE=$(git -C "$S" rev-parse HEAD)
echo 'b' >"$S/app/api/src/app.ts"; git -C "$S" commit -qam fix; C1=$(git -C "$S" rev-parse HEAD)
[ "$(run check "$S" "${C1:0:12}" --base "$BASE" --env team6 --host)" = 0 ] && [ -f "$W/out/team6/pdeploy/check-$C1.ok" ] && pass "コードだけの変更は検査を通って記録が残る" || { fail "コードだけの変更が通らない"; cat "$W/o.txt"; }
grep -q 'npm ci --ignore-scripts' "$F/npm.log" && grep -q 'npm run typecheck in=app/api' "$F/npm.log" && grep -q 'npm run build in=app/web' "$F/npm.log" && pass "API の型検査と画面の build を、install の台本なしで流す" || { fail "検査の中身が違う"; cat "$F/npm.log"; }
! grep -q 'profile=techcon' "$F/npm.log" && grep -q 'cfg=.*none' "$F/npm.log" && ! grep -q "home=$HOME " "$F/npm.log" && pass "--host でも AWS の認証の場所を見せずに動かす" || { fail "参加者のコードに AWS の認証が見える"; cat "$F/npm.log"; }
[ ! -f "$F/docker.log" ] && pass "--host では Docker を呼ばない" || fail "--host なのに Docker を呼んだ"
reset
r=$(TP_ALLOW_HOST_BUILD= run check "$S" "$C1" --base "$BASE" --env team6 --host)
[ "$r" = 2 ] && has 'TP_ALLOW_HOST_BUILD' && [ ! -f "$F/npm.log" ] && [ ! -f "$W/out/team6/pdeploy/check-$C1.ok" ] && pass "--host は自己試験の明示（TP_ALLOW_HOST_BUILD=1）が無ければ止める（実提出の参加者のコードを運営の PC で動かさない）" || { fail "--host が明示なしで動いた"; cat "$W/o.txt"; }
reset
[ "$(run check "$S" "$C1" --base "$BASE" --env team6)" = 0 ] && grep -q 'docker run --rm -v .*node:24-slim' "$F/docker.log" && [ ! -f "$F/npm.log" ] && pass "既定は Docker の中で検査する" || { fail "既定で Docker を使わない"; cat "$W/o.txt"; }
[ "$(grep -o -- ' -v ' "$F/docker.log" | grep -c .)" = 1 ] && grep -q -- "-v [^ ]*:/w node:24-slim" "$F/docker.log" && ! grep -qiE '\.aws|\.ssh|\.git-credentials|\.docker|/w/\.\.|DOCKER_CONFIG' "$F/docker.log" && pass "Docker に入れるのは書き出した提出物（/w）だけ（AWS・git・Docker の認証の場所を入れない）" || { fail "Docker に提出物以外を入れた"; cat "$F/docker.log"; }
! grep -q -- '-e AWS' "$F/docker.log" && pass "Docker に AWS の認証を渡さない" || fail "Docker に AWS の認証を渡した"
reset; echo 1 >"$F/npm-rc"
[ "$(run check "$S" "$C1" --base "$BASE" --env team6 --host)" = 1 ] && has 'NG 検査が落ちた' && [ ! -f "$W/out/team6/pdeploy/check-$C1.ok" ] && pass "検査が落ちたら記録を残さない" || fail "落ちた検査に記録が残った"
reset
echo 'FROM evil' >"$S/app/api/Dockerfile"; git -C "$S" commit -qam docker; C2=$(git -C "$S" rev-parse HEAD)
[ "$(run check "$S" "$C2" --base "$BASE" --env team6 --host)" = 1 ] && has 'Dockerfile' && [ ! -f "$F/npm.log" ] && pass "イメージの作り方（Dockerfile）を変えたら止める（参加者のコードを動かす前に）" || { fail "Dockerfile の変更を見逃した"; cat "$W/o.txt"; }
git -C "$S" reset -q --hard "$C1"
echo 'create table x();' >"$S/app/api/migrations/005_x.sql"; git -C "$S" add -A; git -C "$S" commit -qm mig; C3=$(git -C "$S" rev-parse HEAD)
[ "$(run check "$S" "$C3" --base "$BASE" --env team6 --host)" = 1 ] && has 'allow-migrations' && pass "DB の移行を足したら、分かったうえでの指定が無ければ止める" || fail "移行の追加を見逃した"
[ "$(run check "$S" "$C3" --base "$BASE" --env team6 --host --allow-migrations)" = 0 ] && grep -q '^migrations=005_x.sql' "$W/out/team6/pdeploy/check-$C3.ok" && pass "--allow-migrations なら通り、足した移行を記録する" || { fail "移行の追加の記録が無い"; cat "$W/o.txt"; }
echo 'drop table y;' >>"$S/app/api/migrations/001_init.sql"; git -C "$S" commit -qam edit; C4=$(git -C "$S" rev-parse HEAD)
[ "$(run check "$S" "$C4" --base "$BASE" --env team6 --host --allow-migrations)" = 1 ] && has '001_init.sql（M' && pass "適用済みの移行の書き換えは指定があっても止める" || { fail "適用済みの移行の書き換えを見逃した"; cat "$W/o.txt"; }
GITREAL=$(command -v git); mkdir -p "$W/gitfail"
printf '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = diff ] && { echo "fatal: bad object" >&2; exit 128; }; done\nexec "%s" "$@"\n' "$GITREAL" >"$W/gitfail/git"; chmod +x "$W/gitfail/git"
reset
r=$(PATH="$W/gitfail:$PATH" run check "$S" "$C1" --base "$BASE" --env team6 --host)
[ "$r" = 2 ] && has '変えたファイルを読めない' && [ ! -f "$W/out/team6/pdeploy/check-$C1.ok" ] && pass "変えたファイルを読めなければ（git diff の失敗）止める（「0件」で進まない）" || { fail "git diff の失敗を見逃した"; cat "$W/o.txt"; }
[ "$(run check "$S" main --base "$BASE" --env team6 --host)" = 2 ] && has '16進' && pass "コミットはブランチ名で受け付けない" || fail "ブランチ名を受け付けた"
[ "$(run check "$S" "$BASE" --base "$C1" --env team6 --host)" = 2 ] && has '祖先でない' && pass "配ったコミットが祖先でなければ止める" || fail "祖先でない配布元を受け付けた"
[ "$(run check "$S" "$C1" --base "$BASE" --env team3 --host)" = 2 ] && has '入れてよい環境に無い' && pass "team6 以外には入れない（今は試作）" || fail "team6 以外を受け付けた"
[ "$(run check "$S" "$C1" --base "$BASE" --env master --host)" = 2 ] && pass "master には入れない" || fail "master を受け付けた"

echo "== build（Docker。--run が無ければ手順を出すだけ）"
reset
[ "$(run build "$S" "$C1" --env team6)" = 2 ] && has '検査の記録が無い' && pass "検査を通っていないコミットは作らない" || fail "検査なしで作ろうとした"
run check "$S" "$C1" --base "$BASE" --env team6 --host >/dev/null
TAG="p-team6-${C1:0:7}"
r=$(TP_ALLOW_HOST_BUILD= run build "$S" "$C1" --env team6)
[ "$r" = 2 ] && has 'Docker の中の検査でない' && pass "実提出の build は Docker の中で検査した記録を求める（--host の記録は自己試験の明示が無ければ止める）" || { fail "--host の記録で build に進んだ"; cat "$W/o.txt"; }
[ "$(run build "$S" "$C1" --env team6)" = 0 ] && has "$TAG" && [ ! -f "$F/docker.log" ] && pass "--run が無ければ Docker を呼ばずに手順だけ出す" || { fail "--run なしで Docker を呼んだ"; cat "$W/o.txt"; }
[ "$(run build "$S" "$C1" --env team6 --run)" = 0 ] && [ "$(grep -c "docker build --platform linux/amd64 -t $OPSREG/travel-pulse/.*:$TAG" "$F/docker.log")" = 2 ] && [ "$(grep -c '^docker push' "$F/docker.log")" = 2 ] && pass "--run で api・web を作って運営の置き場に $TAG で置く" || { fail "作る・置くが違う"; cat "$W/o.txt"; cat "$F/docker.log"; }
grep -q "build $TAG $C1" "$W/out/team6/pdeploy/history" && pass "作った版を記録する" || fail "作った版の記録が無い"
rm -f "$F/docker.log"
[ "$(run build "$S" "$C1" --env team6 --run)" = 0 ] && has 'もう' && [ ! -f "$F/docker.log" ] && pass "置き場にもうあるタグは作り直さない（上書きできない）" || fail "同じタグを作り直した"
sed -i "/ build $TAG /d" "$W/out/team6/pdeploy/history"
[ "$(run build "$S" "$C1" --env team6 --run)" = 2 ] && has '作った記録が無い' && pass "置き場の同じタグが、このコミットから作ったものと分からなければ止める（頭7桁の重なり）" || { fail "記録の無い同じタグを通した"; cat "$W/o.txt"; }
rm -f "$F/ecr-web-$TAG"
[ "$(run build "$S" "$C1" --env team6 --run)" = 2 ] && has '片方だけ' && pass "api・web の片方だけ置き場にあれば止める" || fail "片方だけの置き場を見逃した"

echo "== plan（今の許可を全部渡す・中身の検査）"
reset; mkplan ok "$TAG"
[ "$(run plan team6 --tag "$TAG")" = 0 ] && has 'イメージだけ' && has "ops/teams.sh apply team6=" && pass "イメージだけの計画は OK で、apply の案内を出す（反映はしない）" || { fail "正常な計画が通らない"; cat "$W/o.txt"; }
grep -q -- "plan team6 --tag $TAG --ip 1.2.3.4/32,5.6.7.8/32 pp=false" "$F/teams.log" && pass "今の入口の許可を全部 --ip に並べ、partner_portal は今の設定（off）" || { fail "teams.sh への渡し方が違う"; cat "$F/teams.log"; }
[ -f "$W/out/team6/plan.bin" ] && grep -q "plan a9a4445 -> $TAG" "$W/out/team6/pdeploy/history" && pass "計画は残り、前の版（a9a4445）を記録する" || fail "計画か前の版の記録が無い"
grep -q 'show -json' "$F/tf.log" && grep -q 'team6$' "$F/tf.log" && pass "計画の JSON は team6 のフォルダで作る" || fail "JSON の作り方が違う"
B=$(ls "$W/out/team6/pdeploy"/before-*.txt 2>/dev/null | head -1)
[ -n "$B" ] && [ "$(grep -c '^api arn:aws:ecs:.*task-definition/tp-team6-api:1 .*travel-pulse/api:a9a4445$' "$B")" = 1 ] && [ "$(grep -vc '^#' "$B")" = 3 ] && grep -q ' state id=.* api=arn:aws:ecs:' "$W/out/team6/pdeploy/history" && pass "反映の前の向け先（サービスごとのタスク定義の ARN とイメージ）を記録する" || { fail "反映の前の向け先の記録が無い"; ls "$W/out/team6/pdeploy"; cat "$B" 2>/dev/null; }
grep -q 'apply' "$F/teams.log" && fail "道具が apply を呼んだ" || pass "道具は apply を呼ばない"
reset; mkplan extra "$TAG"
[ "$(run plan team6 --tag "$TAG")" = 2 ] && has 'タスク定義とサービスの更新だけの計画ではない' && [ ! -f "$W/out/team6/plan.bin" ] && [ ! -f "$W/out/team6/plan.meta" ] && pass "ほかの資源が動く計画は止めて、計画を消す（反映できない）" || { fail "ほかの資源が動く計画が残った"; cat "$W/o.txt"; }
reset; mkplan desired "$TAG"
[ "$(run plan team6 --tag "$TAG")" = 0 ] && has '要確認' && has '台数' && [ -f "$W/out/team6/plan.bin" ] && pass "台数が戻る計画は要確認で残す" || fail "台数が戻る計画の扱いが違う"
# 検査そのものが動かない（node が落ちる・見つからない）ときを「要確認」と取り違えない（12/8 本物で、パスを読めずに落ちたのに進んだ）
reset; mkplan ok "$TAG"; cp "$W/repo/ops/lib/check-deploy-plan.cjs" "$W/chk.bak"; echo 'process.exit(1)' >"$W/repo/ops/lib/check-deploy-plan.cjs"
[ "$(run plan team6 --tag "$TAG")" = 2 ] && [ ! -f "$W/out/team6/plan.bin" ] && pass "計画の検査が動かなければ止めて計画を消す（終了コード1を要確認にしない）" || { fail "検査が動かないのに進んだ"; cat "$W/o.txt"; }
cp "$W/chk.bak" "$W/repo/ops/lib/check-deploy-plan.cjs"
reset; mkplan ok "$TAG"; printf '1.2.3.4/32\t80\t80\n0.0.0.0/0\t80\t80\n' >"$F/rules"
[ "$(run plan team6 --tag "$TAG")" = 2 ] && has '/32・80 番でない' && [ ! -f "$F/teams.log" ] && pass "入口に /32 でない許可があれば計画しない" || fail "/32 でない許可を見逃した"
reset; mkplan ok "$TAG"; : >"$F/rules"
[ "$(run plan team6 --tag "$TAG")" = 2 ] && has '規則が無い' && pass "入口の許可が無ければ計画しない（この PC の IP だけに替わらない）" || fail "許可なしを見逃した"
reset; mkplan ok "$TAG"; echo "$OPSREG/travel-pulse/web:712e0e1" >"$F/img-web"
[ "$(run plan team6 --tag "$TAG")" = 2 ] && has 'そろっていない' && pass "3つのサービスの版がそろっていなければ止める" || fail "版のずれを見逃した"
reset; mkplan ok "$TAG"; echo on >"$F/pp"
[ "$(run plan team6 --tag "$TAG")" = 0 ] && grep -q 'pp=true' "$F/teams.log" && pass "事業者別の管理画面が on の環境は on のまま計画する" || fail "partner_portal を今の設定に合わせない"
reset; mkplan ok "$TAG"; echo 999999999999 >"$F/account-tp-team6"
[ "$(run plan team6 --tag "$TAG")" = 2 ] && has 'アカウントが違う' && [ ! -f "$F/teams.log" ] && pass "team6 のアカウントに入っていなければ止める" || fail "別のアカウントで進んだ"
reset; mkplan ok "$TAG"; echo 1 >"$F/teams-rc"
[ "$(run plan team6 --tag "$TAG")" = 2 ] && has 'teams.sh plan が通らなかった' && pass "teams.sh の計画が NG なら止める" || fail "teams.sh の NG を見逃した"
reset; mkplan ok "$TAG"
[ "$(run plan team6 --tag p-team3-abc1234)" = 2 ] && pass "別のチームの参加者の版は計画しない" || fail "別のチームの版を受け付けた"
reset; mkplan ok "$TAG"; for s in api web worker; do r=api; [ $s = web ] && r=web; echo "666666666666.dkr.ecr.ap-northeast-1.amazonaws.com/participant-team6/$r:p-team6-1111111" >"$F/img-$s"; done
[ "$(run plan team6 --tag "$TAG")" = 0 ] && has '運営の置き場の外' && pass "自動反映の版で動いていれば、そう出す" || { fail "自動反映の版を出さない"; cat "$W/o.txt"; }

echo "== rollback（最後に反映した計画の、反映の前の向け先へ）"
# 人が ops/teams.sh apply したことにする：teams.sh は反映中に plan.inuse.bin、反映の後に plan.used を残す（指紋＝計画の番号）
applied() { mv -f "$W/out/team6/plan.bin" "$W/out/team6/plan.used"; }
applying() { mv -f "$W/out/team6/plan.bin" "$W/out/team6/plan.inuse.bin"; }
reset; mkplan ok "$TAG"; run plan team6 --tag "$TAG" >/dev/null; applied
for s in api web worker; do r=api; [ $s = web ] && r=web; echo "$OPSREG/travel-pulse/$r:$TAG" >"$F/img-$s"; done   # 反映した後
mkplan ok a9a4445
[ "$(run rollback team6)" = 0 ] && grep -q -- '--tag a9a4445 ' "$F/teams.log" && has "$TAG → a9a4445" && pass "反映した計画の、反映の前の向け先（a9a4445）を選んで同じ検査で計画する" || { fail "前の版に戻す計画にならない"; cat "$W/o.txt"; }
applied; for s in api web worker; do rm -f "$F/img-$s"; done   # 戻した（人が apply した）後＝a9a4445
mkplan ok "$TAG"
[ "$(run rollback team6)" = 2 ] && has '戻り先が決まらない' && has '戻しの計画' && ! grep -q -- "--tag $TAG " <(tail -1 "$F/teams.log") && pass "2回目の rollback は参加者の版へ「進める」計画にしない（最後に反映したのは戻しの計画）" || { fail "2回目の rollback が参加者の版へ進めた"; cat "$W/o.txt"; }
# 反映した後に、別の版の計画を作っただけ（反映していない）：その計画が実際の記録を覆わない（GPT の再レビュー⑩）
reset; mkplan ok "$TAG"; run plan team6 --tag "$TAG" >/dev/null; applied
for s in api web worker; do r=api; [ $s = web ] && r=web; echo "$OPSREG/travel-pulse/$r:$TAG" >"$F/img-$s"; done
mkplan ok p-team6-bbbbbbb; [ "$(run plan team6 --tag p-team6-bbbbbbb)" = 0 ] || { fail "次の版の計画が作れない"; cat "$W/o.txt"; }
mkplan ok a9a4445
[ "$(run rollback team6)" = 0 ] && grep -q -- '--tag a9a4445 ' <(tail -1 "$F/teams.log") && pass "作っただけの（反映していない）計画があっても、反映した計画の前の向け先（a9a4445）へ戻す" || { fail "反映していない計画の記録で戻り先を決めた"; cat "$W/o.txt"; }
reset; mkplan ok "$TAG"; run plan team6 --tag "$TAG" >/dev/null; applied
for s in api web worker; do r=api; [ $s = web ] && r=web; echo "$OPSREG/travel-pulse/$r:$TAG" >"$F/img-$s"; done
rm -f "$W/out/team6/pdeploy"/before-*.txt
[ "$(run rollback team6)" = 2 ] && has '戻り先が決まらない' && has 'before-' && pass "反映の前の向け先の記録が無ければ止める" || { fail "記録なしで戻り先を決めた"; cat "$W/o.txt"; }
reset; mkplan ok "$TAG"; run plan team6 --tag "$TAG" >/dev/null; applied
for s in api web worker; do r=api; [ $s = web ] && r=web; echo "$OPSREG/travel-pulse/$r:$TAG" >"$F/img-$s"; done
B=$(ls "$W/out/team6/pdeploy"/before-*.txt); sed -i '$d' "$B"
[ "$(run rollback team6)" = 2 ] && has '壊れている' && pass "反映の前の向け先の記録が壊れていれば（行が欠けた）止める" || { fail "壊れた記録で戻り先を決めた"; cat "$W/o.txt"; }
run plan team6 --tag "$TAG" >/dev/null 2>&1; reset; mkplan ok "$TAG"; run plan team6 --tag "$TAG" >/dev/null; applied
for s in api web worker; do r=api; [ $s = web ] && r=web; echo "$OPSREG/travel-pulse/$r:$TAG" >"$F/img-$s"; done
B=$(ls "$W/out/team6/pdeploy"/before-*.txt); sed -i '1s/id=[0-9a-f]*/id=00000000/' "$B"
[ "$(run rollback team6)" = 2 ] && has '見出し' && pass "反映の前の向け先の記録の見出しが計画の番号と合わなければ止める" || { fail "見出しの違う記録で戻り先を決めた"; cat "$W/o.txt"; }
reset; mkplan ok "$TAG"; run plan team6 --tag "$TAG" >/dev/null; applied
for s in api web worker; do r=api; [ $s = web ] && r=web; echo "$OPSREG/travel-pulse/$r:$TAG" >"$F/img-$s"; done
rm -f "$W/out/team6/pdeploy/history"
[ "$(run rollback team6)" = 2 ] && has '戻り先が決まらない' && pass "記録（history）が無ければ戻り先を当て推量しない" || { fail "記録なしで戻り先を決めた"; cat "$W/o.txt"; }
reset; mkplan ok a9a4445
[ "$(run rollback team6)" = 2 ] && has '反映した計画の記録' && pass "反映した計画が無ければ止める" || { fail "反映した計画なしで戻り先を決めた"; cat "$W/o.txt"; }
# 記録どうしの突き合わせ（12/9 GPT の再レビュー⑪）：history の反映前の版・サービス別の ARN と before の3行が食い違えば、当て推量で戻さない
applied_tag() { reset; mkplan ok "$TAG"; run plan team6 --tag "$TAG" >/dev/null; applied; for s in api web worker; do r=api; [ $s = web ] && r=web; echo "$OPSREG/travel-pulse/$r:$TAG" >"$F/img-$s"; done; B=$(ls "$W/out/team6/pdeploy"/before-*.txt); }
applied_tag; sed -i -E '/^#/!s/:a9a4445$/:712e0e1/' "$B"; mkplan ok 712e0e1
[ "$(run rollback team6)" = 2 ] && has '食い違' && ! grep -q -- '--tag 712e0e1 ' <(tail -1 "$F/teams.log") && pass "history の反映前の版（a9a4445）と before の版（712e0e1）が食い違えば、別の版へ戻す計画を作らない" || { fail "食い違った記録の版へ戻す計画を作った"; cat "$W/o.txt"; }
applied_tag; sed -i -E '/^api /s/tp-team6-api:1 /tp-team6-api:9 /' "$B"; mkplan ok a9a4445
[ "$(run rollback team6)" = 2 ] && has '食い違' && pass "history のサービス別の ARN と before の ARN が食い違えば止める" || { fail "ARN の食い違いを見逃した"; cat "$W/o.txt"; }
applied_tag; sed -i -E '/^worker /s/tp-team6-worker:/tp-team6-api:/' "$B"; sed -i -E "s/worker=([^ ]*)tp-team6-worker:/worker=\1tp-team6-api:/" "$W/out/team6/pdeploy/history"; mkplan ok a9a4445
[ "$(run rollback team6)" = 2 ] && has '壊れている' && pass "worker の行が api の系列のタスク定義を指していれば止める（行ごとに自分の系列）" || { fail "worker の行の系列違いを見逃した"; cat "$W/o.txt"; }
# 反映中の印（plan.inuse.bin）があれば、反映中か途中で止まったかを人が確かめるまで自動では選ばない（12/9 GPT の再レビュー⑪）
reset; mkplan ok "$TAG"; run plan team6 --tag "$TAG" >/dev/null; applying; mkplan ok a9a4445
[ "$(run rollback team6)" = 2 ] && has '反映中' && has '--to a9a4445' && ! grep -q -- '--tag a9a4445 ' <(tail -1 "$F/teams.log" 2>/dev/null) && pass "反映中の印があれば自動では戻さず、記録の戻り先（a9a4445）を --to の案内として出す" || { fail "反映中の印があるのに自動で戻した"; cat "$W/o.txt"; }
[ "$(run rollback team6 --to 'a;b')" = 2 ] && pass "戻り先の形が違えば止める" || fail "変な戻り先を受け付けた"
[ "$(run rollback team6 --to a9a4445)" = 2 ] && has 'もう a9a4445' && pass "今の版へは戻さない" || fail "今の版へ戻そうとした"
# 一部だけ入れ替わった（api だけ参加者の版、web・worker は前の版）ときも、反映を始めた計画の記録から戻せる（12/9 GPT の再レビュー⑨・⑩）
reset; mkplan ok "$TAG"; run plan team6 --tag "$TAG" >/dev/null; applying
echo "$OPSREG/travel-pulse/api:$TAG" >"$F/img-api"
[ "$(run plan team6 --tag "$TAG")" = 2 ] && has 'そろっていない' && pass "版が混ざっていれば、入れる計画は作らない" || { fail "混ざった版で入れる計画を作った"; cat "$W/o.txt"; }
mkplan partialback a9a4445
[ "$(run rollback team6)" = 2 ] && has '反映中' && pass "途中で止まった（反映中の印が残る）ときは、自動では戻さない" || { fail "反映中の印で自動で戻した"; cat "$W/o.txt"; }
[ "$(run rollback team6 --to a9a4445)" = 0 ] && has '版が混ざっている' && grep -q -- '--tag a9a4445 ' <(tail -1 "$F/teams.log") && grep -q 'rollback mixed -> a9a4445' "$W/out/team6/pdeploy/history" && has '要確認' && pass "反映が途中で止まって版が混ざっていても、記録の前の版（a9a4445）へ、api だけ戻す計画で戻せる" || { fail "混ざった版から戻せない"; cat "$W/o.txt"; }
has '予約・取り消し・処理済みのキュー' && pass "戻しても、入れていた間に書かれた予約・処理済みのキューは戻らないと出す" || fail "戻らないものの注意が出ない"
mkplan ok "$TAG"
[ "$(run rollback team6 --to "$TAG")" = 0 ] && grep -q -- "--tag $TAG " <(tail -1 "$F/teams.log") && pass "版が混ざっていても、--to で戻り先を指定できる" || { fail "混ざった版で --to が使えない"; cat "$W/o.txt"; }
for s in api web worker; do rm -f "$F/img-$s"; done
reset; mkplan ok "p-team6-${C3:0:7}"
run check "$S" "$C3" --base "$BASE" --env team6 --host --allow-migrations >/dev/null
[ "$(run plan team6 --tag "p-team6-${C3:0:7}")" = 0 ] && has 'DB の移行（005_x.sql）を足す' && pass "移行を足した版を入れる計画で、戻しても DB は戻らないと出す" || { fail "移行の注意が出ない"; cat "$W/o.txt"; }

echo "== verify（入れた後の確かめ）"
reset; for s in api web worker; do r=api; [ $s = web ] && r=web; echo "$OPSREG/travel-pulse/$r:$TAG" >"$F/img-$s"; done
printf 'api\t1\t1\t1\tCOMPLETED\nweb\t1\t1\t1\tCOMPLETED\nworker\t1\t1\t1\tCOMPLETED\n' >"$F/svc"
[ "$(run verify team6 --tag "$TAG" --wait 0)" = 0 ] && has "OK team6 は $TAG" && grep -q "verified $TAG" "$W/out/team6/pdeploy/history" && pass "版・入れ替えの完了・入口の 200 がそろえば OK" || { fail "そろっているのに OK にならない"; cat "$W/o.txt"; }
grep -q '/api/health' "$F/curl.log" && pass "入口の /api/health を見る" || fail "入口を見ていない"
printf 'api\t2\t1\t2\tIN_PROGRESS\nweb\t1\t1\t1\tCOMPLETED\nworker\t1\t1\t1\tCOMPLETED\n' >"$F/svc"
[ "$(run verify team6 --tag "$TAG" --wait 0)" = 1 ] && has 'NG まだそろわない' && pass "入れ替えの途中なら NG（待ちの上限まで）" || fail "入れ替えの途中を OK にした"
printf 'api\t1\t1\t1\tCOMPLETED\nweb\t1\t1\t1\tCOMPLETED\nworker\t1\t1\t1\tCOMPLETED\n' >"$F/svc"; echo 000 >"$F/http"
[ "$(run verify team6 --tag "$TAG" --wait 0)" = 1 ] && has '000' && pass "入口につながらなければ NG" || fail "つながらないのに OK にした"
rm -f "$F/http"
[ "$(run verify team6 --tag p-team6-9999999 --wait 0)" = 1 ] && pass "違う版で動いていれば NG" || fail "違う版を OK にした"
for s in api web worker; do r=api; [ $s = web ] && r=web; echo "666666666666.dkr.ecr.ap-northeast-1.amazonaws.com/participant-team6/$r:$TAG" >"$F/img-$s"; done
[ "$(run verify team6 --tag "$TAG" --wait 0)" = 1 ] && pass "同じタグの文字でも運営の置き場の版でなければ NG（12/8 レビュー）" || fail "置き場の違う同じタグを OK にした"

# 実行中に道具を書き換えても続きを実行しない形か（teams.sh と同じ）
[ "$(tail -1 "$SRC")" = 'main "$@"; exit $?' ] && [ "$(grep -c '^main "\$@"' "$SRC")" = 1 ] && pass "入口は最後の1行" || fail "入口が最後の1行でない"

echo "結果: OK $ok / NG $ng"
[ "$ng" = 0 ]
