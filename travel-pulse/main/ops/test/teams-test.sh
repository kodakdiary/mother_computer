#!/usr/bin/env bash
# ops/teams.sh の検査（AWS を使わない・0円）。偽物の terraform・aws で、止まるべきところで止まるかを確かめる
#   bash ops/test/teams-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=${TP_OPS_SRC:-"$HERE/../teams.sh"}   # 変異の試験では壊した写しを渡す
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
ok=0; ng=0
pass() { echo "OK  $1"; ok=$((ok+1)); }
fail() { echo "NG  $1"; ng=$((ng+1)); }

# 本物の repo を触らないよう、仮の repo（infra/master・infra/teams/team1〜6）に道具を写して動かす
mkdir -p "$W/repo/ops/lib" "$W/repo/infra/master" "$W/fake"
for n in 1 2 3 4 5 6; do mkdir -p "$W/repo/infra/teams/team$n"; done
# state の置き場（backend の bucket）は本物の versions.tf を写す（対応表の ops 行と照らし合わせる）
cp "$HERE/../../infra/master/versions.tf" "$W/repo/infra/master/"
for n in 1 2 3 4 5 6; do cp "$HERE/../../infra/teams/team$n/versions.tf" "$W/repo/infra/teams/team$n/"; done
cp "$SRC" "$W/repo/ops/teams.sh"; chmod +x "$W/repo/ops/teams.sh"   # Linux（CI）では写すと実行できない形になる（12/5 CI で Permission denied）
# 環境とアカウントの対応表と、それを読む部品（docs/plan-accounts.md P1）
cp "$HERE/../lib/envmap.sh" "$W/repo/ops/lib/envmap.sh"
cp "$HERE/../lib/pwrule.sh" "$W/repo/ops/lib/pwrule.sh"
cp "$HERE/../lib/running.sh" "$W/repo/ops/lib/running.sh"   # 今動いている版の読み方（仕掛けだけの計画。X12）
cp "$HERE/../lib/check-fault-images.cjs" "$W/repo/ops/lib/check-fault-images.cjs"   # 仕掛けだけの計画の版の検査（コンテナの名前で見る。12/11 夜）
cp "$HERE/../lib/check-fault-plan.cjs" "$W/repo/ops/lib/check-fault-plan.cjs"   # 障害を入れる計画の許可リスト照合（手順4b。12/12 GPT 3回目）
cp "$HERE/../lib/secure-plan-dir.ps1" "$W/repo/ops/lib/secure-plan-dir.ps1"
. "$HERE/single-envs.sh"; single_envs "$HERE/../envs.conf" > "$W/envs.conf.orig"; cp "$W/envs.conf.orig" "$W/repo/ops/envs.conf"
test_confirmed > "$W/confirmed.conf"; export TP_ACCT_CONFIRMED="$W/confirmed.conf"   # 確認済みの一覧（検査用。12/7）
CONF="$W/repo/ops/envs.conf"
T="$W/repo/ops/teams.sh"
F="$W/fake"
export TP_OPS_OUT="$W/out" FAKE="$F" GONE_WAIT_SEC=0

# ---- 偽物の terraform：計画の文字は $FAKE/plan-<環境>.txt、終了コードは $FAKE/rc-<環境> ----
cat >"$F/terraform" <<'EOF'
#!/usr/bin/env bash
e=$(basename "$PWD")
fixture_path() {
  [ -f "$1" ] || return 0
  if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s\n' "$1"; fi
}
# どの認証で呼ばれたか（state 側の AWS_PROFILE｜資源のプロファイル｜配備先｜アプリの置き場）を残す（P2）
echo "$1 [${AWS_PROFILE:--}|${TF_VAR_aws_profile:-}|${TF_VAR_account_id:-}|${TF_VAR_registry_account_id:-}] $e ${*:2}" >>"$FAKE/tf-env.log"
case "$1" in
  init) exit 0 ;;
  plan)
    # 本物の terraform.exe（Windows 版）と同じく、Git Bash の /c/... のパスには書けない（12/1 に本物で失敗した）
    for a in "$@"; do case "$a" in -out=/*) command -v cygpath >/dev/null && { echo "Error: Failed to write plan file"; exit 1; } ;; esac; done
    # 計画のファイルは毎回中身が違う（作り直すと番号が変わる）
    for a in "$@"; do case "$a" in -out=*) echo "plan $* $RANDOM$RANDOM" >"${a#-out=}" ;; esac; done
    echo "$*" >>"$FAKE/tf-args.log"
    echo "$e faults=${TF_VAR_faults:-} helper=${TF_VAR_fault_helper_tag:-}" >>"$FAKE/tf-faults.log"
    echo "$e watch=${TF_VAR_watch:-}" >>"$FAKE/tf-watch.log"
    cat "$FAKE/plan-$e.txt" 2>/dev/null
    exit "$(cat "$FAKE/rc-$e" 2>/dev/null || echo 0)" ;;
  show)
    # 最後の引数は保存済み Plan。シナリオが明示的に与えた JSON だけを返す。
    [ "${2-}" = -json ] && [ -f "${!#}" ] && [ -f "$FAKE/planjson-$e.json" ] \
      || { echo "Error: Failed to read plan" >&2; exit 1; }
    cat "$FAKE/planjson-$e.json" ;;
  apply)
    echo "apply $e $*" >>"$FAKE/tf-apply.log"
    # 反映の最中に、同じ計画をもう一度反映できる形で残っていないか
    [ -f "$TP_OPS_OUT/$e/plan.bin" ] && echo "$e" >>"$FAKE/still.log"
    case "${!#}" in /*) command -v cygpath >/dev/null && { echo "Error: Failed to load plan file"; exit 1; } ;; esac
    [ -f "$FAKE/applyfail-$e" ] && { echo "Error: boom"; exit 1; }
    [ -f "$FAKE/applykill-$e" ] && kill -9 $PPID   # 途中で止まった（セッションが切れた）ことを真似る
    echo "Apply complete! Resources: 1 added, 0 changed, 0 destroyed."; exit 0 ;;
  state)
    [ -f "$FAKE/statefail-$e" ] && { echo "Error: Failed to load state" >&2; exit 1; }
    n=$(cat "$FAKE/state-$e" 2>/dev/null || echo 0)
    [ "$n" -gt 0 ] && echo "module.env.aws_cognito_user_pool.this"
    for i in $(seq 2 "$n"); do echo "res.$i"; done ;;
  output)
    # -json：state の出力をまとめて（$FAKE/out-<名前>-<環境> があるものだけ）。outfail-<環境> なら state を読めない（12/10 レビュー⑫）
    if [ "${2-}" = -json ]; then
      [ -f "$FAKE/outfail-$e" ] && { echo "Error: Failed to load state: AccessDenied" >&2; exit 1; }
      fj=""; fh=""; wj=""; [ -f "$FAKE/out-faults_json-$e" ] && fj=$(cat "$FAKE/out-faults_json-$e"); [ -f "$FAKE/out-fault_helper_tag-$e" ] && fh=$(cat "$FAKE/out-fault_helper_tag-$e")
      [ -f "$FAKE/out-watch_json-$e" ] && wj=$(cat "$FAKE/out-watch_json-$e")
      faults_summary=$(fixture_path "$FAKE/out-faults_summary-$e")
      watch_summary=$(fixture_path "$FAKE/out-watch_summary-$e")
      node -e 'const [fj,fh,hj,hh,wj,hw]=process.argv.slice(1),o={url:{value:"http://x"}};if(hj==="1")o.faults_json={value:fj};if(hh==="1")o.fault_helper_tag={value:fh};if(hw==="1")o.watch_json={value:wj};for(const [k,f] of [["faults_summary",process.argv[7]],["watch_summary",process.argv[8]]])if(f)o[k]={value:require("fs").readFileSync(f,"utf8").trim()};console.log(JSON.stringify(o))' \
        "$fj" "$fh" "$([ -f "$FAKE/out-faults_json-$e" ] && echo 1)" "$([ -f "$FAKE/out-fault_helper_tag-$e" ] && echo 1)" \
        "$wj" "$([ -f "$FAKE/out-watch_json-$e" ] && echo 1)" "$faults_summary" "$watch_summary"
      exit 0
    fi
    case "${3-}" in url) echo "http://tp-$e-1.ap-northeast-1.elb.amazonaws.com" ;; user_pool_id) echo "ap-northeast-1_$e" ;;
      faults_json|fault_helper_tag|watch_json) [ -f "$FAKE/out-$3-$e" ] || exit 1; cat "$FAKE/out-$3-$e" ;; esac ;;
esac
EOF
# ---- 偽物の aws：呼ばれた引数を記録。$FAKE/left の行（引数の一部）に当たれば消え残りを返す ----
#   $FAKE/awsfail があれば sts 以外は失敗（ログイン切れ・権限なしを真似る）。$FAKE/lockerr なら鍵の確認だけ通信の失敗
cat >"$F/aws" <<'EOF'
#!/usr/bin/env bash
echo "[${AWS_PROFILE:--}] $*" >>"$FAKE/aws.log"   # どのプロファイル（＝どのアカウント）で呼ばれたかも残す
if [ -f "$FAKE/awsfail" ] && [ "$1" != sts ]; then echo "An error occurred (ExpiredTokenException): The security token included in the request is expired" >&2; exit 254; fi
case "$1 $2" in
  # プロファイルごとに違うアカウントを返せる（$FAKE/account-<プロファイル>）。本物の Windows の aws と同じく行末に \r を付ける
  "sts get-caller-identity")
    if [ -n "${AWS_PROFILE:-}" ] && [ -f "$FAKE/account-$AWS_PROFILE" ]; then a=$(cat "$FAKE/account-$AWS_PROFILE"); else a=$(cat "$FAKE/account" 2>/dev/null || echo 481116707014); fi
    printf '%s\r\n' "$a" ;;
  "account get-account-information") printf 'mc-techcon-2026-%s\r\n' "${AWS_PROFILE#tp-}" ;;   # アカウント名（プロファイル tp-<名前> の名前。12/7 envmap_check が見る）
  "s3api head-object")
    [ -f "$FAKE/lockerr" ] && { echo "Could not connect to the endpoint URL" >&2; exit 255; }
    for a in "$@"; do case "$a" in master/*) k=master;; teams-acct/*) k=${a#teams-acct/}; k=acct-${k%%/*};; teams/*) k=${a#teams/}; k=${k%%/*};; esac; done
    [ -f "$FAKE/lock-$k" ] && { echo "2026-12-01T05:38:18+00:00"; exit 0; }
    echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 254 ;;
  "ecr describe-images") [ -f "$FAKE/notag" ] && exit 254; [ -f "$FAKE/notag-watch" ] && [[ "$*" == *travel-pulse/watch* ]] && exit 254; echo tag ;;
  "cognito-idp admin-get-user") exit 254 ;;
  "rds describe-db-instances")
    # パスワードの置き場を聞かれたときだけ答える（消え残りの確認の問い合わせは下の * で扱う）
    case "$*" in *MasterUserSecret*) ;; *) if [ -f "$FAKE/left" ] && grep -qF -f "$FAKE/left" <<<"$*"; then echo "leftover-1"; else echo ""; fi; exit 0 ;; esac
    # 本物と同じく、名前が tp-<環境>-db でなければ「無い」（名前の書き間違いを見逃さない）
    id=""; prev=""; for a in "$@"; do [ "$prev" = --db-instance-identifier ] && id=$a; prev=$a; done
    if [ -f "$FAKE/nodb" ] || ! [[ "$id" =~ ^tp-(master|team[1-6])-db$ ]]; then echo "An error occurred (DBInstanceNotFound) when calling the DescribeDBInstances operation: DBInstance $id not found" >&2; exit 254; fi
    echo "arn:aws:secretsmanager:ap-northeast-1:481116707014:secret:rds!db-$id" ;;
  "secretsmanager cancel-rotate-secret")
    [ -f "$FAKE/cancelfail" ] && { echo "AccessDenied" >&2; exit 254; }
    for a in "$@"; do case "$a" in *secret:rds!db-*) touch "$FAKE/canceled-${a##*rds!db-}" ;; esac; done; echo '{}' ;;
  "secretsmanager describe-secret")
    # 自動変更の有無を聞かれたときだけ答える（問い合わせの書き間違いで None になるのを真似る）
    case "$*" in *RotationEnabled*) ;; *) echo None; exit 0 ;; esac
    s=""; for a in "$@"; do case "$a" in *secret:rds!db-*) s=${a##*rds!db-} ;; esac; done
    if [ -f "$FAKE/rotnone" ]; then echo None; elif [ -f "$FAKE/rotstuck" ]; then echo True; elif [ -n "$s" ] && [ -f "$FAKE/canceled-$s" ]; then echo False; else echo True; fi ;;
  "cognito-idp admin-delete-user") exit 0 ;;
  # 今動いている版（X12）：$FAKE/td-<環境>-<サービス> にタスク定義の ARN、$FAKE/img-<タスク定義の名前> にイメージ。無ければ今までどおり空
  "ecs describe-services")
    c=""; s=""; p=""; for a in "$@"; do [ "$p" = --cluster ] && c=${a#tp-}; [ "$p" = --services ] && s=$a; p=$a; done
    if [ -f "$FAKE/ecs-error" ]; then cat "$FAKE/ecs-error" >&2; exit 254; fi
    if [[ "$*" == *'failures[0].reason'* ]]; then
      if [ -f "$FAKE/td-$c-$s" ]; then printf '%s\tNone\r\n' "$(cat "$FAKE/td-$c-$s")"; else printf 'None\tMISSING\r\n'; fi
    elif [ -f "$FAKE/td-$c-$s" ]; then
      printf '%s\r\n' "$(cat "$FAKE/td-$c-$s")"
    else
      echo None
    fi ;;
  "ecs describe-task-definition")
    td=""; p=""; for a in "$@"; do [ "$p" = --task-definition ] && td=$a; p=$a; done
    k=${td##*/}; k=${k//:/_}
    if [ -f "$FAKE/img-$k" ]; then printf '%s\r\n' "$(cat "$FAKE/img-$k")"; else echo ""; fi ;;
  "cognito-idp admin-create-user"|"cognito-idp admin-add-user-to-group") exit 0 ;;
  *) if [ -f "$FAKE/left" ] && grep -qF -f "$FAKE/left" <<<"$*"; then echo "leftover-1"; else echo ""; fi ;;
esac
EOF
chmod +x "$F/terraform" "$F/aws"
export TF="$F/terraform" AWS="$F/aws"

clean_plan() { # 環境名・作る数
  cat >"$F/plan-$1.txt" <<EOF
  # module.env.aws_vpc.this will be created
      + tags = { "Name" = "tp-$1", "Stack" = "$1" }
      + image = "481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api:a182317"
Plan: $2 to add, 0 to change, 0 to destroy.
EOF
  empty_plan_json "$1"
}
empty_plan_json() {
  printf '%s\n' '{"format_version":"1.2","resource_changes":[]}' >"$F/planjson-$1.json"
}
reset() {
  rm -rf "$W/out" "$F"/plan-* "$F"/rc-* "$F"/state-* "$F"/statefail-* "$F"/applyfail-* "$F"/applykill-* \
    "$F"/lock-* "$F/lockerr" "$F/awsfail" "$F/left" "$F/notag" "$F/notag-watch" "$F/account" "$F/nodb" "$F/cancelfail" \
    "$F"/canceled-* "$F/rotstuck" "$F/rotnone" "$F"/account-* "$F"/out-* "$F"/outfail-* "$F"/td-* "$F"/img-* \
    "$F"/planjson-* "$F"/json-* "$F/ecs-error" "$F"/*.log
  cp "$W/envs.conf.orig" "$CONF"
  find "$W/repo/infra" -name errored.tfstate -delete
}
run() { "$T" "$@" >"$W/o.txt" 2>&1; echo $?; }
has() { grep -q -- "$1" "$W/o.txt"; }
# 表に出た計画の番号を「環境=番号」で並べる（藤原さんに見せた番号で apply する）
ids() { local s="" e; for e in "$@"; do s+=" $e=$(sed -n 's/^id=//p' "$W/out/$e/plan.meta" 2>/dev/null)"; done; echo $s; }
P="--tag a182317 --ip 1.2.3.4/32"

echo "== 引数"
reset
[ "$(run apply all)" = 2 ] && pass "apply all は受け付けない" || fail "apply all が通った"
[ "$(run apply)" = 2 ] && pass "apply で環境なしは止まる" || fail "apply 環境なしが通った"
[ "$(run apply team1)" = 2 ] && has '計画の番号が無い' && pass "apply は計画の番号なしでは止まる" || fail "番号なしで apply が進んだ"
[ "$(run plan team9 $P)" = 2 ] && has '知らない環境' && pass "知らない環境で止まる" || fail "知らない環境が通った"
[ "$(run plan team1 team1 $P)" = 2 ] && pass "同じ環境2回で止まる" || fail "同じ環境2回が通った"
[ "$(run plan team1 --tag 'x;rm' --ip 1.2.3.4/32)" = 2 ] && pass "タグの形が違うと止まる" || fail "変なタグが通った"
[ "$(run plan team1 --tag a182317 --ip 1.2.3.4)" = 2 ] && pass "IP が /32 でないと止まる" || fail "IP の形が違うのに通った"
[ "$(run plan team1 --tag a182317 --ip 1.2.3.4/32,x)" = 2 ] && pass "並べた IP の1つが違う形でも止まる" || fail "並べた IP の形を見逃した"
[ "$(run admin-add 'Bad User' team1)" = 2 ] && pass "ユーザー名の形が違うと止まる" || fail "変なユーザー名が通った"

echo "== ログイン・鍵"
reset; echo 999999999999 >"$F/account"
[ "$(run plan team1 $P)" = 2 ] && has 'アカウントが違う' && pass "別のアカウントなら止まる" || fail "別のアカウントで進んだ"
reset; touch "$F/notag"
[ "$(run plan team1 $P)" = 2 ] && has 'タグ a182317 が無い' && pass "イメージ置き場に無いタグで止まる" || fail "無いタグで進んだ"
reset; clean_plan team1 62; touch "$F/lockerr"
[ "$(run plan team1 $P)" = 1 ] && has '鍵を確かめられない' && pass "鍵の確認が失敗したら計画しない（鍵なしと取り違えない）" || { fail "鍵の確認の失敗を鍵なしにした"; cat "$W/o.txt"; }

echo "== plan の検査"
reset; clean_plan team1 62; clean_plan team2 62
[ "$(run plan team1 team2 $P)" = 0 ] && has '| team1 | 62 | 0 | 0 | 0 | 0 | 0 | OK' && pass "きれいな計画は OK" || { fail "きれいな計画が OK にならない"; cat "$W/o.txt"; }
[ -f "$W/out/team1/plan.bin" ] && [ -f "$W/out/team2/plan.meta" ] && pass "計画と覚え書きが保存される" || fail "計画が保存されない"
[ -s "$W/out/team1/plan.json" ] && [ -s "$W/out/team2/plan.json" ] && pass "通常の計画も JSON を保存する" || fail "通常の計画の JSON がない"
has "apply $(ids team1 team2)" && pass "表の番号つきの apply を案内する" || fail "案内の番号が計画と違う"
grep -q 'allowed_cidrs=\["1.2.3.4/32"\]' "$F/tf-args.log" && grep -q 'image_tag=a182317' "$F/tf-args.log" && pass "IP とタグが両方のチームに渡る" || fail "変数が渡っていない"
[ "$(grep -c 'image_tag=a182317' "$F/tf-args.log")" = 2 ] && pass "並列でも2チームとも計画した" || fail "片方のチームが計画されていない"
reset; clean_plan team1 62
[ "$(run plan team1 --tag a182317 --ip 1.2.3.4/32,5.6.7.8/32)" = 0 ] && grep -q 'allowed_cidrs=\["1.2.3.4/32","5.6.7.8/32"\]' "$F/tf-args.log" && pass "送信元を複数渡せる" || fail "複数の送信元が渡らない"
reset; clean_plan team1 62; clean_plan team2 62; echo '      + tags = { "Name" = "tp-team1" }' >>"$F/plan-team2.txt"
[ "$(run plan team1 team2 $P)" = 1 ] && has '| team2 .* NG .*他の環境の名前' && pass "他チームの名前が混ざると NG" || { fail "他チーム名を見逃した"; cat "$W/o.txt"; }
[ ! -f "$W/out/team2/plan.bin" ] && [ -f "$W/out/team1/plan.bin" ] && pass "NG の計画だけ消える" || fail "NG の計画が残った"
reset; clean_plan team2 62; echo '      + tags_all = { "Stack" = "team1" }' >>"$F/plan-team2.txt"
[ "$(run plan team2 $P)" = 1 ] && has '他の環境の名前' && pass "他チームの Stack タグだけが混ざっても NG" || fail "他チームの Stack タグを見逃した"
reset; clean_plan team6 62
[ "$(run plan team6 $P)" = 0 ] && has '| team6 | 62 .* OK' && pass "team6 を計画できる" || { fail "team6 を受け付けない"; cat "$W/o.txt"; }
reset; clean_plan team1 62; echo '      + tags = { "Name" = "tp-team6" }' >>"$F/plan-team1.txt"
[ "$(run plan team1 $P)" = 1 ] && has '他の環境の名前' && pass "team6 の名前が混ざっても NG" || fail "team6 の名前を見逃した"
reset; run status all >/dev/null; has '| team6 |' && has '| master |' && pass "status all に team6 まで出る" || fail "status all に team6 が無い"
reset; clean_plan team1 62; sed -i '1i\  # module.env.aws_nat_gateway.this[0] will be created' "$F/plan-team1.txt"
[ "$(run plan team1 $P)" = 1 ] && has 'NAT を作る' && pass "NAT を作る計画は NG" || fail "NAT を見逃した"
for r in "aws_db_instance.this must be replaced" "aws_elasticache_replication_group.this will be destroyed" "aws_cognito_user_pool.this must be replaced" "aws_sqs_queue.events will be destroyed"; do
  reset; clean_plan team1 3; sed -i "1i\\  # module.env.$r" "$F/plan-team1.txt"; sed -i 's/0 to destroy/1 to destroy/' "$F/plan-team1.txt"
  [ "$(run plan team1 $P)" = 1 ] && has 'データが消える' && [ ! -f "$W/out/team1/plan.bin" ] && pass "データが消える計画は NG（${r%% *}）" || { fail "データが消える計画を見逃した（$r）"; cat "$W/o.txt"; }
done
for r in "aws_cloudfront_distribution.edge[0] will be destroyed" "aws_cloudfront_key_value_store.edge[0] must be replaced"; do
  reset; clean_plan team1 3; sed -i "1i\  # module.env.$r" "$F/plan-team1.txt"; sed -i 's/0 to destroy/1 to destroy/' "$F/plan-team1.txt"
  [ "$(run plan team1 $P)" = 1 ] && has '入口のパスワードを外す' && [ ! -f "$W/out/team1/plan.bin" ] && pass "入口のパスワード（edge_auth）を外す・作り直す計画は NG（${r%% *}）" || { fail "入口のパスワードを外す計画を見逃した（$r）"; cat "$W/o.txt"; }
done
reset; clean_plan team1 3; sed -i '1i\  # module.env.aws_cloudfront_distribution.edge[0] will be updated in-place' "$F/plan-team1.txt"
[ "$(run plan team1 $P)" = 0 ] && ! has '入口のパスワードを外す' && pass "入口の CloudFront の更新だけなら NG にしない" || { fail "CloudFront の更新を NG にした"; cat "$W/o.txt"; }
reset; clean_plan team1 1; sed -i '1i\  # module.env.aws_vpc_security_group_ingress_rule.alb_http["9.9.9.9/32"] will be destroyed' "$F/plan-team1.txt"; sed -i 's/0 to destroy/1 to destroy/' "$F/plan-team1.txt"
[ "$(run plan team1 $P)" = 0 ] && has '要確認 .*送信元から外れる IP（9.9.9.9/32）' && pass "送信元から外れる IP を理由に出す" || { fail "外れる IP を見逃した"; cat "$W/o.txt"; }
reset; clean_plan team1 1; printf 'Changes to Outputs:\n  + edge_url = ""\n' >"$F/plan-team1.txt"
[ "$(run plan team1 $P)" = 0 ] && has '| team1 | 0 | 0 | 0 ' && pass "出力だけ変わる計画（Plan: の行が無い）は 0/0/0 で読む" || { fail "出力だけの計画を読めない"; cat "$W/o.txt"; }
reset; clean_plan team1 62; echo 1 >"$F/rc-team1"
[ "$(run plan team1 $P)" = 1 ] && has '計画を作れない' && pass "計画の失敗は NG" || fail "計画の失敗を見逃した"
reset; clean_plan team1 3; sed -i 's/0 to destroy/2 to destroy/' "$F/plan-team1.txt"
[ "$(run plan team1 $P)" = 0 ] && has '要確認 | 消す・置き換え' && pass "消すを含む更新は要確認" || fail "消すを含む更新が OK になった"
reset; clean_plan team1 62; sed -i 's/api:a182317/api:06a6f2f/' "$F/plan-team1.txt"
[ "$(run plan team1 $P)" = 0 ] && has 'タグ a182317 が計画に見えない' && pass "指定のタグが計画に無いと要確認" || fail "タグ違いを見逃した"
# 参加者の版（p-teamN-…。ops/participant-deploy.sh。12/8）はそのチームにだけ入れる
reset; clean_plan team6 62; sed -i 's/api:a182317/api:p-team6-abc1234/' "$F/plan-team6.txt"
[ "$(run plan team6 --tag p-team6-abc1234 --ip 1.2.3.4/32)" = 0 ] && has '| team6 | 62 .* OK' && pass "参加者の版のタグ（p-team6-…）を team6 に計画できる" || { fail "参加者の版のタグを受け付けない"; cat "$W/o.txt"; }
reset; clean_plan team3 62
[ "$(run plan team3 --tag p-team6-abc1234 --ip 1.2.3.4/32)" = 2 ] && has 'team6 専用' && [ ! -f "$F/tf-args.log" ] && pass "参加者の版を別のチームには計画しない" || { fail "参加者の版を別のチームに計画した"; cat "$W/o.txt"; }
[ "$(run plan team6 team3 --tag p-team6-abc1234 --ip 1.2.3.4/32)" = 2 ] && has 'team6 専用' && pass "参加者の版を並べた別のチームにも計画しない" || fail "並べた別のチームに参加者の版を計画した"
[ "$(run plan team6 --tag p-teamx-abc1234 --ip 1.2.3.4/32)" = 2 ] && pass "参加者の版のタグの形が違えば止まる" || fail "変な参加者のタグが通った"
# ECS のサービスが Terraform の外の版に向いていて、計画が Terraform の版へ戻す（参加者の自動反映を戻す）
reset; empty_plan_json team6; printf '  ~ resource "aws_ecs_service" "api" {\n      ~ task_definition                    = "arn:aws:ecs:ap-northeast-1:496744632741:task-definition/tp-team6-api:5" -> "arn:aws:ecs:ap-northeast-1:496744632741:task-definition/tp-team6-api:1"\n      + image = "x/travel-pulse/api:a182317"\nPlan: 0 to add, 1 to change, 0 to destroy.\n' >"$F/plan-team6.txt"
[ "$(run plan team6 $P)" = 0 ] && has '要確認 .*ECS の版を Terraform の版へ戻す（今 tp-team6-api:5' && pass "参加者の自動反映の版を戻す計画は要確認" || { fail "自動反映の版を戻す計画を見逃した"; cat "$W/o.txt"; }
reset; empty_plan_json team6; printf '  ~ resource "aws_ecs_service" "api" {\n      ~ task_definition                    = "arn:aws:ecs:ap-northeast-1:496744632741:task-definition/tp-team6-api:1" -> (known after apply)\n      + image = "x/travel-pulse/api:a182317"\nPlan: 3 to add, 3 to change, 3 to destroy.\n' >"$F/plan-team6.txt"
[ "$(run plan team6 $P)" = 0 ] && ! has 'Terraform の版へ戻す' && pass "ふつうの版の入れ替えは戻すと言わない" || { fail "ふつうの版の入れ替えを戻すと誤った"; cat "$W/o.txt"; }
reset; empty_plan_json team3; printf 'Plan: 0 to add, 0 to change, 62 to destroy.\n  # module.env.aws_db_instance.this will be destroyed\n' >"$F/plan-team3.txt"
[ "$(run plan-destroy team3 --ip 1.2.3.4/32)" = 0 ] && has '| team3 | 0 | 0 | 62 .* OK' && pass "消す計画は OK（DB を消すのは消す計画なら当然）" || { fail "消す計画が OK にならない"; cat "$W/o.txt"; }
grep -q -- '-destroy' "$F/tf-args.log" && pass "消す計画は -destroy で作る" || fail "-destroy が付いていない"
reset; empty_plan_json team3; printf 'Plan: 1 to add, 0 to change, 62 to destroy.\n' >"$F/plan-team3.txt"
[ "$(run plan-destroy team3 --ip 1.2.3.4/32)" = 1 ] && has '消す計画なのに作る' && pass "消す計画に作るがあれば NG" || fail "消す計画の作るを見逃した"
# 課題の仕掛け（faults。infra/modules/app-env/faults.tf・12/9）
reset; clean_plan team6 62; printf '{"cpu_steal":80}' >"$F/out-faults_json-team6"; printf 'a9a4445' >"$F/out-fault_helper_tag-team6"
[ "$(run plan team6 $P)" = 0 ] && grep -q 'team6 faults={"cpu_steal":80} helper=a9a4445' "$F/tf-faults.log" && pass "TF_VAR_faults を指定しなければ、今の仕掛け（state）を引き継いで計画する（付け忘れで外さない）" || { fail "今の仕掛けを引き継がない"; cat "$F/tf-faults.log"; }
reset; clean_plan team6 62; printf '{"cpu_steal":80}' >"$F/out-faults_json-team6"
[ "$(TF_VAR_faults='{}' run plan team6 $P)" = 0 ] && grep -q 'team6 faults={} ' "$F/tf-faults.log" && pass "TF_VAR_faults を指定すれば、その値で計画する（外すときは {} を明示）" || { fail "指定した仕掛けを使わない"; cat "$F/tf-faults.log"; }
# 12/10 GPT のレビュー⑫：「初めて・出力の無い前の state」は既定（off）で計画してよいが、「state を読めない」は止める（黙って仕掛けを外さない）
reset; clean_plan team6 62
[ "$(run plan team6 $P)" = 0 ] && grep -q 'team6 faults= helper=' "$F/tf-faults.log" && pass "初めて（state に仕掛けの出力が無い）なら既定（off）で計画する" || { fail "出力の無い state で計画しない"; cat "$W/o.txt"; }
reset; clean_plan team6 62; printf '{"cpu_steal":80}' >"$F/out-faults_json-team6"; touch "$F/outfail-team6"
[ "$(run plan team6 $P)" = 1 ] && has '| team6 .* NG' && grep -q '仕掛けの設定（state の出力 faults_json）を読めない' "$W/out/team6/plan.txt" && ! grep -q '^team6 ' "$F/tf-faults.log" 2>/dev/null && [ ! -f "$W/out/team6/plan.bin" ] \
  && pass "state の出力を読めなければ、既定（off）で計画せずに NG（仕掛けが黙って外れない）" || { fail "読めない state で既定の計画を作った"; cat "$W/o.txt"; cat "$F/tf-faults.log" 2>/dev/null; }
reset; clean_plan team6 62; touch "$F/outfail-team6"
[ "$(TF_VAR_watch='{}' TF_VAR_faults='{}' TF_VAR_fault_helper_tag=a9a4445 run plan team6 $P)" = 0 ] && grep -q 'team6 faults={} helper=a9a4445' "$F/tf-faults.log" \
  && pass "両方を明示すれば state の出力を読まずに計画できる（外すときは {} を明示。見張りも TF_VAR_watch で明示）" || { fail "明示しても state を読みに行って止まった"; cat "$W/o.txt"; }
reset; clean_plan team6 62; touch "$F/outfail-team6"
[ "$(TF_VAR_watch='{}' TF_VAR_faults='{}' run plan team6 $P)" = 0 ] && grep -q 'team6 faults={} helper=$' "$F/tf-faults.log" \
  && pass "仕掛けを明示していれば、版（fault_helper_tag）を読めなくても計画できる（要る組み合わせは faults.tf の検査が止める）" || { fail "仕掛けを明示したのに state を読めずに止まった"; cat "$W/o.txt"; }
reset; clean_plan team6 62
[ "$(TF_VAR_faults='{"cpu_stael":80}' run plan team6 $P)" = 2 ] && has '知らない項目' && [ ! -f "$F/tf-args.log" ] && pass "仕掛けの項目名の打ち間違いは計画の前に止める（Terraform は黙って捨てる）" || { fail "打ち間違いを止めない"; cat "$W/o.txt"; }
[ "$(TF_VAR_faults='not json' run plan team6 $P)" = 2 ] && pass "読めない仕掛けの設定は止める" || fail "読めない仕掛けの設定が通った"
reset; clean_plan team6 62; printf 'Changes to Outputs:\n  ~ faults_summary = "" -> "api_cpu=80%%,helper=a9a4445"\n' >>"$F/plan-team6.txt"
[ "$(run plan team6 $P)" = 0 ] && has '要確認 .*課題の仕掛けが変わる' && pass "課題の仕掛けが変わる計画は要確認（理由に前後を出す）" || { fail "仕掛けの変化を見逃した"; cat "$W/o.txt"; }
reset; clean_plan team6 62; printf 'Changes to Outputs:\n  + faults_summary = ""\n' >>"$F/plan-team6.txt"
[ "$(run plan team6 $P)" = 0 ] && ! has '課題の仕掛けが変わる' && pass "初めて出力が付くだけ（off のまま）なら仕掛けの変化と言わない" || { fail "off のままを変化と誤った"; cat "$W/o.txt"; }
# 運営の見張り（watch。infra/modules/app-env/watch.tf・docs/watch.md・12/10）
WJ='{"on":true,"tag":"a9a4445","start":"2026-12-14T09:00:00+09:00","end":"2026-12-18T12:00:00+09:00","thresholds":{}}'
reset; clean_plan team6 62; printf '%s' "$WJ" >"$F/out-watch_json-team6"
[ "$(run plan team6 $P)" = 0 ] && grep -qF "team6 watch=$WJ" "$F/tf-watch.log" && pass "TF_VAR_watch を指定しなければ、今の見張り（state）を引き継いで計画する（版の入れ替えで黙って止めない）" || { fail "今の見張りを引き継がない"; cat "$F/tf-watch.log"; }
reset; clean_plan team6 62; printf '%s' "$WJ" >"$F/out-watch_json-team6"
[ "$(TF_VAR_watch='{}' run plan team6 $P)" = 0 ] && grep -q 'team6 watch={}$' "$F/tf-watch.log" && pass "TF_VAR_watch を指定すれば、その値で計画する（止めるときは {} を明示）" || { fail "指定した見張りの設定を使わない"; cat "$F/tf-watch.log"; }
reset; clean_plan team6 62
[ "$(TF_VAR_watch='{"on":true,"strat":"x"}' run plan team6 $P)" = 2 ] && has '知らない項目' && [ ! -f "$F/tf-args.log" ] && pass "見張りの項目名の打ち間違いは計画の前に止める" || { fail "見張りの打ち間違いを止めない"; cat "$W/o.txt"; }
[ "$(TF_VAR_watch='{"thresholds":{"slowP95":3}}' run plan team6 $P)" = 2 ] && has '知らない閾値' && pass "閾値の項目名の打ち間違いも止める" || { fail "閾値の打ち間違いを止めない"; cat "$W/o.txt"; }
reset; clean_plan team6 62
[ "$(TF_VAR_watch='{"on":true,"tag":"a9a4445","start":"2026-12-14T09:00:00+09:00","end":"2026-12-18T12:00:00+09:00","writes":true}' run plan team6 $P)" = 0 ] && grep -q 'team6 watch=.*"writes":true' "$F/tf-watch.log" \
  && pass "書き込み（writes）は知っている項目として通す" || { fail "writes を止めた"; cat "$W/o.txt"; }
reset; clean_plan team6 62; touch "$F/outfail-team6"
[ "$(TF_VAR_faults='{}' run plan team6 $P)" = 1 ] && grep -q '見張りの設定（state の出力 watch_json）を読めない' "$W/out/team6/plan.txt" && ! grep -q '^team6 ' "$F/tf-watch.log" 2>/dev/null && [ ! -f "$W/out/team6/plan.bin" ] \
  && pass "見張りの設定を state から読めなければ、既定（off）で計画せずに NG（見張りが黙って外れない）" || { fail "読めない state で見張りを外す計画を作った"; cat "$W/o.txt"; }
reset; clean_plan team6 62; printf '%s' "$WJ" >"$F/out-watch_json-team6"; touch "$F/notag-watch"
[ "$(run plan team6 $P)" = 1 ] && grep -q '見張りのイメージ置き場（travel-pulse/watch）にタグ a9a4445 が無い' "$W/out/team6/plan.txt" && [ ! -f "$W/out/team6/plan.bin" ] \
  && pass "見張りが on なのにその版のイメージが無ければ NG" || { fail "見張りのイメージの無さを見逃した"; cat "$W/o.txt"; }
reset; clean_plan team6 62; printf 'Changes to Outputs:\n  ~ watch_summary = "" -> "on,2026-12-14T09:00:00+09:00~2026-12-18T12:00:00+09:00,tag=a9a4445"\n' >>"$F/plan-team6.txt"
[ "$(run plan team6 $P)" = 0 ] && has '要確認 .*運営の見張りが変わる' && pass "見張りが変わる計画は要確認" || { fail "見張りの変化を見逃した"; cat "$W/o.txt"; }
reset; clean_plan team6 62; printf 'Changes to Outputs:\n  + watch_summary = ""\n' >>"$F/plan-team6.txt"
[ "$(run plan team6 $P)" = 0 ] && ! has '運営の見張りが変わる' && pass "初めて出力が付くだけ（off のまま）なら見張りの変化と言わない" || { fail "off のままを変化と誤った（見張り）"; cat "$W/o.txt"; }
reset; printf 'garbage\n' >"$F/plan-team1.txt"
[ "$(run plan team1 $P)" = 1 ] && has '件数が読めない' && pass "読めない計画は NG" || fail "読めない計画が通った"

reset; clean_plan team1 1; mkdir -p "$W/out/team1"; cp "$F/planjson-team1.json" "$W/out/team1/plan.json"; rm "$F/planjson-team1.json"
[ "$(run plan team1 $P)" = 1 ] && has '計画の中身（JSON）を読めない' && [ ! -e "$W/out/team1/plan.json" ] && [ ! -e "$W/out/team1/plan.bin" ] \
  && pass "通常の計画で JSON の取得に失敗したら古い JSON は使えない" || { fail "JSON の取得に失敗した計画が通った"; cat "$W/o.txt"; }
reset; clean_plan team1 1; printf 'broken-fixture-value\n' >"$F/planjson-team1.json"
[ "$(run plan team1 $P)" = 1 ] && has '計画の中身（JSON）を読めない' && ! has 'broken-fixture-value' && [ ! -e "$W/out/team1/plan.json" ] \
  && pass "壊れた JSON は中身を出さず、反映対象にしない" || { fail "壊れた JSON の検査が違う"; cat "$W/o.txt"; }

# 仕掛けだけの計画（--fault-only。X12＝12/10 決定）：今動いている版を読んで固定・版が変わる計画は NG・反映の前に版が変わっていれば止まる
REG=481116707014.dkr.ecr.ap-northeast-1.amazonaws.com
running() { # 環境 タグ [web のタグ]
  local s; for s in api web worker; do echo "arn:aws:ecs:ap-northeast-1:481116707014:task-definition/tp-$1-$s:7" >"$F/td-$1-$s"; done
  echo "$REG/travel-pulse/api:$2" >"$F/img-tp-$1-api_7"; echo "$REG/travel-pulse/api:$2" >"$F/img-tp-$1-worker_7"; echo "$REG/travel-pulse/web:${3:-$2}" >"$F/img-tp-$1-web_7"
}
fault_plan() { # 環境 タグ
  printf '  # module.env.aws_ecs_task_definition.api must be replaced\n      ~ container_definitions = jsonencode(\n          image = "%s/travel-pulse/api:%s"\n      + image = "%s/travel-pulse/api:a9a4445"\n  ~ faults_summary = "" -> "cpu_steal=80"\nPlan: 1 to add, 0 to change, 1 to destroy.\n' "$REG" "$2" "$REG" >"$F/plan-$1.txt"
  plan_json "$1" "api=$2" "api=$2,agent=a9a4445"
}
# 計画の中身（terraform show -json）：api のタスク定義の前（state）と後（設定）のコンテナを「名前=タグ」のカンマ区切りで（前が空なら作る）。
# web は travel-pulse/web、ほかは travel-pulse/api。値に / を含めればイメージをそのまま使う
plan_json() { # 環境 前 後
  node -e '
    const [reg, b, a] = process.argv.slice(1);
    const defs = (s) => s === "" ? null : { container_definitions: JSON.stringify(s.split(",").map((x) => {
      const [name, t] = x.split("="); return { name, image: t.includes("/") ? t : `${reg}/travel-pulse/${name === "web" ? "web" : "api"}:${t}`, essential: true };
    })) };
    console.log(JSON.stringify({ format_version: "1.2", resource_changes: [{ address: "module.env.aws_ecs_task_definition.api", type: "aws_ecs_task_definition",
      change: { actions: b === "" ? ["create"] : ["delete", "create"], before: defs(b), after: defs(a), after_unknown: { arn: true } } }] }));' "$REG" "$2" "$3" >"$F/planjson-$1.json"
}
FO="--fault-only --ip 1.2.3.4/32"
reset; running team3 p-team3-abc1234; fault_plan team3 p-team3-abc1234
[ "$(TF_VAR_faults='{"cpu_steal":80}' TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FO)" = 0 ] && grep -q 'image_tag=p-team3-abc1234' "$F/tf-args.log" && grep -q '^tag=p-team3-abc1234$' "$W/out/team3/plan.meta" && grep -q '^fault_only=1$' "$W/out/team3/plan.meta" && has '| team3 .*要確認' \
  && pass "仕掛けだけの計画は、今動いている版（参加者の版 p-team3-…）を読んで固定する" || { fail "今の版を固定しない"; cat "$W/o.txt"; }
reset; running team3 abc1234
[ "$(run plan team3 --fault-only --tag abc1234 --ip 1.2.3.4/32)" = 2 ] && has 'には --tag を付けない' && [ ! -f "$F/tf-args.log" ] && pass "仕掛けだけの計画に --tag は付けられない" || { fail "--fault-only と --tag を一緒に受けた"; cat "$W/o.txt"; }
reset; running team3 abc1234 def5678
[ "$(run plan team3 $FO)" = 2 ] && has '版がそろっていない' && [ ! -f "$F/tf-args.log" ] && pass "api・web・worker の版がそろっていなければ計画しない" || { fail "版の混ざりを見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; echo "999999999999.dkr.ecr.ap-northeast-1.amazonaws.com/team3/api:abc1234" >"$F/img-tp-team3-api_7"; echo "999999999999.dkr.ecr.ap-northeast-1.amazonaws.com/team3/api:abc1234" >"$F/img-tp-team3-worker_7"; echo "999999999999.dkr.ecr.ap-northeast-1.amazonaws.com/team3/web:abc1234" >"$F/img-tp-team3-web_7"
[ "$(run plan team3 $FO)" = 2 ] && has '運営の置き場の外の版' && [ ! -f "$F/tf-args.log" ] && pass "参加者の自動反映の版（運営の置き場の外）で動いていれば計画しない" || { fail "置き場の外の版を見逃した"; cat "$W/o.txt"; }
reset
[ "$(run plan team3 $FO)" = 2 ] && has '今の版（api・web・worker のタスク定義とイメージ）を読めない' && pass "今の版を読めなければ計画しない" || { fail "今の版を読めないのに進んだ"; cat "$W/o.txt"; }
reset; running team3 abc1234; fault_plan team3 abc1234; plan_json team3 "api=abc1234" "api=0ad0000,agent=a9a4445"
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FO)" = 1 ] && has 'NG .*アプリの版が変わる.*api（計画後） 0ad0000' && [ ! -f "$W/out/team3/plan.bin" ] && pass "仕掛けだけの計画で、アプリのコンテナのイメージが変われば NG" || { fail "版が変わる計画を見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fault_plan team3 abc1234; plan_json team3 "api=abc1234" "api=abc1234,web=fff9999"
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FO)" = 1 ] && has 'アプリの版が変わる.*web（計画後） fff9999' && pass "固定した版でないアプリのイメージが計画に出たら NG" || { fail "別の版を見逃した"; cat "$W/o.txt"; }
# 12/11 夜 team6：同居コンテナ（proxy・agent）が足される・版が変わると、計画の文字には並び順の突き合わせで「~ image = 前 -> 後」が出る。
# それは仕掛けの版の変化でアプリの版ではない → コンテナの名前で見て OK にする（前は「アプリの版が変わる」で NG にしていた）
pair_line() { printf '                  ~ image            = "%s/travel-pulse/api:%s" -> "%s/travel-pulse/api:%s"\n' "$REG" "$2" "$REG" "$3" >>"$F/plan-$1.txt"; }
reset; running team6 86922bb; fault_plan team6 86922bb; pair_line team6 86922bb a9a4445; plan_json team6 "api=86922bb" "api=86922bb,proxy=a9a4445,agent=a9a4445"
[ "$(TF_VAR_faults='{"db_delay":30,"cache_delay":10,"cpu_steal":50,"worker_slow":50}' TF_VAR_fault_helper_tag=a9a4445 run plan team6 $FO)" = 0 ] && has '| team6 .*要確認' && ! has 'アプリの版が変わる' && [ -f "$W/out/team6/plan.bin" ] \
  && pass "仕掛けだけの計画で、同居コンテナ（仕掛けの版 a9a4445）が足されるだけなら NG にしない（12/11 夜 team6）" || { fail "同居コンテナの版をアプリの版の変化と誤った"; cat "$W/o.txt"; }
reset; running team6 86922bb; fault_plan team6 86922bb; pair_line team6 0ad1234 a9a4445; plan_json team6 "api=86922bb,proxy=0ad1234" "api=86922bb,proxy=a9a4445,agent=a9a4445"
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team6 $FO)" = 0 ] && ! has 'アプリの版が変わる' && pass "今の同居コンテナの版（0ad1234）を仕掛けの版へ入れ替えるのは NG にしない" || { fail "同居コンテナの版の入れ替えを NG にした"; cat "$W/o.txt"; }
reset; running team6 86922bb; fault_plan team6 86922bb; plan_json team6 "api=86922bb" "api=a9a4445,proxy=a9a4445"
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team6 $FO)" = 1 ] && has 'アプリの版が変わる.*api（計画後） a9a4445' && [ ! -f "$W/out/team6/plan.bin" ] && pass "アプリのコンテナが仕掛けの版（a9a4445）になるなら NG（仕掛けの版でもアプリには許さない）" || { fail "アプリのコンテナが仕掛けの版になるのを見逃した"; cat "$W/o.txt"; }
reset; running team6 86922bb; fault_plan team6 86922bb; plan_json team6 "api=86922bb" "api=86922bb,agent=fff9999"
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team6 $FO)" = 1 ] && has '同居コンテナの版 fff9999 が仕掛けの版 a9a4445 でない' && pass "同居コンテナが仕掛けの版でなければ NG" || { fail "同居コンテナの別の版を見逃した"; cat "$W/o.txt"; }
reset; running team6 86922bb; fault_plan team6 86922bb; plan_json team6 "api=86922bb" "api=86922bb,sidecar=a9a4445"
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team6 $FO)" = 1 ] && has 'アプリでも仕掛けでもないコンテナ' && pass "知らない名前のコンテナが travel-pulse のイメージを使えば NG" || { fail "知らない名前のコンテナを見逃した"; cat "$W/o.txt"; }
reset; running team6 86922bb; fault_plan team6 86922bb; plan_json team6 "api=86922bb" "api=999999999999.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api:86922bb"
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team6 $FO)" = 1 ] && has 'アプリの版が変わる' && pass "タグが同じでも運営の置き場の外のイメージなら NG" || { fail "置き場の外のイメージを見逃した"; cat "$W/o.txt"; }
reset; running team6 86922bb; fault_plan team6 86922bb; rm -f "$F/planjson-team6.json"
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team6 $FO)" = 1 ] && has '計画の中身（JSON）を読めない' && [ ! -f "$W/out/team6/plan.bin" ] && pass "計画の中身（JSON）を読めなければ NG（黙って通さない）" || { fail "計画の中身を読めないのに通した"; cat "$W/o.txt"; }
reset; running team6 86922bb; fault_plan team6 86922bb; sed -i 's/"after_unknown":{"arn":true}/"after_unknown":{"arn":true,"container_definitions":true}/' "$F/planjson-team6.json"
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team6 $FO)" = 1 ] && has '反映まで決まらない' && pass "コンテナの定義が反映まで決まらなければ NG" || { fail "決まらない定義を通した"; cat "$W/o.txt"; }
reset; running team3 abc1234; empty_plan_json team3; printf '  ~ resource "aws_ecs_service" "api" {\n      ~ task_definition                    = "arn:aws:ecs:ap-northeast-1:481116707014:task-definition/tp-team3-api:9" -> "arn:aws:ecs:ap-northeast-1:481116707014:task-definition/tp-team3-api:7"\nPlan: 0 to add, 1 to change, 0 to destroy.\n' >"$F/plan-team3.txt"
[ "$(run plan team3 $FO)" = 1 ] && has 'NG .*参加者の版が消える' && pass "仕掛けだけの計画で ECS の版を Terraform の版へ戻すなら NG（ふつうの計画では要確認）" || { fail "仕掛けだけの計画で版を戻すのを見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fault_plan team3 abc1234
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FO)" = 0 ] && [ "$(run apply $(ids team3))" = 0 ] && has '| team3 | OK' && pass "版が変わっていなければ、仕掛けだけの計画を反映できる" || { fail "仕掛けだけの計画を反映できない"; cat "$W/o.txt"; }
reset; running team3 abc1234; fault_plan team3 abc1234
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FO)" = 0 ] && id3=$(ids team3) && running team3 p-team3-0123456 && [ "$(run apply $id3)" = 1 ] && has '計画を作った後に動いている版が変わった' && [ ! -f "$F/tf-apply.log" ] && pass "計画の後に版が変わっていたら（参加者の版が入った）反映しない" || { fail "版が変わったのに反映した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fault_plan team3 abc1234
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FO)" = 0 ] && id3=$(ids team3) && rm -f "$F"/td-* && [ "$(run apply $id3)" = 1 ] && has '今の版を読めない' && [ ! -f "$F/tf-apply.log" ] && pass "反映の前に今の版を読めなければ反映しない" || { fail "版を確かめずに反映した"; cat "$W/o.txt"; }
reset; running team3 abc1234; running team4 def5678; fault_plan team3 abc1234; fault_plan team4 def5678
[ "$(TF_VAR_fault_helper_tag=a9a4445 run plan team3 team4 $FO)" = 0 ] && grep -q 'image_tag=abc1234' "$F/tf-args.log" && grep -q 'image_tag=def5678' "$F/tf-args.log" && pass "並べた環境は、それぞれの今の版に固定する" || { fail "環境ごとの版にならない"; cat "$W/o.txt"; }

# 障害を入れる計画（--fault-change。final-check-1213 手順4b。12/12 GPT 3回目）：変更を仕掛けの許可リストと照合し、外れた変更が1件でもあれば NG
# 計画の中身は手で作った小さな見本：no_watch の警報7つの削除・ログの保存（→1日）3つ・waste の3つの作成・api と worker のタスク定義の置き換え
# （同居コンテナは仕掛けの版）・サービスの版の付け替え（今は Terraform のタスク定義 :7）。引数の JSON（配列）を足す・置き換えた変更の行を差し込める
FAULTS5='{"cpu_steal":30,"db_delay":150,"cache_delay":10,"waste":true,"no_watch":true}'
fc_plan() { # 環境 タグ [足す変更の JSON 配列] [サービス api の今のタスク定義の番号]
  printf '  # module.env.aws_cloudwatch_metric_alarm.alb_5xx[0] will be destroyed\n  ~ faults_summary = "api_cpu=30%%" -> "api_cpu=30%%,no_watch,waste"\n      + image = "%s/travel-pulse/api:%s"\nPlan: 5 to add, 5 to change, 9 to destroy.\n' "$REG" "$2" >"$F/plan-$1.txt"
  node -e '
    const [e, reg, tag, extra, cur] = process.argv.slice(1);
    const m = (type, name, index, actions, before, after, after_unknown = {}) => ({ address: `module.env.${type}.${name}${index === undefined ? "" : typeof index === "number" ? `[${index}]` : `["${index}"]`}`,
      module_address: "module.env", mode: "managed", type, name, ...(index === undefined ? {} : { index }), change: { actions, before, after, after_unknown } });
    const arn = (s, n) => `arn:aws:ecs:ap-northeast-1:481116707014:task-definition/tp-${e}-${s}:${n}`;
    const defs = (list) => ({ arn: "x", container_definitions: JSON.stringify(list.map(([name, t]) => ({ name, image: `${reg}/travel-pulse/${name === "web" ? "web" : "api"}:${t}` }))) });
    const rc = [];
    for (const a of ["alb_5xx", "api_unhealthy", "api_latency", "dlq", "queue_age", "db_cpu", "db_storage"]) rc.push(m("aws_cloudwatch_metric_alarm", a, 0, ["delete"], { alarm_name: a }, null));
    for (const g of ["api", "web", "worker"]) rc.push(m("aws_cloudwatch_log_group", "this", g, ["update"], { name: `/tp-${e}/${g}`, retention_in_days: 14 }, { name: `/tp-${e}/${g}`, retention_in_days: 1 }));
    for (const t of ["aws_eip", "aws_ebs_volume", "aws_ebs_snapshot"]) rc.push(m(t, "spare", 0, ["create"], null, { tags: {} }, { id: true }));
    for (const s of ["api", "worker"]) {
      const td = m("aws_ecs_task_definition", s, undefined, ["delete", "create"], { ...defs([[s, tag], ["proxy", "a9a4445"]]), arn: arn(s, 7) }, defs([[s, tag], ["proxy", "a9a4445"], ["agent", "a9a4445"]]), { arn: true });
      rc.push(td);
      rc.push(m("aws_ecs_service", s, undefined, ["update"], { name: s, task_definition: arn(s, s === "api" && cur ? cur : 7), network_configuration: [{}] }, { name: s, network_configuration: [{}] }, { task_definition: true, network_configuration: [{}] }));
    }
    rc.push(m("aws_ecs_task_definition", "web", undefined, ["no-op"], { ...defs([["web", tag]]), arn: arn("web", 7) }, { ...defs([["web", tag]]), arn: arn("web", 7) }));
    rc.push(m("aws_db_instance", "this", undefined, ["no-op"], { identifier: `tp-${e}-db` }, { identifier: `tp-${e}-db` }));
    for (const x of JSON.parse(extra || "[]")) rc.push(m(x.type, x.name, x.index, x.actions, x.before ?? {}, x.after ?? {}, x.after_unknown ?? {}));
    console.log(JSON.stringify({ format_version: "1.2", resource_changes: rc }));' "$1" "$REG" "$2" "${3:-}" "${4:-}" >"$F/planjson-$1.json"
}
FC="--tag abc1234 --fault-change --ip 1.2.3.4/32"
reset; running team3 abc1234; fc_plan team3 abc1234
[ "$(TF_VAR_faults="$FAULTS5" TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FC)" = 0 ] && has '| team3 .*要確認.*仕掛けの許可リストどおり' && has '警報を消す（no_watch）7' && has '使っていない資源を作る（waste）3' && [ -f "$W/out/team3/plan.bin" ] \
  && pass "障害を入れる計画：許可した変更（警報7つの削除・ログの保存・waste 3つ・タスク定義の置き換え・版の付け替え）だけなら通す" || { fail "許可した変更だけの計画を通さない"; cat "$W/o.txt"; }
reset; running team3 abc1234; fc_plan team3 abc1234 '[{"type":"aws_db_instance","name":"this","actions":["delete"]}]'
[ "$(TF_VAR_faults="$FAULTS5" TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FC)" = 1 ] && has 'NG .*許可リストに無い変更.*aws_db_instance.this（delete）' && [ ! -f "$W/out/team3/plan.bin" ] \
  && pass "障害を入れる計画に DB の削除が混ざれば NG" || { fail "DB の削除を見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fc_plan team3 abc1234 '[{"type":"aws_cognito_user_pool","name":"this","actions":["delete","create"]}]'
[ "$(TF_VAR_faults="$FAULTS5" TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FC)" = 1 ] && has 'aws_cognito_user_pool.this（delete+create）' && [ ! -f "$W/out/team3/plan.bin" ] \
  && pass "障害を入れる計画に Cognito の置き換えが混ざれば NG" || { fail "Cognito の置き換えを見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fc_plan team3 abc1234 '[{"type":"aws_cloudfront_function","name":"edge","index":0,"actions":["update"],"before":{"code":"a"},"after":{"code":"b"}}]'
[ "$(TF_VAR_faults="$FAULTS5" TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FC)" = 1 ] && has 'aws_cloudfront_function.edge\[0\]（update）' \
  && pass "許可リストに無い資源の変更（CloudFront の関数の更新）が1件でもあれば NG" || { fail "想定外の資源の変更を見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fc_plan team3 abc1234 '[{"type":"aws_cloudwatch_log_group","name":"this","index":"api2","actions":["update"],"before":{"retention_in_days":14,"kms_key_id":""},"after":{"retention_in_days":1,"kms_key_id":"k"}}]'
[ "$(TF_VAR_faults="$FAULTS5" TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FC)" = 1 ] && has 'ログの保存を1日にする以外の変更' \
  && pass "許可した資源でも、許可していない属性が変われば NG" || { fail "許可外の属性の変更を見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fc_plan team3 abc1234
[ "$(TF_VAR_faults='{"cpu_steal":30,"db_delay":150,"cache_delay":10}' TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FC)" = 1 ] && has 'no_watch を入れないのに運営の警報を消す' && has 'waste を入れないのに' \
  && pass "入れない仕掛けの変更（警報の削除・waste の作成）は NG" || { fail "入れない仕掛けの変更を見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fc_plan team3 abc1234 "" 9
[ "$(TF_VAR_faults="$FAULTS5" TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FC)" = 1 ] && has '参加者の自動反映などの版を戻す' \
  && pass "障害を入れる計画で、サービスが Terraform の外のタスク定義に向いていれば NG（運営版に戻してから）" || { fail "版を戻す計画を見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fc_plan team3 0ad0000
[ "$(TF_VAR_faults="$FAULTS5" TF_VAR_fault_helper_tag=a9a4445 run plan team3 $FC)" = 1 ] && has 'アプリの版が変わる' \
  && pass "障害を入れる計画で、アプリのコンテナが --tag の版でなければ NG" || { fail "アプリの版の違いを見逃した"; cat "$W/o.txt"; }
reset; running team3 abc1234; fc_plan team3 abc1234
[ "$(run plan team3 $FC)" = 2 ] && has 'TF_VAR_faults（入れる仕掛け）を必ず指定' && [ ! -f "$F/tf-args.log" ] \
  && pass "--fault-change は TF_VAR_faults が無ければ計画しない" || { fail "TF_VAR_faults なしで計画した"; cat "$W/o.txt"; }
[ "$(TF_VAR_faults="$FAULTS5" run plan team3 --fault-only --fault-change --ip 1.2.3.4/32)" = 2 ] && has '一緒に付けない' \
  && pass "--fault-only と --fault-change は一緒に付けられない" || { fail "--fault-only と --fault-change を一緒に受けた"; cat "$W/o.txt"; }

# summary（見るだけ。ops/contest-status.sh が使う）
reset; echo "api_cpu=80%,helper=a9a4445" >"$F/out-faults_summary-team3"; echo "on,writes=0" >"$F/out-watch_summary-team3"; touch "$F/outfail-team4"
[ "$(run summary team3 team4 team5)" = 1 ] && grep -qxF $'team3\tapi_cpu=80%,helper=a9a4445\ton,writes=0' "$W/o.txt" && grep -qxF $'team4\t?\t?' "$W/o.txt" && grep -qxF $'team5\t-\t-' "$W/o.txt" && [ ! -f "$F/tf-args.log" ] \
  && pass "summary は仕掛け・見張りの今の設定を出す（無ければ -・読めなければ ? で終了コード 1）・計画はしない" || { fail "summary の出力が違う"; cat "$W/o.txt"; }

echo "== 参加者 CI/CD の稼働版を保護"
participant_running() {
  local rev=$1 digest
  printf -v digest '%064x' "$rev"
  printf 'arn:aws:ecs:ap-northeast-1:481116707014:task-definition/tp-team6-api:%s\n' "$rev" >"$F/td-team6-api"
  printf '481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/participant-team6/api@sha256:%s\n' "$digest" >"$F/img-tp-team6-api_$rev"
}
participant_service_plan() {
  clean_plan team6 1
  # plan.txt には固定 ARN が出ない、Terraform が新しいタスク定義を作る計画。
  sed -i '1i\      ~ task_definition = "arn:aws:ecs:ap-northeast-1:481116707014:task-definition/tp-team6-api:8" -> (known after apply)' "$F/plan-team6.txt"
  cat >"$F/planjson-team6.json" <<'JSON'
{"format_version":"1.2","resource_changes":[{"mode":"managed","type":"aws_ecs_service","name":"api","change":{"actions":["update"],"before":{"task_definition":"arn:aws:ecs:ap-northeast-1:481116707014:task-definition/tp-team6-api:8"},"after":{},"after_unknown":{"task_definition":true}}}]}
JSON
}
initial_service_plan() {
  participant_service_plan
  sed -i 's/"actions":\["update"\],"before":{[^}]*}/"actions":["create"],"before":null/' "$F/planjson-team6.json"
}
reset; participant_running 8; participant_service_plan
[ "$(run plan team6 $P)" = 0 ] && has '要確認.*参加者 CI/CD の稼働版を置き換える' && has 'apply --replace-participant-release team6=' \
  && pass "置き換え先が計画時に未確定でも、参加者の版を置き換える旨を出す" || { fail "参加者の版の置き換えを見逃した"; cat "$W/o.txt"; }
A=$(ids team6)
[ "$(run apply $A)" = 1 ] && has '--replace-participant-release' && [ ! -f "$F/tf-apply.log" ] \
  && pass "通常の apply で参加者の版を置き換えない" || { fail "通常の apply が参加者の版を置き換えた"; cat "$W/o.txt"; }
[ "$(run apply --replace-participant-release $A)" = 0 ] && [ -f "$F/tf-apply.log" ] \
  && pass "承認済みの同じ計画を明示して復旧できる" || { fail "明示した復旧ができない"; cat "$W/o.txt"; }

reset; participant_running 8; participant_service_plan
run plan team6 $P >/dev/null; A=$(ids team6); participant_running 9
[ "$(run apply --replace-participant-release $A)" = 1 ] && has '計画を作った後に参加者 CI/CD の稼働版が変わった' && [ ! -f "$F/tf-apply.log" ] \
  && pass "明示的な復旧でも、計画後の新しい版を置き換えない" || { fail "古い計画で新しい参加者の版を置き換えた"; cat "$W/o.txt"; }

reset; initial_service_plan; run plan team6 $P >/dev/null; A=$(ids team6); participant_running 9
[ "$(run apply $A)" = 1 ] && has '計画を作った後に参加者 CI/CD の稼働版が変わった' && [ ! -f "$F/tf-apply.log" ] \
  && pass "計画の後に初めて参加者版が入った場合も止める" || { fail "計画後に入った最初の参加者の版を置き換えた"; cat "$W/o.txt"; }

reset; participant_running 8; participant_service_plan
sed -i 's#"after":{},"after_unknown":{"task_definition":true}#"after":{"task_definition":"arn:aws:ecs:ap-northeast-1:481116707014:task-definition/tp-team6-api:8"},"after_unknown":{}#' "$F/planjson-team6.json"
[ "$(run plan team6 $P)" = 0 ] && [ "$(run apply $(ids team6))" = 0 ] \
  && pass "現在の参加者版を保持するサービス更新は進められる" || { fail "稼働版を保持する計画を止めた"; cat "$W/o.txt"; }

reset; initial_service_plan; echo 'An error occurred (ClusterNotFoundException)' >"$F/ecs-error"
[ "$(run plan team6 $P)" = 0 ] && [ "$(run apply $(ids team6))" = 0 ] \
  && pass "クラスターのない初回構築は進められる" || { fail "初回構築を止めた"; cat "$W/o.txt"; }
reset; participant_service_plan; echo 'An error occurred (AccessDeniedException)' >"$F/ecs-error"
[ "$(run plan team6 $P)" = 1 ] && has '稼働版を確かめられない' && [ ! -f "$W/out/team6/plan.bin" ] \
  && pass "AWS の読み取りエラーをクラスターなしとして扱わない" || { fail "AWS を読めないのに計画を受け付けた"; cat "$W/o.txt"; }
reset; participant_running 9; participant_service_plan
[ "$(run plan team6 $P)" = 1 ] && grep -q '計画中に変わりました' "$W/out/team6/plan-ecs.err" && [ ! -e "$W/out/team6/plan.json" ] \
  && pass "Terraform の計画を作っている間に稼働版が変わった場合も計画を拒否する" || { fail "計画中に変わった稼働版を見逃した"; cat "$W/o.txt"; }
reset; participant_running 8; participant_service_plan; run plan team6 $P >/dev/null; A=$(ids team6); rm "$F/planjson-team6.json"
[ "$(run apply --replace-participant-release $A)" = 1 ] && has '計画の中身（JSON）を読めない' && [ ! -f "$F/tf-apply.log" ] && [ ! -e "$W/out/team6/plan.json" ] \
  && pass "承認された置き換えでも、同じバイナリから JSON を作れなければ反映しない" || { fail "古い JSON で反映した"; cat "$W/o.txt"; }

echo "== apply"
reset
[ "$(run apply team1=deadbeef)" = 1 ] && has '保存した計画が無い' && pass "計画なしでは反映しない" || fail "計画なしで反映した"
clean_plan team1 62; clean_plan team2 62; run plan team1 team2 $P >/dev/null
A=$(ids team1 team2); sed -i 's/^created=.*/created=1/' "$W/out/team2/plan.meta"
[ "$(run apply $A)" = 1 ] && has '計画が古い' && [ ! -f "$F/tf-apply.log" ] && pass "古い計画があれば1つも反映しない" || fail "古い計画で反映した"
[ ! -e "$W/out/team2/plan.json" ] && pass "期限を過ぎた計画の JSON を削除する" || fail "期限切れの JSON が残った"
run plan team1 team2 $P >/dev/null; A=$(ids team1 team2)
[ "$(run apply team1=00000000 team2=${A##*=})" = 1 ] && has '計画の番号が違う' && [ ! -f "$F/tf-apply.log" ] && pass "番号が違えば1つも反映しない" || fail "違う番号で反映した"
OLD=$A; run plan team1 --tag a182317 --ip 5.6.7.8/32 >/dev/null
[ "$(run apply $OLD)" = 1 ] && has '計画の番号が違う' && [ ! -f "$F/tf-apply.log" ] && pass "見せた後に作り直された計画は反映しない" || fail "作り直された計画を黙って反映した"
run plan team1 team2 $P >/dev/null; A=$(ids team1 team2)
[ "$(run apply $A)" = 0 ] && [ "$(grep -c '^apply' "$F/tf-apply.log")" = 2 ] && pass "保存した計画を2チームとも反映" || { fail "反映できない"; cat "$W/o.txt"; }
grep -qE '^apply team1 .*team1[\\/]plan\.inuse\.bin' "$F/tf-apply.log" && grep -qE '^apply team2 .*team2[\\/]plan\.inuse\.bin' "$F/tf-apply.log" && pass "それぞれ自分のチームの計画を反映する" || { fail "別のチームの計画を反映した"; cat "$F/tf-apply.log"; }
[ ! -f "$F/still.log" ] && pass "反映の最中は同じ計画をもう一度使えない" || fail "反映の最中も計画が使える形で残っている"
[ ! -e "$W/out/team1/plan.json" ] && [ ! -e "$W/out/team2/plan.json" ] && pass "反映した計画の JSON を削除する" || fail "反映済みの JSON が残った"
has 'タグ a182317・送信元 1.2.3.4/32' && pass "反映の前にタグと送信元を出す" || fail "反映の前の表示にタグ・送信元が無い"
[ "$(run apply team1=${A#*=})" = 1 ] && has '保存した計画が無い' && pass "同じ計画は二度と反映しない" || fail "同じ計画をもう一度反映した"
run plan team1 team2 $P >/dev/null; touch "$F/applyfail-team2"
[ "$(run apply $(ids team1 team2))" = 1 ] && has '| team1 | OK' && has '| team2 | NG' && pass "1チームの失敗は表で分かり、他は進む" || fail "失敗の扱いが違う"
reset; clean_plan team1 62; run plan team1 $P >/dev/null; A=$(ids team1); touch "$W/repo/infra/teams/team1/errored.tfstate"
[ "$(run apply $A)" = 1 ] && has 'errored.tfstate' && [ ! -f "$F/tf-apply.log" ] && pass "errored.tfstate があれば反映しない" || fail "errored.tfstate があるのに反映した"
[ "$(run plan team1 $P)" = 1 ] && has 'master-runbook' && pass "errored.tfstate があれば計画もしない" || fail "errored.tfstate があるのに計画した"

reset; clean_plan team1 62; clean_plan team2 62; run plan team1 team2 $P >/dev/null; run apply $(ids team1 team2) >/dev/null
run plan team1 team2 $P >/dev/null; touch "$F/applykill-team2"
[ "$(run apply $(ids team1 team2))" = 1 ] && has '| team1 | OK' && has '| team2 | NG' && pass "途中で止まった反映を前回の成功と取り違えない" || { fail "途中で止まった反映が成功に見える"; cat "$W/o.txt"; }
[ ! -f "$W/out/team2/plan.bin" ] && pass "途中で止まった計画はもう一度使えない" || fail "途中で止まった計画が残っている"
reset; clean_plan team2 62; touch "$F/lock-team2"
[ "$(run plan team2 $P)" = 1 ] && has '鍵が掛かっている' && pass "鍵が残っていれば計画しない" || fail "鍵が残っているのに計画した"
[ "$(run apply team2=00000000)" = 1 ] && has '鍵が掛かっている' && pass "鍵が残っていれば反映しない" || fail "鍵が残っているのに反映した"
reset; touch "$F/lock-master"
[ "$(run gone master)" = 1 ] && has '鍵が残っている' && pass "gone が master の鍵の残りを見つける" || fail "gone が鍵の残りを見逃した"

echo "== 環境とアカウントの対応表（P1）"
reset; sed -i '/^team3 /d' "$CONF"
[ "$(run status all)" = 2 ] && has 'team3 の行が無い' && pass "対応表に行が無ければ何もせずに止まる" || { fail "壊れた対応表で動いた"; cat "$W/o.txt"; }
reset; echo "team3  481116707014 ap-northeast-1 -" >>"$CONF"
[ "$(run gone team4)" = 2 ] && has '2回ある' && pass "対応表に同じ環境が2回あれば止まる" || fail "重なった対応表で動いた"
reset; sed -i 's/^team3 .*/team3 48111670701 ap-northeast-1 -/' "$CONF"
[ "$(run gone team3)" = 2 ] && has '12桁' && pass "アカウント ID の形が違えば止まる" || fail "形の違うアカウント ID で動いた"
# チーム別アカウント案の形：team3 だけ別アカウント（222222222222・プロファイル tp-team3）
reset; sed -i 's/^team3 .*/team3 222222222222 ap-northeast-1 tp-team3/' "$CONF"
[ "$(run gone team3)" = 2 ] && has 'team3: 入っているアカウントが違う' && ! has '消え残りなし' && ! grep -q 'describe-vpcs' "$F/aws.log" && pass "別のアカウントにいたら gone は調べずに止まる（0件＝消えた、と誤らない）" || { fail "別のアカウントを調べて消えたと言った"; cat "$W/o.txt"; }
echo 222222222222 >"$F/account-tp-team3"
[ "$(run gone team3)" = 0 ] && has '消え残りなし' && pass "正しいアカウントなら gone が通る" || { fail "正しいアカウントで gone が通らない"; cat "$W/o.txt"; }
grep -q '^\[tp-team3\] ec2 describe-vpcs' "$F/aws.log" && ! grep -q '^\[-\] ec2 describe-vpcs' "$F/aws.log" && pass "team3 の資源は team3 のプロファイルで調べる" || { fail "team3 の資源を別のプロファイルで調べた"; cat "$F/aws.log"; }
grep -q '^\[-\] s3api head-object' "$F/aws.log" && ! grep -q '^\[tp-team3\] s3api' "$F/aws.log" && pass "state の鍵は運営アカウント（ops）で調べる" || fail "state の鍵を別のアカウントで調べた"
: >"$F/aws.log"; [ "$(run gone team3 team4)" = 0 ] && grep -q '^\[-\] ec2 describe-vpcs.*team4' "$F/aws.log" && grep -q '^\[tp-team3\] ec2 describe-vpcs.*team3' "$F/aws.log" && pass "環境ごとに自分のアカウントで調べる（混ぜない）" || fail "環境とアカウントが混ざった"
rm -f "$F/account-tp-team3"; echo 999999999999 >"$F/account"
[ "$(run gone team3)" = 2 ] && has 'ops: 入っているアカウントが違う' && pass "運営アカウントが違っても止まる" || fail "運営アカウントの違いを見逃した"
reset; sed -i 's/^ops .*/ops 999999999999 ap-northeast-1 -/' "$CONF"; echo 999999999999 >"$F/account"
[ "$(run status team1)" = 2 ] && has 'state の置き場' && [ ! -f "$F/aws.log" ] && pass "対応表の ops 行が Terraform の state の置き場と違えば、AWS を呼ばずに止まる" || { fail "state の置き場の食い違いを見逃した"; cat "$W/o.txt"; }
reset; printf '\xef\xbb\xbf' | cat - "$W/envs.conf.orig" >"$CONF"
[ "$(run gone team4)" = 0 ] && pass "対応表の先頭に BOM（メモ帳で保存）があっても読める" || { fail "BOM 付きの対応表を読めない"; cat "$W/o.txt"; }
reset; sed -i 's/^team2 .*/team2 333333333333 ap-northeast-1 tp-team2/' "$CONF"; echo 333333333333 >"$F/account-tp-team2"; touch "$F/notag"
[ "$(run plan team2 $P)" = 2 ] && grep -q '^\[-\] ecr describe-images' "$F/aws.log" && ! grep -q '^\[tp-team2\] ecr' "$F/aws.log" && pass "イメージの置き場は運営アカウントで調べる" || fail "イメージの置き場を別のアカウントで調べた"
reset; clean_plan team1 62; run plan team1 $P >/dev/null
grep -qx 'account=481116707014' "$W/out/team1/plan.meta" && grep -qx 'region=ap-northeast-1' "$W/out/team1/plan.meta" && pass "計画の記録にアカウントとリージョンを残す" || fail "計画の記録にアカウントが無い"
A=$(ids team1); sed -i 's/^team1 .*/team1 444444444444 ap-northeast-1 tp-team1/' "$CONF"; echo 444444444444 >"$F/account-tp-team1"
[ "$(run apply $A)" = 1 ] && has 'アカウント・リージョン・state の置き場が、今の対応表' && [ ! -f "$F/tf-apply.log" ] && pass "計画を作った後に対応表が変わったら反映しない" || { fail "対応表が変わったのに反映した"; cat "$W/o.txt"; }
reset; clean_plan team1 62; run plan team1 $P >/dev/null; A=$(ids team1); sed -i '/^account=/d' "$W/out/team1/plan.meta"
[ "$(run apply $A)" = 1 ] && has '記録が無い古い計画' && [ ! -f "$F/tf-apply.log" ] && pass "アカウントの記録が無い古い計画は反映しない" || fail "アカウントの記録が無い計画を反映した"

echo "== 2つの認証（P2：state は運営アカウント・資源は配備先アカウント）"
# team2 だけ別アカウント（333333333333・tp-team2）。今の team1 は今までどおり
reset; sed -i 's/^team2 .*/team2 333333333333 ap-northeast-1 tp-team2/' "$CONF"; echo 333333333333 >"$F/account-tp-team2"
clean_plan team2 62; clean_plan team1 62
[ "$(run plan team1 team2 $P)" = 0 ] && pass "別アカウントの環境と今の環境を一緒に計画できる" || { fail "別アカウントの環境を計画できない"; cat "$W/o.txt"; }
grep -q '^init \[-|||\] team2 .*-reconfigure -backend-config=key=teams-acct/333333333333/team2/terraform.tfstate' "$F/tf-env.log" \
  && pass "別アカウントの環境は、アカウント ID 入りの新しい state のキー（teams-acct/<アカウント>/）に付け、state は運営の認証" || { fail "別アカウントの環境の init が違う"; cat "$F/tf-env.log"; }
grep -q '^plan \[-|||\] team2 .*-var account_id=333333333333 -var aws_profile=tp-team2 -var registry_account_id=481116707014 ' "$F/tf-env.log" \
  && pass "計画には配備先・資源の認証・アプリの置き場を -var で明示（tfvars・TF_VAR_* より強い）" || { fail "計画の配備先が明示されていない"; cat "$F/tf-env.log"; }
grep -q '^init \[-|||\] team1 -input=false -no-color -reconfigure$' "$F/tf-env.log" \
  && grep -q '^plan \[-|||\] team1 .*-var account_id=481116707014 -var aws_profile= -var registry_account_id= ' "$F/tf-env.log" \
  && pass "今の環境（運営アカウント）は state のキー・認証が今までどおり、配備先は既定と同じ値を明示" || { fail "今の環境の計画の渡し方が違う"; grep team1 "$F/tf-env.log"; }
grep -qx 'account=333333333333' "$W/out/team2/plan.meta" && grep -qx 'state_key=teams-acct/333333333333/team2/terraform.tfstate' "$W/out/team2/plan.meta" \
  && pass "別アカウントの計画の記録に、配備先のアカウントと state の置き場" || fail "計画の記録のアカウント・state の置き場が違う"
: >"$F/tf-env.log"; A=$(ids team2)
[ "$(run apply $A)" = 0 ] && grep -q '^apply \[-|||\] team2 ' "$F/tf-env.log" && pass "反映は保存した計画で（state は運営の認証）" || { fail "反映の認証が違う"; cat "$W/o.txt" "$F/tf-env.log"; }
# 同じ team2 を別のアカウント（555555555555）に差し替えたら、前の計画は反映できず、state のキーも別になる
reset; sed -i 's/^team2 .*/team2 333333333333 ap-northeast-1 tp-team2/' "$CONF"; echo 333333333333 >"$F/account-tp-team2"; clean_plan team2 62
run plan team2 $P >/dev/null; A=$(ids team2)
sed -i 's/^team2 .*/team2 555555555555 ap-northeast-1 tp-team2/' "$CONF"; echo 555555555555 >"$F/account-tp-team2"; : >"$F/tf-env.log"
[ "$(run apply $A)" = 1 ] && has 'state の置き場が、今の対応表' && ! grep -q '^apply' "$F/tf-env.log" && pass "同じチーム名を別アカウントに差し替えたら、前のアカウントで作った計画は反映しない" || { fail "差し替え前の計画を反映した"; cat "$W/o.txt"; }
run plan team2 $P >/dev/null; grep -q 'backend-config=key=teams-acct/555555555555/team2/terraform.tfstate' "$F/tf-env.log" && pass "差し替えた後は、新しいアカウントの state のキー（前の state を使わない）" || { fail "前のアカウントの state のキーを使った"; cat "$F/tf-env.log"; }
# 手元に変数ファイルや TF_VAR_* があっても、表と計画が食い違わない
reset; sed -i 's/^team2 .*/team2 333333333333 ap-northeast-1 tp-team2/' "$CONF"; echo 333333333333 >"$F/account-tp-team2"; clean_plan team2 62
echo 'account_id = "999999999999"' >"$W/repo/infra/teams/team2/terraform.tfvars"
[ "$(run plan team2 $P)" != 0 ] && grep -q '変数ファイルがある' "$W/out/team2/plan.txt" && ! grep -q '^plan' "$F/tf-env.log" && pass "変数ファイル（terraform.tfvars）があれば計画しない" || { fail "変数ファイルがあるのに計画した"; cat "$W/o.txt"; }
rm -f "$W/repo/infra/teams/team2/terraform.tfvars"; echo 'aws_profile = "x"' >"$W/repo/infra/teams/team2/my.auto.tfvars"
[ "$(run plan team2 $P)" != 0 ] && grep -q '変数ファイルがある' "$W/out/team2/plan.txt" && pass "変数ファイル（*.auto.tfvars）があれば計画しない" || fail "auto.tfvars があるのに計画した"
rm -f "$W/repo/infra/teams/team2/my.auto.tfvars"; : >"$F/tf-env.log"
TF_VAR_account_id=999999999999 TF_VAR_aws_profile=evil run plan team2 $P >/dev/null; grep -q '^plan .*-var account_id=333333333333 -var aws_profile=tp-team2 ' "$F/tf-env.log" && pass "環境変数 TF_VAR_* が残っていても、-var で対応表の値を渡す（-var が勝つ）" || { fail "TF_VAR_* のときに対応表の値を渡さなかった"; cat "$F/tf-env.log"; }
: >"$F/tf-env.log"
[ "$(TF_WORKSPACE=other run plan team2 $P)" != 0 ] && grep -q 'terraform の環境変数がある（TF_WORKSPACE' "$W"/out/team2/*.txt && ! grep -q '^plan' "$F/tf-env.log" && pass "TF_WORKSPACE があれば計画しない（state の置き場が記録とずれる）" || { fail "TF_WORKSPACE があるのに計画した"; cat "$W/o.txt"; }
[ "$(TF_CLI_ARGS_init=-backend-config=key=x run plan team2 $P)" != 0 ] && grep -q 'TF_CLI_ARGS_init' "$W"/out/team2/*.txt && pass "TF_CLI_ARGS_init があれば計画しない" || fail "TF_CLI_ARGS_init があるのに計画した"
reset; sed -i 's/^team2 .*/team2 333333333333 ap-northeast-1 tp-team2/' "$CONF"; echo 333333333333 >"$F/account-tp-team2"; touch "$F/lock-acct-333333333333"
run status team2 >/dev/null; has '鍵が掛かっている' && grep -q '^\[-\] s3api head-object.*teams-acct/333333333333/team2/terraform.tfstate.tflock' "$F/aws.log" && pass "別アカウントの環境の鍵は新しいキーで、運営アカウントで見る" || { fail "鍵を見る場所が違う"; cat "$W/o.txt"; grep head-object "$F/aws.log"; }
# 運営アカウントのプロファイルを書いたら、terraform の state 側はそのプロファイル
reset; sed -i 's/^ops .*/ops 481116707014 ap-northeast-1 tp-ops/; s/^team2 .*/team2 333333333333 ap-northeast-1 tp-team2/' "$CONF"; echo 481116707014 >"$F/account-tp-ops"; echo 333333333333 >"$F/account-tp-team2"; clean_plan team2 62
run plan team2 $P >/dev/null; grep -q '^plan \[tp-ops|||\] team2 .*-var aws_profile=tp-team2 ' "$F/tf-env.log" && pass "state 側は運営アカウントのプロファイル、資源は -var の配備先のプロファイル（混ぜない）" || { fail "state 側の認証が違う"; cat "$F/tf-env.log"; }
reset; sed -i 's/^master .*/master 333333333333 ap-northeast-1 tp-master/' "$CONF"; echo 333333333333 >"$F/account-tp-master"; clean_plan master 62
[ "$(run plan master $P)" = 2 ] && has 'master は運営アカウントの外に置けない' && [ ! -f "$F/tf-env.log" ] && pass "master を運営アカウントの外にした表では terraform を呼ばずに止まる" || { fail "master を外に置けた"; cat "$W/o.txt"; }
reset; sed -i 's/^team2 .*/team2 333333333333 ap-northeast-1 tp-team2/' "$CONF"; echo 333333333333 >"$F/account-tp-team2"
cp "$CONF" "$W/c2"; sed -i 's/^team2 .*/team2 333333333333 ap-northeast-3 tp-team2/' "$CONF"; clean_plan team2 62
[ "$(run plan team2 $P)" = 2 ] && has 'ap-northeast-1 だけ' && [ ! -f "$F/tf-env.log" ] && pass "東京以外の別アカウントの環境は止まる" || { fail "東京以外で計画した"; cat "$W/o.txt"; }

echo "== status"
reset; touch "$F/statefail-team1"
run status team1 >/dev/null; has 'state を読めない' && ! has '立っていない' && pass "state を読めないのを「立っていない」にしない" || { fail "state の失敗が「立っていない」に見える"; cat "$W/o.txt"; }
reset; touch "$F/lock-team1"
run status team1 >/dev/null; has '鍵が掛かっている' && pass "status に鍵を出す" || fail "status に鍵が出ない"
reset; touch "$F/lockerr"
run status team1 >/dev/null; has '鍵を確かめられない' && pass "status は鍵の確認の失敗を出す" || fail "status が鍵の確認の失敗を隠した"

echo "== gone"
reset
[ "$(run gone team4)" = 0 ] && has '消え残りなし' && pass "何も無ければ消え残りなし" || { fail "何も無いのに NG"; cat "$W/o.txt"; }
# 種類を1つずつ残し、その1つだけが NG になるか（どれか1行を消すと、ここで見つかる）
for k in "ec2 describe-vpcs" "ec2 describe-subnets" "ec2 describe-security-groups" "ec2 describe-internet-gateways" "ec2 describe-addresses" "ec2 describe-nat-gateways" \
         "rds describe-db-instances" "elasticache describe-replication-groups" "rds describe-db-subnet-groups" "rds describe-db-parameter-groups" "elasticache describe-cache-subnet-groups" \
         "elbv2 describe-load-balancers" "elbv2 describe-target-groups" "ecs describe-clusters" "ecs list-task-definitions" "application-autoscaling describe-scalable-targets" \
         "cognito-idp list-user-pools" "sqs list-queues" "logs describe-log-groups" "--alarm-name-prefix tp-team4-" "--alarm-name-prefix TargetTracking-service/tp-team4/" \
         "iam list-roles" "secretsmanager list-secrets" "rds describe-db-snapshots" "scheduler list-schedules"; do
  reset; echo "$k" >"$F/left"
  [ "$(run gone team4)" = 1 ] && [ "$(grep -c '^    NG ' "$W/o.txt")" = 1 ] && pass "消え残りを見つける（$k）" || fail "消え残りを見逃した（$k）"
done
reset; printf 'ec2 describe-vpcs\nec2 describe-network-interfaces\n' >"$F/left"
[ "$(run gone team4)" = 1 ] && has 'NG  ENI' && pass "残った VPC の中の ENI を見つける" || fail "ENI を見逃した"
reset; echo 3 >"$F/state-team4"
[ "$(run gone team4)" = 1 ] && has 'state.*3' && pass "state が残っていれば NG" || fail "state の残りを見逃した"
grep -q 'tag:Stack,Values=team4' "$F/aws.log" && ! grep -q 'Values=team5' "$F/aws.log" && pass "そのチームのタグだけで探す" || fail "他チームのタグで探した"
reset; touch "$F/awsfail"
[ "$(run gone team4)" = 1 ] && has '確かめられない' && ! has '消え残りなし' && ! grep '^    OK ' "$W/o.txt" | grep -qv 'Terraform の記録' && pass "aws が失敗したら「消えた」にしない（aws で見る種類を1つも OK にしない）" || { fail "aws の失敗が「消えた」に見える"; cat "$W/o.txt"; }
reset; touch "$F/statefail-team4"
[ "$(run gone team4)" = 1 ] && has 'state）: 読めない' && pass "state を読めなければ NG" || fail "state の失敗を 0 件にした"

echo "== 管理ユーザー（パスワードを表示しない）"
reset; echo 5 >"$F/state-team1"; echo 5 >"$F/state-team2"
PW="Tmp-$(openssl rand -hex 8)-Aa1!"
printf '%s\n' "$PW" | "$T" admin-add ops-tester team1 team2 >"$W/o.txt" 2>&1; rc=$?
[ "$rc" = 0 ] && has 'OK team1: ops-tester を作った' && has 'OK team2' && pass "2チームに作れる" || { fail "作れない（$rc）"; cat "$W/o.txt"; }
! grep -qF "$PW" "$W/o.txt" && pass "パスワードは画面に出ない" || fail "パスワードが画面に出た"
grep -q 'group-name staff' "$F/aws.log" && pass "staff グループに入れる" || fail "staff に入れていない"
printf 'short\n' | "$T" admin-add ops-tester team1 >"$W/o.txt" 2>&1
[ $? = 2 ] && has '規則に合わない' && ! grep -qF short "$W/o.txt" && pass "弱い仮パスワードは止まる（表示しない）" || fail "弱いパスワードが通った"
printf '%s\n' "$PW" | "$T" admin-add ops-tester team3 >"$W/o.txt" 2>&1
[ $? = 1 ] && has '立っていない' && pass "立っていない環境には作らない（NG）" || fail "立っていない環境で成功に見える"
"$T" admin-remove ops-tester team1 >"$W/o.txt" 2>&1 && has 'OK team1: ops-tester を消した' && pass "消せる" || fail "消せない"
touch "$F/statefail-team1"
[ "$(run admin-remove ops-tester team1)" = 1 ] && has '確かめられない' && pass "プールを確かめられなければ消せたことにしない" || fail "確かめられないのに成功に見える"
rm -f "$F/statefail-team1"; touch "$F/awsfail"
[ "$(run admin-list team1)" = 1 ] && has '一覧を取れない' && pass "一覧の失敗を空にしない" || fail "一覧の失敗が空に見える"

# ---- DB パスワードの自動変更（rotation・rotation-off） ----
reset
[ "$(run rotation team1)" = 1 ] && has '自動変更が有効' && pass "自動変更が有効なら NG と出す" || fail "自動変更が有効なのに見逃した"
[ "$(run rotation-off team1 team2)" = 0 ] && has 'OK team1: 自動変更を止めた' && has 'OK team2: 自動変更を止めた' && pass "自動変更を止められる（読み直して確認）" || { fail "止められない"; cat "$W/o.txt"; }
grep -q 'cancel-rotate-secret .*rds!db-tp-team1-db' "$F/aws.log" && grep -q 'cancel-rotate-secret .*rds!db-tp-team2-db' "$F/aws.log" && pass "止める命令を環境ごとに出す（tp-<環境>-db）" || fail "止める命令が環境ごとに出ていない"
[ "$(run rotation team1)" = 0 ] && has '止まっている' && pass "止めた後は OK" || fail "止めた後も NG"
reset; [ "$(run rotation-off all)" = 2 ] && pass "rotation-off は all を受け付けない" || fail "rotation-off が all を受け付けた"
reset; touch "$F/cancelfail"
[ "$(run rotation-off team1)" = 1 ] && has '止められない' && pass "止める命令の失敗は NG" || fail "止める命令の失敗が成功に見える"
reset; touch "$F/rotstuck"
[ "$(run rotation-off team1)" = 1 ] && has '止まったと確かめられない' && pass "命令が通っても止まっていなければ NG" || fail "止まっていないのに成功に見える"
reset; touch "$F/rotnone"
[ "$(run rotation team1)" = 1 ] && has 'NG team1: 確かめられない' && pass "答えが None（分からない）なら「止まっている」にしない" || fail "None を止まっているにした"
reset; touch "$F/nodb"
[ "$(run rotation-off team1)" = 1 ] && has '立っていない' && pass "DB が無い環境は NG（止めたことにしない）" || fail "DB が無いのに成功に見える"
[ "$(run rotation team1)" = 0 ] && has '立っていない' && pass "見るだけなら DB が無い環境は飛ばす" || fail "DB が無い環境の表示がおかしい"
reset; touch "$F/awsfail"
[ "$(run rotation team1)" = 1 ] && has 'NG team1: 確かめられない' && pass "aws の失敗を「止まっている」にしない" || fail "aws の失敗が止まっているに見える"

# 実行中に道具を書き換えても続きを実行しない形か（12/3 に、動いている最中のブランチ切り替えで別の中身を実行した）
[ "$(tail -1 "$SRC")" = 'main "$@"; exit $?' ] && [ "$(grep -c '^main "\$@"' "$SRC")" = 1 ] && ! grep -qE '^(case|cmd_[a-z_]+ |usage$|mkdir )' "$SRC" && pass "入口は最後の1行で呼んですぐ終わる" || fail "入口が最後の1行でない（実行中の書き換えに弱い）"

echo "== 計画の Git 保存先"
reset; clean_plan team1 1
checkout="$W/checkout"
git init -q "$checkout"
printf '/ops/.out/\n' >"$checkout/.gitignore"
[ "$(TP_OPS_OUT="$checkout/unignored" run plan team1 $P)" = 2 ] && has '計画の保存先は Git 管理外' &&
  [ ! -e "$checkout/unignored/team1/plan.bin" ] && [ ! -e "$F/tf-args.log" ] \
  && pass "Git の対象になる保存先では Terraform に計画を書かせない" || { fail "未除外の保存先を受け付けた"; cat "$W/o.txt"; }
[ "$(TP_OPS_OUT="$checkout/ops/.out" run plan team1 $P)" = 0 ] && [ -s "$checkout/ops/.out/team1/plan.json" ] \
  && pass ".gitignore が保存先を除外していれば計画を保存できる" || { fail "Git で除外された保存先を拒否した"; cat "$W/o.txt"; }
git -C "$checkout" add -f -- ops/.out/team1/plan.json
[ "$(TP_OPS_OUT="$checkout/ops/.out" run plan team1 $P)" = 2 ] && has '計画の保存先は Git 管理外' \
  && pass "除外ディレクトリにも追跡済みファイルがあれば保存しない" || { fail "追跡済みの計画を見逃した"; cat "$W/o.txt"; }

echo "== 変更対象資源がない計画"
reset; printf 'No changes.\n' >"$F/plan-team1.txt"
printf '%s\n' '{"format_version":"1.2","terraform_version":"1.17.2","applyable":false,"complete":true,"errored":false}' >"$F/planjson-team1.json"
[ "$(run plan-destroy team1 --ip 1.2.3.4/32)" = 0 ] && grep -qF '"resource_changes":[]' "$W/out/team1/plan.json" \
  && pass "変更対象資源がない Terraform の計画を検査できる" || { fail "空の Terraform 計画を拒否した"; cat "$W/o.txt"; }
reset; printf 'Changes to Outputs:\n  + example = 9007199254740993\n' >"$F/plan-team1.txt"
printf '%s\n' '{"format_version":"1.2","terraform_version":"1.17.2","output_changes":{"example":{"actions":["create"],"after":9007199254740993}},"applyable":true,"complete":true,"errored":false}' >"$F/planjson-team1.json"
[ "$(run plan team1 $P)" = 0 ] && grep -qF '"resource_changes":[]' "$W/out/team1/plan.json" && grep -qF '9007199254740993' "$W/out/team1/plan.json" \
  && pass "出力のみの計画を受け付け、JSON の他の値は変えない" || { fail "出力のみの Terraform 計画を拒否したか、他の値を変えた"; cat "$W/o.txt"; }
reset; printf 'No changes.\n' >"$F/plan-team1.txt"
printf '%s\n' '{"format_version":"1.2","resource_changes":null,"applyable":false,"complete":true,"errored":false}' >"$F/planjson-team1.json"
[ "$(run plan team1 $P)" = 1 ] && has '計画の中身（JSON）を読めない' && [ ! -e "$W/out/team1/plan.json" ] \
  && pass "resource_changes の不正な型は空の計画として扱わない" || { fail "不正な型の Terraform 計画を通した"; cat "$W/o.txt"; }

echo "結果: OK $ok / NG $ng"
[ "$ng" = 0 ]
