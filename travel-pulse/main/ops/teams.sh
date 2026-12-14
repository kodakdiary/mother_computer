#!/usr/bin/env bash
# 運営用の道具：master・team1〜6 をまとめて見る・計画する・反映する・消えたか確かめる・管理ユーザーを作る
# 使い方は docs/ops-tool.md。Git Bash（Windows）で動かす。
#
# 守ること（AGENTS.md 4章）
#  - apply は「保存した計画」だけを反映する。その場で新しく計画しない。plan の一覧を藤原さんか小鷹さんに見せて OK をもらってから
#  - apply は環境を名前で1つずつ指定する（all は受け付けない）
#  - パスワード・トークンは画面に出さない。errored.tfstate ができたら止まって master-runbook 7章へ
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${TP_OPS_OUT:-$ROOT/ops/.out}          # 計画・ログの置き場（.gitignore。チームのフォルダを汚さない＝check-same.sh を壊さない）
if command -v cygpath >/dev/null 2>&1; then
  OUT=$(cygpath -ua -- "$OUT") || exit 2
elif [[ "$OUT" != /* ]]; then
  OUT="$PWD/$OUT"
fi
TF=${TF:-terraform}
AWS=${AWS:-aws}
# 環境とアカウントの対応表（ops/envs.conf）。各環境の aws はその環境のアカウントで呼ぶ（aws_in）
# shellcheck source=lib/envmap.sh
. "$ROOT/ops/lib/envmap.sh"
# shellcheck source=lib/pwrule.sh
. "$ROOT/ops/lib/pwrule.sh"
# 今動いている版（api・web・worker のタスク定義とイメージ）の読み方。仕掛けだけの計画（--fault-only。X12）が使う
# shellcheck source=lib/running.sh
. "$ROOT/ops/lib/running.sh"
envmap_load || { echo "エラー: 環境とアカウントの対応表（ops/envs.conf）を読めない" >&2; exit 2; }
ALL="master team1 team2 team3 team4 team5 team6"
PLAN_MAX_AGE_MIN=${PLAN_MAX_AGE_MIN:-120}   # これより古い計画は反映しない（作り直す）
export AWS_REGION=ap-northeast-1 AWS_PAGER="" MSYS_NO_PATHCONV=1

# terraform.exe（Windows 版）は Git Bash の /c/... のパスを読めない（12/1 に計画を書き出せなかった）→ C:\... に変えて渡す
native_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s\n' "$1"; fi; }

say() { printf '%s\n' "$*"; }
die() { printf 'エラー: %s\n' "$*" >&2; exit 2; }

usage() {
  cat <<'EOF'
使い方: ops/teams.sh <コマンド> [環境...] [オプション]
  環境: master team1 team2 team3 team4 team5 team6（status・gone・admin-list・rotation は all も可）

  status       [環境|all]                 状態を表で見る（見るだけ）
  plan         <環境...> --tag <タグ> [--ip <x.x.x.x/32[,…]>]   立てる・変える計画を作って検査（見るだけ）
  plan         <環境...> --fault-only [--ip …]   仕掛け（TF_VAR_faults）・見張りだけを変える計画。版は今動いている版に固定する
                                          （--tag は付けない。版が変わる計画・参加者の自動反映の版を戻す計画は NG。反映の前に版が変わっていれば apply が止まる。X12）
  plan         <環境...> --tag <タグ> --fault-change [--ip …]   障害を入れる計画（final-check-1213 手順4b）。TF_VAR_faults を必ず指定。
                                          変更を仕掛けの許可リスト（ops/lib/check-fault-plan.cjs）と照合し、1件でも外れれば NG
  plan-destroy <環境...> [--ip ...]        消す計画を作って検査（見るだけ）
  apply        <環境=計画の番号...>       見せた計画だけを反映（藤原さんか小鷹さんの OK の後だけ。all 不可）
  apply        --replace-participant-release <環境=計画の番号>   参加者 CI/CD の稼働版を意図して置き換える（1チームのみ）
  gone         <環境|all>                 消えたかを種類ごとに直接確かめる（見るだけ）
  admin-add    <ユーザー名> <環境...>     管理ユーザーを作る（仮パスワードを1回だけ入力・表示しない）
  admin-list   [環境|all]                 管理ユーザーの一覧
  admin-remove <ユーザー名> <環境...>     管理ユーザーを消す
  rotation     [環境|all]                 DB パスワードの自動変更が止まっているかを見る（見るだけ）
  rotation-off <環境...>                  DB パスワードの自動変更を止める（大会用に立てた後に毎回。all 不可）
  summary      [環境|all]                 仕掛け・見張りの今の設定（state の出力 faults_summary・watch_summary）を1行ずつ（見るだけ。ops/contest-status.sh が使う）
EOF
  exit 2
}

envdir() {
  case "$1" in
    master) echo "$ROOT/infra/master" ;;
    team[1-6]) echo "$ROOT/infra/teams/$1" ;;
    *) return 1 ;;
  esac
}

# 環境の名前を確かめて並べる。allow_all=1 なら all（と省略）を全部に展開
parse_envs() {
  local allow_all=$1; shift
  local out=() e
  if [ $# -eq 0 ] || [ "$*" = all ]; then
    [ "$allow_all" = 1 ] || die "環境を名前で指定してください（all は使えない）: $ALL"
    echo "$ALL"; return
  fi
  for e in "$@"; do
    [ "$e" = all ] && die "all は他の名前と混ぜられない・このコマンドでは使えない"
    envdir "$e" >/dev/null || die "知らない環境: $e（$ALL）"
    case " ${out[*]-} " in *" $e "*) die "同じ環境が2回: $e" ;; esac
    out+=("$e")
  done
  echo "${out[*]}"
}

# 運営アカウント（state・ECR）と、指定した各環境のアカウントに、対応表どおり入れているかを確かめる。
# 1つでも違えば何もせずに止める（別のアカウントを調べて「0件＝消えた」と誤らないため。docs/plan-accounts.md P1）
need_login() {
  local n msg bad=0
  for n in ops "$@"; do
    msg=$(envmap_check "$n") || { say "止めました: $msg"; bad=1; }
    [ "$n" = ops ] || msg=$(remote_ok "$n") || { say "止めました: $msg"; bad=1; }
  done
  [ "$bad" = 0 ] || exit 2
}

# ---------- 2つの認証（チーム別アカウント案。docs/plan-accounts.md P2） ----------
# state とロックは運営アカウント（ops 行）の認証、資源は配備先アカウントの認証で動かす。
# 配備先が運営アカウントと同じ環境（今の全部）は、state の置き場も資源も今までと同じ（-var は既定値と同じ値を渡す）。
is_remote() { [ "$(envmap_get "$1" account)" != "$(envmap_get ops account)" ]; }
# 運営アカウントの外に置ける形かを確かめる（だめなら理由を出して 1）
remote_ok() {
  local e=$1
  is_remote "$e" || return 0
  case "$e" in team[1-6]) ;; *) echo "$e は運営アカウントの外に置けない（チーム環境だけ。master は見本なので運営アカウント）"; return 1 ;; esac
  [ "$(envmap_get "$e" profile)" != - ] || { echo "$e: 運営アカウントの外の環境はプロファイルを書く（「-」だと state の認証で資源を作りにいく）"; return 1; }
  [ "$(envmap_get "$e" region)" = ap-northeast-1 ] || { echo "$e: リージョンは ap-northeast-1 だけ（Terraform の provider が東京決め打ち）"; return 1; }
  return 0
}
# state の置き場（S3 のキー）。チーム別アカウント案は別のキー（今の teams/teamN は単一アカウント案のまま触らない）。
# キーにアカウント ID を入れる：同じ teamN を別のアカウントに差し替えたときに、前のアカウントの state を使わない（12/5 GPT の指摘）
state_key() { envmap_state_key "$1"; }
# terraform を呼ぶ。state 側の認証は運営アカウント（ops 行）のプロファイル
tf_in() {
  local e=$1; shift
  local -a ev=()
  local op; op=$(envmap_get ops profile)
  [ "$op" = - ] || ev+=("AWS_PROFILE=$op")
  env ${ev[@]+"${ev[@]}"} "$TF" "$@"
}
# 計画に渡す配備先（資源を作るアカウント・その認証・アプリの置き場のアカウント）。対応表から決めた値を、チーム環境では毎回 -var で明示する。
# -var は tfvars・環境変数 TF_VAR_* より強いので、手元に別の値があっても、表に出したアカウントと計画先が食い違わない（12/5 GPT の指摘）
tf_target_vars() {
  local e=$1
  case "$e" in team[1-6]) ;; *) return 0 ;; esac   # master は運営アカウントだけ（変数を持たない）
  local prof="" reg=""
  if is_remote "$e"; then prof=$(envmap_get "$e" profile); reg=$(envmap_get ops account); fi
  printf '%s\n' -var "account_id=$(envmap_get "$e" account)" -var "aws_profile=$prof" -var "registry_account_id=$reg"
}
# 手元の変数ファイル（terraform.tfvars・*.auto.tfvars）があれば止める（どの値が効いたかを、表と計画で食い違わせない）
tfvars_files() { (cd "$1" && ls -1 terraform.tfvars terraform.tfvars.json ./*.auto.tfvars ./*.auto.tfvars.json 2>/dev/null); }

# terraform の作業フォルダを用意（init の出力はログへ）
# 毎回 -reconfigure で、対応表どおりの state のキーに付け直す（単一⇔チーム別を切り替えた後に、前のキーのまま動かない）。
# -reconfigure は state を移さない（どちらのキーの state も消えない）
tf_init() {
  local e=$1 d; d=$(envdir "$e")
  mkdir -p "$OUT/$e"
  local why; why=$(remote_ok "$e") || { echo "$why" >"$OUT/$e/init.txt"; return 1; }
  # 環境変数で state の置き場・変数を変えられると、計画の記録（state_key）との照合をすり抜ける
  local tv; tv=$(env | grep -oE '^(TF_WORKSPACE|TF_CLI_ARGS[A-Za-z_]*)=' | tr -d = | tr '\n' ' ')
  [ -z "$tv" ] || { echo "terraform の環境変数がある（$tv）。state の置き場や変数が変わるので、外してから" >"$OUT/$e/init.txt"; return 1; }
  why=$(tfvars_files "$d")
  [ -z "$why" ] || { echo "変数ファイルがある（$d の $(echo $why)）。道具は対応表の値だけで計画する。退避してから" >"$OUT/$e/init.txt"; return 1; }
  local -a bc=(); is_remote "$e" && bc=("-backend-config=key=$(state_key "$e")")
  (cd "$d" && tf_in "$e" init -input=false -no-color -reconfigure ${bc[@]+"${bc[@]}"} >"$OUT/$e/init.txt" 2>&1)
}

# state の鍵（S3 の lockfile）の場所
lock_key() { echo "$(state_key "$1").tflock"; }
STATE_BUCKET=travel-pulse-tfstate-$(envmap_get ops account)
# Terraform の state の置き場（各 versions.tf の backend の bucket）と、対応表の ops 行が同じか。
# 違えば鍵を別のバケットで探して「鍵なし」と黙って言うので、何もせずに止める（敵対的レビューの指摘）
for _vf in "$ROOT/infra/master/versions.tf" "$ROOT"/infra/teams/team*/versions.tf; do
  grep -qE "^[[:space:]]*bucket[[:space:]]*=[[:space:]]*\"$STATE_BUCKET\"" "$_vf" 2>/dev/null \
    || { echo "エラー: 対応表の ops のアカウントと、Terraform の state の置き場（$_vf の bucket）が違う（$STATE_BUCKET）" >&2; exit 2; }
done
unset _vf
# 鍵の有無。戻り値 0=鍵あり（掛けた時刻を出す） 1=鍵なし 2=分からない
# 「無い」は 404 のときだけ。ログイン切れ・通信・権限の失敗を「鍵なし」と取り違えない（レビューで指摘）
# ID は force-unlock に要るので runbook の手順で見る
lock_of() {
  local out err="$OUT/$1/lock.err"; mkdir -p "$OUT/$1"
  if out=$(aws_in ops s3api head-object --bucket "$STATE_BUCKET" --key "$(lock_key "$1")" --query LastModified --output text 2>"$err"); then
    echo "${out:-?}"; return 0
  fi
  grep -qE '\(404\)|Not Found' "$err" && return 1
  return 2
}

stop_if_errored() {
  local e d bad=0 l rc
  for e in "$@"; do
    d=$(envdir "$e")
    if [ -f "$d/errored.tfstate" ]; then
      say "止めました: $e に errored.tfstate がある（前回の反映で state を保存できなかった）。docs/master-runbook.md 7章「消すのが途中で失敗したら」へ"
      bad=1
    fi
    # 鍵が残っている＝他の端末・Actions で動いているか、前回の反映が途中で止まった（12/1：セッションが切れて残った）
    l=$(lock_of "$e"); rc=$?
    case $rc in
      0) say "止めました: $e の state に鍵が掛かっている（$l から）。他で terraform が動いていないか確かめ、途中で止まったものなら docs/master-runbook.md 7章の 0〜2（鍵を外すのは藤原さんか小鷹さんの OK の後）"; bad=1 ;;
      1) ;;
      *) say "止めました: $e の state の鍵を確かめられない（$OUT/$e/lock.err）。ログイン・通信を確かめてやり直す"; bad=1 ;;
    esac
  done
  [ "$bad" = 0 ] || exit 1
}

# ---------- plan / plan-destroy ----------
my_ip() {
  local ip
  ip=$(curl -s --max-time 10 https://checkip.amazonaws.com | tr -d '\r\n ')
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "この PC の IP を取れない（--ip x.x.x.x/32 で渡す）"
  echo "$ip/32"
}

# 保存先を先に保護し、同じ端末で同じ環境の計画と反映が重ならないようにする。
lock_plan_workspace() {
  umask 077
  local e d dirs=()
  PLAN_LOCKS=()
  trap 'for dir in "${PLAN_LOCKS[@]}"; do rmdir -- "$dir"; done' EXIT
  for e in "$@"; do
    d="$OUT/$e"
    [ ! -L "$d" ] && mkdir -p -- "$d" || die "$e の計画の保存先を用意できない"
    d=$(native_path "$d") || die "$e の計画の保存先を確かめられない"
    require_plan_git_ignored "$d" || die "$e の計画の保存先は Git 管理外にしてください（$d）"
    dirs+=("$d")
  done
  if [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]]; then
    # PowerShell 7 から起動した Git Bash でも Windows PowerShell の標準モジュールを使う。
    env -u PSModulePath powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass \
      -File "$(native_path "$ROOT/ops/lib/secure-plan-dir.ps1")" "${dirs[@]}" >/dev/null 2>&1 \
      || die "計画の保存先の Windows ACL を確認できない。自分が所有する OneDrive 外のローカル保存先を TP_OPS_OUT に指定してください"
  else
    chmod 700 -- "${dirs[@]}" || die "計画の保存先へのアクセスを制限できない"
  fi
  for e in "$@"; do
    d="$OUT/$e/.plan-lock"
    mkdir -- "$d" 2>/dev/null || die "$e の計画または反映が実行中（$d）"
    PLAN_LOCKS+=("$d")
  done
}

require_plan_git_ignored() {
  local d=$1 checkout tracked
  if checkout=$(LC_ALL=C git -C "$d" rev-parse --is-inside-work-tree 2>&1); then
    [ "$checkout" = true ] && git -C "$d" check-ignore -q -- . || return 1
    tracked=$(git -C "$d" ls-files -- .) || return 1
    [ -z "$tracked" ]
  else
    [[ "$checkout" == "fatal: not a git repository"* ]]
  fi
}

# 保存済みバイナリから作り、JSON の形式を検査してから同じディレクトリ内で公開する。
# Terraform / Node の生のエラーには機密値が入ることがあるため記録しない。
write_plan_json() (
  umask 077
  local e=$1 source=$2 d tmp dest
  d=$(envdir "$e") || return 1
  dest="$OUT/$e/plan.json"
  rm -f -- "$dest" "$OUT/$e/plan-json.err" "$OUT/$e"/.plan-json.* || return 1
  tmp=$(mktemp "$OUT/$e/.plan-json.XXXXXX") || return 1
  trap 'rm -f -- "$tmp"' EXIT
  cd "$d" || return 1
  if ! tf_in "$e" show -json -no-color "$(native_path "$source")" >"$tmp" 2>/dev/null; then
    printf '%s\n' 'terraform show に失敗しました。' >"$OUT/$e/plan-json.err"
    return 1
  fi
  if ! node -e '
    try {
      const fs = require("node:fs");
      const file = process.argv[1];
      const json = fs.readFileSync(file, "utf8").trimStart();
      const plan = JSON.parse(json);
      if (typeof plan?.format_version !== "string" || !/^1\.\d+$/.test(plan.format_version) ||
          plan.errored === true || plan.complete === false) process.exit(1);
      if (!Array.isArray(plan.resource_changes)) {
        const outputs = plan.output_changes;
        const hasOutputs = outputs && typeof outputs === "object" && !Array.isArray(outputs) && Object.keys(outputs).length > 0;
        // Terraform は対象資源がない計画で resource_changes を省略する。既知の空計画の形式だけを補完する。
        if (Object.hasOwn(plan, "resource_changes") || plan.complete !== true || plan.errored !== false ||
            plan.action_invocations || plan.deferred_changes || plan.deferred_action_invocations ||
            !(plan.applyable === false || (plan.applyable === true && hasOutputs))) process.exit(1);
        fs.writeFileSync(file, "{\"resource_changes\":[]," + json.slice(1));
      }
    } catch { process.exit(1); }
  ' "$(native_path "$tmp")" 2>/dev/null; then
    printf '%s\n' '計画の JSON の形式を検証できません。' >"$OUT/$e/plan-json.err"
    return 1
  fi
  chmod 600 -- "$tmp" && mv -f -- "$tmp" "$dest" || return 1
  rm -f -- "$OUT/$e/plan-json.err"
)

# 表に出す計画の番号は SHA-256 の先頭8文字。反映時は記録した SHA-256 全体も照合する。
plan_hash() { sha256sum -- "$1" | cut -d' ' -f1; }

discard_plan_json() { rm -f -- "$OUT/$1/plan.json" "$OUT/$1"/.plan-json.*; }

# 計画の文字（plan.txt）を検査して1行の結果にする
#   出力: 作る 変える 消す 置き換え 他の環境名 NAT 判定 理由
# 課題の仕掛けの設定（JSON）の項目名が infra/modules/app-env/faults.tf の faults と合うか（打ち間違いは Terraform では黙って捨てられる）
faults_keys_ok() {
  node -e '
    const ok = new Set(["cpu_steal","worker_slow","db_delay","cache_delay","db_maxconn","queue_retry","alb_strict","no_watch","waste","pin_count"]);
    let v; try { v = JSON.parse(process.argv[1]); } catch { process.exit(1); }
    if (!v || typeof v !== "object" || Array.isArray(v)) process.exit(1);
    for (const k of Object.keys(v)) if (!ok.has(k)) { console.error("知らない項目: " + k); process.exit(1); }
  ' "$1"
}

# 運営の見張り（watch。infra/modules/app-env/watch.tf・docs/watch.md）の設定（JSON）の項目名が合うか（閾値の項目名も）
watch_keys_ok() {
  node -e '
    const ok = new Set(["on","tag","start","end","thresholds","sale_start","sale_end","writes","freeze_logins","freeze_from","freeze_until"]);
    const th = new Set(["minRequests","slowP95Sec","errorRatePct","minErrors","queueLagSec","queueWindowMin","logBytesPerHour","saleGraceMin","complaintsPerSymptom","maxComplaintsPerRun","normalPerRun","inquiryPerMin","sendBudgetSec"]);
    let v; try { v = JSON.parse(process.argv[1]); } catch { process.exit(1); }
    if (!v || typeof v !== "object" || Array.isArray(v)) process.exit(1);
    for (const k of Object.keys(v)) if (!ok.has(k)) { console.error("知らない項目: " + k); process.exit(1); }
    const t = v.thresholds ?? {};
    if (!t || typeof t !== "object" || Array.isArray(t)) process.exit(1);
    for (const k of Object.keys(t)) if (!th.has(k)) { console.error("知らない閾値: " + k); process.exit(1); }
  ' "$1"
}
# 見張りが on なら、その版（tag）を出す（off・読めないときは何も出さない）
watch_on_tag() {
  node -e 'try { const v = JSON.parse(process.argv[1] || "{}"); if (v && v.on === true && typeof v.tag === "string") console.log(v.tag); } catch {}' "$1"
}

check_plan() {
  local e=$1 mode=$2 tag=$3 fo=${4:-0} fc=${5:-0} f="$OUT/$1/plan.txt" rc
  rc=$(cat "$OUT/$e/plan.rc" 2>/dev/null || echo 1)
  if [ "$rc" != 0 ]; then echo "- - - - - - NG 計画を作れない（$f）"; return; fi
  local add=0 chg=0 del=0 line
  if line=$(grep -E '^Plan: [0-9]+ to add, [0-9]+ to change, [0-9]+ to destroy' "$f"); then
    add=$(sed -E 's/^Plan: ([0-9]+) to add.*/\1/' <<<"$line")
    chg=$(sed -E 's/.* ([0-9]+) to change.*/\1/' <<<"$line")
    del=$(sed -E 's/.* ([0-9]+) to destroy.*/\1/' <<<"$line")
  # 資源は変わらず出力だけ変わる計画（新しい output を足した直後など）は「Plan:」の行が出ない＝作る・変える・消すは0
  elif ! grep -q 'No changes\.' "$f" && ! grep -q '^Changes to Outputs:' "$f"; then
    echo "- - - - - - NG 計画の件数が読めない（$f）"; return
  fi
  local rep; rep=$(grep -cE '^ *# .* (must|will) be replaced' "$f")
  # データを持つ物（DB・キャッシュ・ユーザープール＝管理ユーザーごと・キュー）を消す・置き換える
  local loss; loss=$(grep -E '^ *# (.*\.)?(aws_db_instance|aws_elasticache_replication_group|aws_cognito_user_pool|aws_sqs_queue)\.[^ ]* ((must|will) be replaced|will be destroyed)' "$f" \
    | sed -E 's/^ *# (module\.env\.)?([^ ]*) .*/\2/' | paste -sd, -)
  # 画面に入れる送信元から外れる IP（allowed_cidrs の for_each の鍵）
  local drop; drop=$(grep -oE 'ingress_rule\.[a-z_]+\["[0-9./]+"\] (will be destroyed|must be replaced)' "$f" \
    | sed -E 's/.*\["([0-9./]+)"\].*/\1/' | sort -u | paste -sd, -)
  # 他の環境の名前（tp-<名前> と Stack タグ "<名前>"）が出ていないか
  local other=0 o n
  for o in $ALL; do
    [ "$o" = "$e" ] && continue
    n=$(grep -cE "tp-${o}([^0-9a-z]|$)|\"${o}\"" "$f")
    other=$((other + n))
  done
  local nat; nat=$(grep -cE '^ *# .*aws_nat_gateway.* will be created' "$f")
  # 入口のパスワード（edge_auth）を外す・作り直す。CloudFront を作り直すと参加者の URL が変わり、KVS を作り直すと登録したパスワードが消える
  # （TF_VAR_edge_auth=true を付け忘れて計画すると、ここに出る。docs/edge-auth.md）
  local edge; edge=$(grep -E '^ *# (.*\.)?(aws_cloudfront_distribution|aws_cloudfront_key_value_store)\.[^ ]* ((must|will) be replaced|will be destroyed)' "$f" \
    | sed -E 's/^ *# (module\.env\.)?([^ ]*) .*/\2/' | paste -sd, -)
  # 課題の仕掛け（faults。docs/contest-register.md）が変わるか：出力 faults_summary の前後（off は空）。初めて出力が付く「+ faults_summary = ""」は変化なし
  local fch; fch=$(grep -E '^ *[~+-] faults_summary += ' "$f" | grep -vE '^ *\+ faults_summary += ""$' | sed -E 's/^ *[~+-] faults_summary += //' | head -1)
  # 運営の見張り（watch）が変わるか：出力 watch_summary の前後（off は空）
  local wch; wch=$(grep -E '^ *[~+-] watch_summary += ' "$f" | grep -vE '^ *\+ watch_summary += ""$' | sed -E 's/^ *[~+-] watch_summary += //' | head -1)
  local verdict=OK why=""
  if [ ! -s "$OUT/$e/plan.json" ]; then
    verdict=NG; why+="計画の中身（JSON）を読めない（$OUT/$e/plan-json.err） "
  fi
  if [ "$other" -gt 0 ]; then verdict=NG; why+="他の環境の名前が$other件 "; fi
  if [ "$mode" = create ]; then
    [ "$nat" -gt 0 ] && { verdict=NG; why+="NAT を作る（費用。kodaka-agenda C1） "; }
    # 版の入れ替えの「要確認」に埋もれさせない。データが消える変更は道具では反映しない（手順書で、理由を書いて人が判断）
    [ -n "$loss" ] && { verdict=NG; why+="データが消える（$loss） "; }
    [ -n "$edge" ] && { verdict=NG; why+="入口のパスワードを外す・作り直す（$edge。on のままなら TF_VAR_edge_auth=true を付けて計画し直す） "; }
    if [ -n "$drop" ]; then [ "$verdict" = OK ] && verdict=要確認; why+="送信元から外れる IP（$drop） "; fi
    if [ "$del" -gt 0 ] && [ "$verdict" = OK ]; then verdict=要確認; why+="消す・置き換えを含む "; fi
    # ECS のサービスが Terraform の外で別のタスク定義に向いていて、計画がそれを Terraform の版へ戻す
    # （参加者の自動反映の版を運営の版へ戻す。docs/participant-deploy.md「state とのずれ」）。版の入れ替えの計画では「(known after apply)」になるので出ない
    local back; back=$(grep -E '^ *~ task_definition += "arn:[^"]*" -> "arn:' "$f" | sed -E 's/.*task-definition\/([^"]*)" -> .*/\1/' | paste -sd, -)
    if [ -n "$back" ]; then
      if [ "$fo" = 1 ] || [ "$fc" = 1 ]; then verdict=NG; why+="仕掛けの計画なのに ECS の版を Terraform の版へ戻す（今 $back。参加者の版が消える） "
      else [ "$verdict" = OK ] && verdict=要確認; why+="ECS の版を Terraform の版へ戻す（今 $back。参加者の自動反映の版を戻す？） "; fi
    fi
    # 仕掛けだけの計画（X12）：アプリのコンテナ（api・web・worker）のイメージは前も後も固定した版だけ。仕掛けの同居コンテナ（proxy・agent）は仕掛けの版。
    # 計画の文字ではなく中身（terraform show -json）をコンテナの名前で見る。文字の「~ image = 前 -> 後」は並び順の突き合わせで、
    # 同居コンテナの版の変化もアプリの版の変化に見える（12/11 夜 team6 で正しい計画を NG にした。ops/lib/check-fault-images.cjs）
    if [ "$fo" = 1 ] && [ -s "$OUT/$e/plan.json" ]; then
      local helper; helper=$(cat "$OUT/$e/plan.helper" 2>/dev/null | tr -d '\r')
      local fimg
      if ! fimg=$(node "$(native_path "$ROOT/ops/lib/check-fault-images.cjs")" "$(native_path "$OUT/$e/plan.json")" "$tag" "$helper" "$(envmap_get ops account)" 2>/dev/null); then
        verdict=NG; why+="$(sed 1d <<<"$fimg" | tr '\n' ' ')"
        [ -n "$(sed 1d <<<"$fimg")" ] || why+="仕掛けだけの計画の版の検査が動かない "
      fi
    fi
    # 障害を入れる計画（--fault-change。手順4b）：変更を1件ずつ仕掛けの許可リストと照合する（「要確認」だけでは許可した削除と想定外の変更を区別できない。12/12 GPT 3回目）
    if [ "$fc" = 1 ] && [ -s "$OUT/$e/plan.json" ]; then
      local fpl
      if fpl=$(node "$(native_path "$ROOT/ops/lib/check-fault-plan.cjs")" "$(native_path "$OUT/$e/plan.json")" "$tag" "$(cat "$OUT/$e/plan.helper" 2>/dev/null | tr -d '\r')" "$(envmap_get ops account)" "${TF_VAR_faults:-}" 2>/dev/null); then
        why+="仕掛けの許可リストどおり（$(sed 1d <<<"$fpl" | tr -d ' ')） "
      else
        verdict=NG; why+="仕掛けの許可リストに無い変更：$(sed 1d <<<"$fpl" | tr -d '\r' | paste -sd'/' -) "
        [ -n "$(sed 1d <<<"$fpl")" ] || why+="許可リストの検査が動かない "
      fi
    fi
    if [ -n "$fch" ]; then [ "$verdict" = OK ] && verdict=要確認; why+="課題の仕掛けが変わる（${fch// /}） "; fi
    if [ -n "$wch" ]; then [ "$verdict" = OK ] && verdict=要確認; why+="運営の見張りが変わる（${wch// /}） "; fi
    if [ -n "$tag" ] && [ "$add" -gt 0 ] && ! grep -q ":$tag\"" "$f"; then
      [ "$verdict" = OK ] && verdict=要確認; why+="タグ $tag が計画に見えない "
    fi
  else
    if [ "$add" -gt 0 ] || [ "$chg" -gt 0 ]; then verdict=NG; why+="消す計画なのに作る・変えるがある "; fi
  fi
  echo "$add $chg $del $rep $other $nat $verdict ${why:--}"
}

cmd_plan() {
  local mode=$1; shift
  local tag="" ip="" args=() fo=0 fc=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --tag) tag=${2-}; shift 2 ;;
      --fault-only) fo=1; shift ;;
      --fault-change) fc=1; shift ;;
      --ip) ip=${2-}; shift 2 ;;
      -*) die "知らないオプション: $1" ;;
      *) args+=("$1"); shift ;;
    esac
  done
  [ ${#args[@]} -gt 0 ] || die "環境を指定してください: $ALL"
  [ "$fc" = 0 ] || [ "$mode" = create ] || die "--fault-change は plan だけ（plan-destroy には付けない）"
  local envs; envs=$(parse_envs 0 "${args[@]}") || exit 2
  # 仕掛けだけの計画（X12）：版は今動いている版（api・web・worker）を読んで固定する。--tag は付けさせない（参加者の版を指定し忘れて消さない）
  declare -A pin_tag=() pin_state=()
  if [ "$fo" = 1 ]; then
    [ "$mode" = create ] || die "--fault-only は plan だけ（plan-destroy には付けない）"
    [ "$fc" = 0 ] || die "--fault-only と --fault-change は一緒に付けない（4b の障害を入れる計画は --tag と --fault-change）"
    [ -z "$tag" ] || die "--fault-only には --tag を付けない（今動いている版を自動で読んで固定する）"
    need_login $envs
    local pe st t imgs bad_pin=0
    for pe in $envs; do
      st=$(running_state "$pe") || { say "止めました: $pe の今の版（api・web・worker のタスク定義とイメージ）を読めない。ログイン・環境が立っているかを確かめる"; bad_pin=1; continue; }
      imgs=$(awk '{ print $1 " " $3 }' <<<"$st")
      if ! from_ops_registry "$imgs" || ! awk -v reg="$(envmap_get ops account).dkr.ecr." '
          { r = ($1 == "web") ? "travel-pulse/web:" : "travel-pulse/api:"; if (index($2, reg) == 0 || index($2, r) == 0) bad = 1 } END { exit bad }' <<<"$imgs"; then
        say "止めました: $pe は運営の置き場の外の版で動いている（$(tr '\n' ' ' <<<"$imgs")。参加者の自動反映の版）。Terraform の計画はこの版を表せず、反映すると参加者の版が消える。人が確かめる"; bad_pin=1; continue
      fi
      t=$(tags_of "$imgs")
      if [ "$(grep -c . <<<"$t")" != 1 ]; then say "止めました: $pe の api・web・worker の版がそろっていない（$(tr '\n' ' ' <<<"$imgs")）。版がそろってから（仕掛けだけの計画は版を変えない）"; bad_pin=1; continue; fi
      [[ "$t" =~ ^(p-team[1-6]-)?[0-9a-f]{7,40}$ ]] || { say "止めました: $pe の今の版のタグ $t がイメージのタグの形でない"; bad_pin=1; continue; }
      if [[ "$t" =~ ^p-(team[1-6])- ]] && [ "${BASH_REMATCH[1]}" != "$pe" ]; then say "止めました: $pe で別のチームの参加者の版 $t が動いている。人が確かめる"; bad_pin=1; continue; fi
      pin_tag[$pe]=$t; pin_state[$pe]=$(tr '\n' ';' <<<"$st")
      say "$pe の今の版 $t に固定する（api・web・worker）"
    done
    [ "$bad_pin" = 0 ] || exit 2
  elif [ "$mode" = create ]; then
    if [ "$fc" = 1 ] && [ -z "${TF_VAR_faults:-}" ]; then
      die "--fault-change には TF_VAR_faults（入れる仕掛け）を必ず指定する（引き継いだ設定では許可リストを決められない）"
    fi
    [[ "$tag" =~ ^(p-team[1-6]-)?[0-9a-f]{7,40}$ ]] || die "--tag にイメージのタグ（コミットの短い番号。参加者の版は p-teamN-<番号>）を指定してください（仕掛けだけを変えるなら --fault-only）"
    # 参加者の版（p-teamN-…。ops/participant-deploy.sh が作る）は、そのチームの環境にだけ入れる
    if [[ "$tag" =~ ^p-(team[1-6])- ]]; then
      local pe=${BASH_REMATCH[1]} x
      for x in "${args[@]}"; do [ "$x" = "$pe" ] || die "参加者の版 $tag は $pe 専用（$x には入れない）"; done
    fi
  fi
  if [ -z "$ip" ]; then ip=$(my_ip) || exit 2; fi
  # 複数の送信元はカンマで並べる（--ip 1.2.3.4/32,5.6.7.8/32）。並べなかった IP は画面に入れなくなる
  local cidrs="" c
  for c in ${ip//,/ }; do
    [[ "$c" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/32$ ]] || die "--ip は x.x.x.x/32 の形で（複数はカンマで並べる）: $c"
    cidrs+="${cidrs:+,}\"$c\""
  done
  [ -n "$cidrs" ] || die "--ip が空"
  if [ -n "${TF_VAR_faults:-}" ]; then
    faults_keys_ok "$TF_VAR_faults" || die "TF_VAR_faults が読めないか、知らない項目がある（docs/contest-register.md の項目名だけ）: $TF_VAR_faults"
  fi
  if [ -n "${TF_VAR_watch:-}" ]; then
    watch_keys_ok "$TF_VAR_watch" || die "TF_VAR_watch が読めないか、知らない項目がある（on・tag・start・end・thresholds・sale_start・sale_end・writes・freeze_logins・freeze_from・freeze_until だけ。docs/watch.md）: $TF_VAR_watch"
  fi
  need_login $envs
  lock_plan_workspace $envs
  stop_if_errored $envs
  if [ "$mode" = create ]; then
    local r ct
    for e in $envs; do
      ct=${pin_tag[$e]:-$tag}
      for r in api web; do
        aws_in ops ecr describe-images --repository-name "travel-pulse/$r" --image-ids "imageTag=$ct" --query 'imageDetails[0].imageTags' --output text >/dev/null 2>&1 \
          || die "イメージ置き場（travel-pulse/$r）にタグ $ct が無い（master-runbook 2. で置く）"
      done
    done
  fi
  # 前の計画は消す（古い計画を間違えて反映しない）
  local e
  for e in $envs; do
    discard_plan_json "$e" && rm -f -- "$OUT/$e"/plan.{bin,meta,meta.new,rc,txt,helper} "$OUT/$e"/{plan-json,plan-ecs,fault-images}.err \
      || die "$e の古い計画を削除できない"
  done
  say "計画を作っています（$mode・$envs）…"
  local destroy_flag=""; [ "$mode" = destroy ] && destroy_flag=-destroy
  for e in $envs; do
    (
      d=$(envdir "$e")
      tf_init "$e" || { echo 1 >"$OUT/$e/plan.rc"; cp "$OUT/$e/init.txt" "$OUT/$e/plan.txt"; exit; }
      mapfile -t tv < <(tf_target_vars "$e")
      cd "$d" || { echo 1 >"$OUT/$e/plan.rc"; exit; }
      # 課題の仕掛け（faults）：TF_VAR_faults を指定しなければ、今の設定（state の faults_json）を引き継ぐ（付け忘れで外さない）
      # 「初めて立てる・出力が無い前の版の state」（既定＝off で計画してよい）と「state を読めない」（止める）を分ける（12/10 GPT のレビュー⑫：
      # 読めないのに既定で計画すると、仕掛けが黙って外れる）。出力は -json でまとめて読む（無い出力は「無い」と分かり、読めなければ失敗する）
      if [ "$mode" = create ] && { [ -z "${TF_VAR_faults:-}" ] || [ -z "${TF_VAR_fault_helper_tag:-}" ]; }; then
        if ! oj=$(tf_in "$e" output -json 2>"$OUT/$e/output.err") || ! carried=$(node -e '
            const o = JSON.parse(process.argv[1] || "null");
            if (!o || typeof o !== "object" || Array.isArray(o)) process.exit(1);
            const v = (k) => (o[k] && typeof o[k].value === "string" ? o[k].value : "");
            process.stdout.write(v("faults_json") + "\n" + v("fault_helper_tag") + "\n");' "$oj" 2>>"$OUT/$e/output.err"); then
          # 仕掛けを明示していて版（fault_helper_tag）だけ読めないなら、引き継がずに進む（要る組み合わせは faults.tf の検査が止める）
          if [ -n "${TF_VAR_faults:-}" ]; then carried=$'\n'; else
          { echo "止めました: 今の仕掛けの設定（state の出力 faults_json）を読めない。既定（off）で計画すると仕掛けが黙って外れるので計画しない。"
            echo "  ログイン・state の置き場を確かめて流し直す。外すつもりなら TF_VAR_faults='{}' を明示する。"; cat "$OUT/$e/output.err"; } >"$OUT/$e/plan.txt"
          echo 1 >"$OUT/$e/plan.rc"; exit
          fi
        fi
        fj=$(sed -n 1p <<<"$carried" | tr -d '\r'); fh=$(sed -n 2p <<<"$carried" | tr -d '\r')
        [ -z "${TF_VAR_faults:-}" ] && [ -n "$fj" ] && export TF_VAR_faults="$fj"
        [ -z "${TF_VAR_fault_helper_tag:-}" ] && [ -n "$fh" ] && export TF_VAR_fault_helper_tag="$fh"
      fi
      # 仕掛けの同居コンテナの版（仕掛けだけの計画の検査で、アプリの版と見分ける）
      printf '%s\n' "${TF_VAR_fault_helper_tag:-}" >"$OUT/$e/plan.helper"
      # 運営の見張り（watch）：TF_VAR_watch を指定しなければ、今の設定（state の watch_json）を引き継ぐ（版の入れ替えで黙って止めない）。
      # 仕掛けと同じく、出力が無い（初めて・前の版の state）は既定（off）でよいが、state を読めないときは止める（黙って見張りを外さない）
      if [ -z "${TF_VAR_watch:-}" ] && [ "$mode" = create ]; then
        if ! wo=$(tf_in "$e" output -json 2>"$OUT/$e/output.err") || ! wj=$(node -e '
            const o = JSON.parse(process.argv[1] || "null");
            if (!o || typeof o !== "object" || Array.isArray(o)) process.exit(1);
            process.stdout.write(o.watch_json && typeof o.watch_json.value === "string" ? o.watch_json.value : "");' "$wo" 2>>"$OUT/$e/output.err"); then
          { echo "止めました: 今の見張りの設定（state の出力 watch_json）を読めない。既定（off）で計画すると見張りが黙って外れるので計画しない。"
            echo "  ログイン・state の置き場を確かめて流し直す。外すつもりなら TF_VAR_watch='{}' を明示する。"; cat "$OUT/$e/output.err"; } >"$OUT/$e/plan.txt"
          echo 1 >"$OUT/$e/plan.rc"; exit
        fi
        [ -n "$wj" ] && export TF_VAR_watch="$wj"
      fi
      # 見張りが on なら、その版のイメージ（travel-pulse/watch）が置き場にあるか（無いと5分ごとの起動が黙って失敗する）
      wt=$(watch_on_tag "${TF_VAR_watch:-}")
      if [ "$mode" = create ] && [ -n "$wt" ] && ! aws_in ops ecr describe-images --repository-name travel-pulse/watch --image-ids "imageTag=$wt" --query 'imageDetails[0].imageTags' --output text >/dev/null 2>&1; then
        echo "見張りのイメージ置き場（travel-pulse/watch）にタグ $wt が無い（docs/watch.md 9. で置く）" >"$OUT/$e/plan.txt"; echo 1 >"$OUT/$e/plan.rc"; exit
      fi
      tf_in "$e" plan $destroy_flag -input=false -no-color ${tv[@]+"${tv[@]}"} \
        -var "allowed_cidrs=[$cidrs]" -var "image_tag=${pin_tag[$e]:-$tag}" -out="$(native_path "$OUT/$e/plan.bin")" >"$OUT/$e/plan.txt" 2>&1
      prc=$?
      if [ "$prc" = 0 ]; then
        write_plan_json "$e" "$OUT/$e/plan.bin"
      fi
      echo "$prc" >"$OUT/$e/plan.rc"
    ) &
  done
  wait
  say ""
  say "| 環境 | 作る | 変える | 消す | 置き換え | 他の環境名 | NAT | 判定 | 理由 | 計画の番号 |"
  say "|---|---|---|---|---|---|---|---|---|---|"
  local bad=0 r add chg del rep other nat verdict why id hash inspection fingerprint releases applyargs="" replacement_args=()
  for e in $envs; do
    r=$(check_plan "$e" "$mode" "${pin_tag[$e]:-$tag}" "$fo" "$fc")
    read -r add chg del rep other nat verdict why <<<"$r"
    id=-; releases=""
    if [ "$verdict" != NG ] && [ -f "$OUT/$e/plan.bin" ]; then
      if ! inspection=$(participant_releases_to_replace "$e" plan); then
        verdict=NG; why="参加者 CI/CD の稼働版を確かめられない（$OUT/$e/plan-ecs.err）"
      else
        read -r fingerprint releases <<<"$inspection"
        if [ -n "$releases" ]; then
          verdict=要確認; why="$why 参加者 CI/CD の稼働版を置き換える（$releases）"
          { [ "$fo" = 0 ] && [ "$fc" = 0 ]; } || verdict=NG
        fi
      fi
    fi
    if { [ "$verdict" = OK ] || [ "$verdict" = 要確認 ]; } && [ -f "$OUT/$e/plan.bin" ]; then
      hash=$(plan_hash "$OUT/$e/plan.bin") || die "$e の計画の SHA-256 を読めない"
      id=${hash:0:8}
      # 対応表・稼働版と照合する記録はまとめて保存し、書きかけの記録を反映に使わせない。
      printf 'mode=%s\ntag=%s\nip=%s\ncreated=%s\nsummary=%s\nid=%s\naccount=%s\nregion=%s\nstate_key=%s\nsha256=%s\nservice_fingerprint=%s\nfault_only=%s\npin=%s\nparticipant_releases=%s\n' \
        "$mode" "${pin_tag[$e]:-$tag}" "$ip" "$(date +%s)" "$add/$chg/$del" "$id" "$(envmap_get "$e" account)" \
        "$(envmap_get "$e" region)" "$(state_key "$e")" "$hash" "$fingerprint" "$fo" "${pin_state[$e]-}" "$releases" \
        >"$OUT/$e/plan.meta.new" && mv -f -- "$OUT/$e/plan.meta.new" "$OUT/$e/plan.meta" || die "$e の計画の記録を保存できない"
      if [ -n "$releases" ]; then
        replacement_args+=("$e=$id")
      else
        applyargs+=" $e=$id"
      fi
    else
      [ "$verdict" = NG ] || { verdict=NG; why="計画のファイルが無い"; }
      rm -f -- "$OUT/$e/plan.bin"; discard_plan_json "$e"; bad=1
    fi
    say "| $e | $add | $chg | $del | $rep | $other | $nat | $verdict | $why | $id |"
  done
  say ""
  if [ "$fo" = 1 ]; then for e in $envs; do say "仕掛けだけの計画: $e は今の版 ${pin_tag[$e]} に固定（反映の前に版が変わっていれば apply が止まる）"; done
  else say "イメージのタグ: ${tag:--}・画面に入れる送信元: $ip"; fi
  for e in $envs; do say "アカウント: $e → $(envmap_get "$e" account)（$(envmap_get "$e" region)）"; done
  say "計画の全文: $OUT/<環境>/plan.txt"
  if [ "$bad" != 0 ]; then say "NG の環境は反映できません（計画を消しました）"; exit 1; fi
  if [ -n "$applyargs" ]; then
    say "この一覧を藤原さんか小鷹さんに見せて OK をもらってから:  ops/teams.sh apply$applyargs"
  fi
  for r in "${replacement_args[@]}"; do
    say "参加者 CI/CD の稼働版を置き換える承認を得てから:  ops/teams.sh apply --replace-participant-release $r"
  done
}

# 計画の変更対象ごとに、稼働版の指紋と、置き換える参加者版を返す。
# 置き換え先が (known after apply) の場合も、現在のタスク定義とコンテナのイメージを確認する。
participant_releases_to_replace() {
  local e=$1 phase=$2 inspection
  if [[ "$e" == team[1-6] ]]; then
    if ! inspection=$(inspect_service_releases "$e" "$phase" 2>"$OUT/$e/plan-ecs.err"); then
      return 1
    fi
    printf '%s\n' "$inspection"
  else
    printf '%s\n' -
  fi
}

inspect_service_releases() {
  local e=$1 phase=$2 changes service target before current missing image response account region image_repo prefix
  local releases="" facts="" fingerprint
  if ! changes=$(node -e '
    try {
      const plan = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      const services = new Map();
      const arn = (value) => {
        if (value == null) return "-";
        if (typeof value !== "string" || !/^arn:aws:ecs:[a-z0-9-]+:[0-9]{12}:task-definition\/[a-zA-Z0-9_-]+:[0-9]+$/.test(value)) throw new Error();
        return value;
      };
      for (const {type, mode, name, change} of plan.resource_changes) {
        if (mode !== "managed" || type !== "aws_ecs_service" || !["api", "web", "worker"].includes(name)) continue;
        if (change.actions.length === 1 && change.actions[0] === "no-op") continue;
        if (services.has(name) || !change.actions.length ||
            !change.actions.every(action => ["create", "update", "delete"].includes(action))) throw new Error();
        const target = change.actions.includes("delete") || change.after_unknown?.task_definition
          ? "-" : arn(change.after?.task_definition);
        services.set(name, [target, arn(change.before?.task_definition)]);
      }
      for (const [name, [target, before]] of [...services].sort()) console.log([name, target, before].join("\t"));
    } catch { process.exit(1); }
  ' "$(native_path "$OUT/$e/plan.json")" 2>/dev/null); then
    echo '計画の ECS サービス変更を読めない。' >&2
    return 1
  fi
  account=$(envmap_get "$e" account)
  region=$(envmap_get "$e" region)
  while IFS=$'\t' read -r service target before; do
    [ -n "$service" ] || continue
    if response=$(aws_in "$e" ecs describe-services --cluster "tp-$e" --services "$service" \
      --query '[services[0].taskDefinition, failures[0].reason]' --output text 2>&1); then
      IFS=$'\t' read -r current missing <<<"${response//$'\r'/}"
    else
      # 初回構築ではクラスターがまだ存在しない。通信・権限エラーはここに含めない。
      if [[ "$response" != *'(ClusterNotFoundException)'* ]]; then
        echo "$service の ECS サービスを取得できない。" >&2; return 1
      fi
      current=None; missing=MISSING
    fi
    if [ "$current" = None ] && [ "$missing" = MISSING ]; then current=-; fi
    if [ "$phase" = plan ] && [ "$before" != "$current" ]; then
      echo "$service の稼働版が Terraform の計画中に変わりました。" >&2; return 1
    fi
    if [ "$current" = - ]; then facts+="$service -"$'\n'; continue; fi
    prefix="arn:aws:ecs:$region:$account:task-definition/tp-$e-$service:"
    if [ "$missing" != None ] || [[ "$current" != "$prefix"* || ! "${current#"$prefix"}" =~ ^[0-9]+$ ]]; then
      echo "$service のタスク定義を特定できない。" >&2; return 1
    fi
    if ! image=$(aws_in "$e" ecs describe-task-definition --task-definition "$current" \
      --query "taskDefinition.containerDefinitions[?name=='$service'].image | [0]" --output text 2>/dev/null); then
      echo "$service のコンテナイメージを取得できない。" >&2; return 1
    fi
    image=${image//$'\r'/}
    if [ "$image" = None ] || [[ ! "$image" =~ ^[^[:space:]]+$ ]]; then
      echo "$service のコンテナイメージを特定できない。" >&2; return 1
    fi
    facts+="$service $current $image"$'\n'
    [ "$current" != "$target" ] || continue
    image_repo=api; [ "$service" != web ] || image_repo=web
    case "$image" in
      "$account.dkr.ecr.$region.amazonaws.com/participant-$e/$image_repo"[@:]*)
        releases+="${releases:+,}$service=$current" ;;
    esac
  done <<<"$changes"
  fingerprint=$(printf '%s' "$facts" | sha256sum | cut -d' ' -f1) || return 1
  printf '%s\t%s\n' "$fingerprint" "$releases"
}

# ---------- apply ----------
check_apply_releases() {
  local e=$1 replace_release=$2 inspection fingerprint releases approved_releases
  if ! inspection=$(participant_releases_to_replace "$e" apply); then
    say "NG $e: 参加者 CI/CD の稼働版を確かめられない（$OUT/$e/plan-ecs.err）"; return 1
  fi
  read -r fingerprint releases <<<"$inspection"
  approved_releases=$(sed -n 's/^participant_releases=//p' "$OUT/$e/plan.meta")
  if [ "$fingerprint" != "$(sed -n 's/^service_fingerprint=//p' "$OUT/$e/plan.meta")" ] || [ "$releases" != "$approved_releases" ]; then
    say "NG $e: 計画を作った後に参加者 CI/CD の稼働版が変わった（または計画に稼働版の記録が無い）。計画を作り直して見せ直す"; return 1
  fi
  if [ -n "$releases" ] && [ "$replace_release" != 1 ]; then
    say "NG $e: 参加者 CI/CD の稼働版を置き換える。承認済みの場合は --replace-participant-release を指定する"; return 1
  fi
  # 仕掛けだけの計画では、Terraform が直接変更しないサービスも含めて3サービスの版を照合する。
  if [ "$(sed -n 's/^fault_only=//p' "$OUT/$e/plan.meta")" = 1 ]; then
    local pin cur
    pin=$(sed -n 's/^pin=//p' "$OUT/$e/plan.meta")
    if ! cur=$(running_state "$e"); then
      say "NG $e: 今の版を読めない（仕掛けだけの計画は、反映の前に版が変わっていないかを確かめる）。ログインを確かめてやり直す"; return 1
    fi
    if [ "$(tr '\n' ';' <<<"$cur")" != "$pin" ]; then
      say "NG $e: 計画を作った後に動いている版が変わった（計画 ${pin//;/ ／ } → 今 $(tr '\n' ' ' <<<"$cur")）。--fault-only で計画を作り直して見せ直す"; return 1
    fi
  fi
}

cmd_apply() {
  local replace_release=0
  if [ "${1:-}" = --replace-participant-release ]; then
    replace_release=1; shift
    [[ $# -eq 1 && "$1" == team[1-6]=* ]] || die "--replace-participant-release は1チームを指定してください"
  fi
  [ $# -gt 0 ] || die "環境と計画の番号を指定してください（例: apply team1=1a2b3c4d。all は使えない）"
  # 環境=計画の番号。見せた表の番号と、いまある計画が同じときだけ反映する（見せた後に作り直された計画を黙って反映しない）
  local a names=()
  declare -A want=()
  for a in "$@"; do
    [[ "$a" == *=* ]] || die "計画の番号が無い: $a（plan の表の「計画の番号」を 環境=番号 で付ける）"
    names+=("${a%%=*}"); want[${a%%=*}]=${a#*=}
  done
  local envs; envs=$(parse_envs 0 "${names[@]}") || exit 2
  [[ "$PLAN_MAX_AGE_MIN" =~ ^(0|[1-9][0-9]{0,5})$ ]] || die "PLAN_MAX_AGE_MIN が分単位の整数ではない"
  need_login $envs
  lock_plan_workspace $envs
  stop_if_errored $envs
  local e now age mode summary created bad=0 id hash
  now=$(date +%s)
  for e in $envs; do
    if [ ! -f "$OUT/$e/plan.bin" ] || [ ! -f "$OUT/$e/plan.meta" ]; then say "NG $e: 保存した計画が無い（先に plan / plan-destroy）"; bad=1; continue; fi
    hash=$(plan_hash "$OUT/$e/plan.bin")
    id=${hash:0:8}
    if [ "${want[$e]}" != "$id" ] || [ "$(sed -n 's/^id=//p' "$OUT/$e/plan.meta")" != "$id" ] \
      || [ "$(sed -n 's/^sha256=//p' "$OUT/$e/plan.meta")" != "$hash" ]; then
      say "NG $e: 計画の番号が違う（指定 ${want[$e]}・いまの計画 $id）。見せた後に作り直された？ 表を見せ直す"; bad=1; continue
    fi
    if [ "$(sed -n 's/^account=//p' "$OUT/$e/plan.meta")" != "$(envmap_get "$e" account)" ] \
      || [ "$(sed -n 's/^region=//p' "$OUT/$e/plan.meta")" != "$(envmap_get "$e" region)" ] \
      || [ "$(sed -n 's/^state_key=//p' "$OUT/$e/plan.meta")" != "$(state_key "$e")" ]; then
      say "NG $e: 計画を作ったときのアカウント・リージョン・state の置き場が、今の対応表（ops/envs.conf）と違う（または記録が無い古い計画）。計画を作り直して見せ直す"; bad=1; continue
    fi
    created=$(sed -n 's/^created=//p' "$OUT/$e/plan.meta")
    [[ "$created" =~ ^[1-9][0-9]{0,12}$ ]] || { say "NG $e: 計画の作った時刻が読めない"; bad=1; continue; }
    age=$((now - created))
    if [ "$age" -lt 0 ]; then
      say "NG $e: 計画の作成時刻が現在より後。時計を確かめて計画を作り直す"; bad=1; continue
    fi
    if [ "$age" -gt "$((PLAN_MAX_AGE_MIN * 60))" ]; then
      discard_plan_json "$e"
      say "NG $e: 計画が古い（$((age / 60))分前。${PLAN_MAX_AGE_MIN}分まで）。作り直して見せ直す"; bad=1; continue
    fi
    if ! write_plan_json "$e" "$OUT/$e/plan.bin"; then
      say "NG $e: 計画の中身（JSON）を読めない（$OUT/$e/plan-json.err）"; bad=1; continue
    fi
    check_apply_releases "$e" "$replace_release" || bad=1
  done
  [ "$bad" = 0 ] || exit 1
  say "反映します（保存した計画だけ）:"
  for e in $envs; do
    mode=$(sed -n 's/^mode=//p' "$OUT/$e/plan.meta"); summary=$(sed -n 's/^summary=//p' "$OUT/$e/plan.meta")
    created=$(sed -n 's/^created=//p' "$OUT/$e/plan.meta")
    say "  $e: アカウント $(envmap_get "$e" account)（$(envmap_get "$e" region)）・$mode 作る/変える/消す=$summary・タグ $(sed -n 's/^tag=//p' "$OUT/$e/plan.meta")・送信元 $(sed -n 's/^ip=//p' "$OUT/$e/plan.meta")・計画 ${want[$e]}（$(( (now - created) / 60 ))分前に作った）"
  done
  # 前回の結果を残したままだと、途中で止まった反映が「成功」に見える（12/1 に起きた）
  # 計画は反映を始める前に「使用中」へ移す（途中で止まっても、同じ計画をもう一度反映できないように）
  for e in $envs; do
    rm -f -- "$OUT/$e/apply.rc" "$OUT/$e/apply.txt" && mv -f -- "$OUT/$e/plan.bin" "$OUT/$e/plan.inuse.bin" \
      || die "$e の計画を反映用に移せない"
  done
  for e in $envs; do
    (
      d=$(envdir "$e")
      if [ "$(plan_hash "$OUT/$e/plan.inuse.bin")" != "$(sed -n 's/^sha256=//p' "$OUT/$e/plan.meta")" ]; then
        echo "NG $e: 反映用の計画の SHA-256 が一致しない" >"$OUT/$e/apply.txt"; echo 1 >"$OUT/$e/apply.rc"; exit
      fi
      # 一括検査後に別の環境の確認を待っている間も稼働版は変わりうるので、ここで再確認する。
      cd "$d" && check_apply_releases "$e" "$replace_release" >"$OUT/$e/apply.txt" && \
        tf_in "$e" apply -input=false -no-color "$(native_path "$OUT/$e/plan.inuse.bin")" >>"$OUT/$e/apply.txt" 2>&1
      echo $? >"$OUT/$e/apply.rc"
    ) &
  done
  wait
  say ""
  say "| 環境 | 結果 | 内容 |"
  say "|---|---|---|"
  local rc msg
  for e in $envs; do
    rc=$(cat "$OUT/$e/apply.rc" 2>/dev/null || echo 1)
    msg=$(grep -E '^Apply complete' "$OUT/$e/apply.txt" | head -1)
    [ "$rc" = 0 ] && say "| $e | OK | ${msg:-?} |" || { say "| $e | NG | $OUT/$e/apply.txt |"; bad=1; }
    # 使った計画は二度と反映しない
    mv -f "$OUT/$e/plan.inuse.bin" "$OUT/$e/plan.used" 2>/dev/null; rm -f "$OUT/$e/plan.meta"
    discard_plan_json "$e" || bad=1
  done
  stop_if_errored $envs
  [ "$bad" = 0 ] || exit 1
}

# ---------- gone ----------
# 1つの種類を数える。名前は表示する（残っていたら何かが分かるように）
count_line() {
  local label=$1 val=$2
  val=$(tr '\t' ' ' <<<"$val" | sed -E 's/^None$//; s/^ +| +$//g')
  if [ -z "$val" ] || [ "$val" = 0 ]; then echo "    OK  $label 0"; else echo "    NG  $label: $val"; return 1; fi
}

# aws で1つの種類を数える。aws が失敗したら（ログイン切れ・権限・通信・回数制限）「0件＝消えた」にせず NG
# 使い方: chk <表示名> <aws の引数...>。エラーの全文は $ERRF（呼び出し側で決める）
chk() {
  local label=$1 out; shift
  if ! out=$(aws_in "$GONE_ENV" "$@" 2>>"$ERRF"); then echo "    NG  $label: 確かめられない（aws が失敗。$ERRF）"; return 1; fi
  count_line "$label" "$out"
}

gone_one() {
  local e=$1 p="tp-$1" bad=0 d n v sl
  local GONE_ENV=$1   # chk が使う（この環境のアカウントで調べる）
  local ERRF="$OUT/$1/gone.err"; : >"$ERRF"
  d=$(envdir "$e")
  say "== $e"
  if tf_init "$e"; then
    if sl=$(cd "$d" && tf_in "$e" state list 2>>"$ERRF"); then
      count_line "Terraform の記録（state）" "$(grep -c . <<<"$sl")" || bad=1
    else
      say "    NG  Terraform の記録（state）: 読めない（$ERRF）"; bad=1
    fi
  else
    say "    NG  init できない（$OUT/$e/init.txt）"; bad=1
  fi
  local lk rc; lk=$(lock_of "$e"); rc=$?
  case $rc in
    0) say "    NG  state の鍵が残っている（$lk から。master-runbook 7章）"; bad=1 ;;
    1) ;;
    *) say "    NG  state の鍵を確かめられない（$OUT/$e/lock.err）"; bad=1 ;;
  esac
  local vpcs
  if vpcs=$(aws_in "$e" ec2 describe-vpcs --filters "Name=tag:Stack,Values=$e" --query 'Vpcs[].VpcId' --output text 2>>"$ERRF"); then
    count_line "VPC" "$vpcs" || bad=1
  else
    say "    NG  VPC: 確かめられない（aws が失敗。$ERRF）"; bad=1; vpcs=""
  fi
  chk "サブネット" ec2 describe-subnets --filters "Name=tag:Stack,Values=$e" --query 'Subnets[].SubnetId' --output text || bad=1
  chk "セキュリティグループ" ec2 describe-security-groups --filters "Name=tag:Stack,Values=$e" --query 'SecurityGroups[].GroupName' --output text || bad=1
  if [ -n "$(tr -d '[:space:]' <<<"${vpcs/None/}")" ]; then
    chk "ENI（残った VPC の中）" ec2 describe-network-interfaces --filters "Name=vpc-id,Values=$(tr '\t' ',' <<<"$vpcs")" --query 'NetworkInterfaces[].NetworkInterfaceId' --output text || bad=1
  fi
  chk "インターネットゲートウェイ" ec2 describe-internet-gateways --filters "Name=tag:Stack,Values=$e" --query 'InternetGateways[].InternetGatewayId' --output text || bad=1
  chk "EIP" ec2 describe-addresses --filters "Name=tag:Stack,Values=$e" --query 'Addresses[].PublicIp' --output text || bad=1
  chk "NAT" ec2 describe-nat-gateways --filter "Name=tag:Stack,Values=$e" "Name=state,Values=pending,available,deleting" --query 'NatGateways[].NatGatewayId' --output text || bad=1
  chk "RDS" rds describe-db-instances --query "DBInstances[?DBInstanceIdentifier=='$p-db'].DBInstanceStatus" --output text || bad=1
  chk "ElastiCache" elasticache describe-replication-groups --query "ReplicationGroups[?ReplicationGroupId=='$p-cache'].Status" --output text || bad=1
  chk "DB の subnet group" rds describe-db-subnet-groups --query "DBSubnetGroups[?DBSubnetGroupName=='$p'].DBSubnetGroupName" --output text || bad=1
  chk "DB のパラメータグループ" rds describe-db-parameter-groups --query "DBParameterGroups[?starts_with(DBParameterGroupName,'$p-')].DBParameterGroupName" --output text || bad=1
  chk "キャッシュの subnet group" elasticache describe-cache-subnet-groups --query "CacheSubnetGroups[?CacheSubnetGroupName=='$p'].CacheSubnetGroupName" --output text || bad=1
  chk "ALB" elbv2 describe-load-balancers --query "LoadBalancers[?LoadBalancerName=='$p'].LoadBalancerName" --output text || bad=1
  chk "ターゲットグループ" elbv2 describe-target-groups --query "TargetGroups[?starts_with(TargetGroupName,'$p-')].TargetGroupName" --output text || bad=1
  chk "ECS クラスター（動いている）" ecs describe-clusters --clusters "$p" "$p-ops-watch" --query "clusters[?status=='ACTIVE'].clusterName" --output text || bad=1
  chk "運営の見張りの起動（Scheduler）" scheduler list-schedules --name-prefix "$p-" --query 'Schedules[].Name' --output text || bad=1
  chk "ECS タスク定義（使える状態）" ecs list-task-definitions --status ACTIVE --query "taskDefinitionArns[?contains(@,':task-definition/$p-')]" --output text || bad=1
  chk "自動増減の設定（API）" application-autoscaling describe-scalable-targets --service-namespace ecs --resource-ids "service/$p/api" --query 'ScalableTargets[].ResourceId' --output text || bad=1
  chk "Cognito" cognito-idp list-user-pools --max-results 60 --query "UserPools[?Name=='$p'].Id" --output text || bad=1
  chk "SQS" sqs list-queues --queue-name-prefix "$p-" --query 'QueueUrls' --output text || bad=1
  chk "ロググループ" logs describe-log-groups --log-group-name-prefix "/$p" --query 'logGroups[].logGroupName' --output text || bad=1
  chk "アラーム" cloudwatch describe-alarms --alarm-name-prefix "$p-" --query 'MetricAlarms[].AlarmName' --output text || bad=1
  chk "アラーム（自動増減が作る）" cloudwatch describe-alarms --alarm-name-prefix "TargetTracking-service/$p/" --query 'MetricAlarms[].AlarmName' --output text || bad=1
  chk "IAM ロール" iam list-roles --query "Roles[?starts_with(RoleName,'$p-')].RoleName" --output text || bad=1
  chk "DB のパスワード（Secrets Manager）" secretsmanager list-secrets --query "SecretList[?Tags[?Key=='aws:rds:primaryDBInstanceArn' && ends_with(Value,':db:$p-db')]].Name" --output text || bad=1
  # DB を消した後、自動バックアップの控えは数分残る（費用はわずか）。消えるまで最大5分待つ
  local snaps i snapfail=0
  for i in $(seq 1 15); do
    if ! snaps=$(aws_in "$e" rds describe-db-snapshots --query "DBSnapshots[?starts_with(DBSnapshotIdentifier,'rds:$p-db') || starts_with(DBSnapshotIdentifier,'$p-db')].DBSnapshotIdentifier" --output text 2>>"$ERRF"); then
      snapfail=1; break   # 失敗を「消えた」にしない
    fi
    [ -z "$(tr -d '[:space:]' <<<"${snaps/None/}")" ] && break
    [ "$i" = 1 ] && say "    …DB の控え（$snaps）が消えるのを待っています（最大5分）"
    sleep "${GONE_WAIT_SEC:-20}"
  done
  if [ "$snapfail" = 1 ]; then say "    NG  DB のスナップショット: 確かめられない（aws が失敗。$ERRF）"; bad=1
  else count_line "DB のスナップショット" "$snaps" || bad=1; fi
  # タグの一覧は反映が遅い（消した直後は数十個出る）。参考に数だけ
  n=$(aws_in "$e" resourcegroupstaggingapi get-resources --tag-filters "Key=Stack,Values=$e" --query 'length(ResourceTagMappingList)' --output text 2>>"$ERRF")
  say "    参考 タグ（Stack=$e）の一覧: ${n:-?}個（反映が遅いので判定に使わない。ECS のタスク定義は使わない状態でも残る）"
  return $bad
}

cmd_gone() {
  local envs; envs=$(parse_envs 1 "$@") || exit 2
  need_login $envs
  local e bad=0
  # 環境ごとに並列で調べ、表示は環境の順に並べる
  for e in $envs; do mkdir -p "$OUT/$e"; ( gone_one "$e" >"$OUT/$e/gone.txt" 2>&1; echo $? >"$OUT/$e/gone.rc" ) & done
  wait
  for e in $envs; do cat "$OUT/$e/gone.txt"; [ "$(cat "$OUT/$e/gone.rc" 2>/dev/null)" = 0 ] || bad=1; done
  [ "$bad" = 0 ] && say "結果: 消え残りなし（$envs）" || { say "結果: 消え残りあり（上の NG）"; exit 1; }
}

# ---------- status ----------
status_one() {
  local e=$1 p="tp-$1" d f="$OUT/$1/status.txt"
  d=$(envdir "$e")
  mkdir -p "$OUT/$e"
  {
    if ! tf_init "$e"; then echo "| $e | init できない | | | | | | |"; return; fi
    local n sl lk rc lock=""
    # state を読めないのを「立っていない」と取り違えない（費用がかかっているのに 0 に見える）
    if ! sl=$(cd "$d" && tf_in "$e" state list); then echo "| $e | **state を読めない**（$OUT/$e/status.err） | | | | | | |"; return; fi
    n=$(grep -c . <<<"$sl")
    lk=$(lock_of "$e"); rc=$?
    case $rc in 0) lock="・**鍵が掛かっている（$lk から）**" ;; 1) ;; *) lock="・**鍵を確かめられない**（$OUT/$e/lock.err）" ;; esac
    if [ "$n" = 0 ]; then
      local t
      t=$(aws_in "$e" resourcegroupstaggingapi get-resources --tag-filters "Key=Stack,Values=$e" --resource-type-filters ec2:vpc rds:db elasticache:replicationgroup elasticloadbalancing:loadbalancer --query 'length(ResourceTagMappingList)' --output text) \
        && t="タグ付きの VPC・DB・キャッシュ・LB ${t}個（0 でなければ gone で確認）" || t="タグで探せない（aws が失敗）"
      echo "| $e | 立っていない$lock | | | | | | $t |"
      return
    fi
    local url health svc img db cache e5 cpu lb
    url=$(cd "$d" && tf_in "$e" output -raw url 2>/dev/null)
    if [[ "$url" =~ ^http:// ]]; then health=$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "$url/api/health"); else health=nourl; fi
    case "$health" in
      nourl) health="-（URL なし＝ALB が無い。途中まで消えた？ gone で確認）" ;;
      200) health=OK ;;
      000) health="NG(つながらない・この PC の IP が allowed_cidrs と違う？)" ;;
      502|503|504) health="NG($health・API が起動中か止まっている。台数を見る)" ;;
      *) health="NG($health)" ;;
    esac
    svc=$(aws_in "$e" ecs describe-services --cluster "$p" --services api web worker --query 'services[].[serviceName,runningCount,desiredCount]' --output text 2>/dev/null | awk '{printf "%s %s/%s ", $1, $2, $3}')
    img=$(aws_in "$e" ecs describe-services --cluster "$p" --services api --query 'services[0].taskDefinition' --output text 2>/dev/null)
    img=$(aws_in "$e" ecs describe-task-definition --task-definition "$img" --query 'taskDefinition.containerDefinitions[0].image' --output text 2>/dev/null | sed 's/.*://')
    db=$(aws_in "$e" rds describe-db-instances --db-instance-identifier "$p-db" --query 'DBInstances[0].DBInstanceStatus' --output text 2>/dev/null)
    cache=$(aws_in "$e" elasticache describe-replication-groups --replication-group-id "$p-cache" --query 'ReplicationGroups[0].Status' --output text 2>/dev/null)
    local s e2; s=$(date -u -d '-15 min' +%FT%TZ); e2=$(date -u +%FT%TZ)
    lb=$(aws_in "$e" elbv2 describe-load-balancers --names "$p" --query 'LoadBalancers[0].LoadBalancerArn' --output text 2>/dev/null | sed 's#.*:loadbalancer/##')
    e5=0
    for m in HTTPCode_Target_5XX_Count HTTPCode_ELB_5XX_Count; do
      v=$(aws_in "$e" cloudwatch get-metric-statistics --namespace AWS/ApplicationELB --metric-name $m --dimensions "Name=LoadBalancer,Value=$lb" --start-time "$s" --end-time "$e2" --period 900 --statistics Sum --query 'sum(Datapoints[].Sum)' --output text 2>/dev/null)
      v=${v%.*}; [[ "$v" =~ ^[0-9]+$ ]] || v=0
      e5=$((e5 + v))
    done 2>/dev/null
    cpu=$(aws_in "$e" cloudwatch get-metric-statistics --namespace AWS/ECS --metric-name CPUUtilization --dimensions "Name=ClusterName,Value=$p" "Name=ServiceName,Value=api" --start-time "$s" --end-time "$e2" --period 60 --statistics Maximum --query 'max(Datapoints[].Maximum)' --output text 2>/dev/null)
    [ "$cpu" = None ] && cpu=- || cpu="${cpu%.*}%"
    echo "| $e | 立っている（$n件）$lock | $health | ${svc:--} | ${img:--} | DB ${db:--}・キャッシュ ${cache:--} | 5xx ${e5}件・API の CPU 最大 $cpu | $url |"
  } >"$f" 2>"$OUT/$e/status.err"
}

# ---------- summary（見るだけ。ops/contest-status.sh が使う） ----------
# 1行ずつ「環境<TAB>仕掛け<TAB>見張り」。off・出力が無いは「-」、読めない（init・state の失敗）は「?」（読めないを off と取り違えない）
cmd_summary() {
  local envs; envs=$(parse_envs 1 "$@") || exit 2
  need_login $envs
  # state の出力（秘密の値を含みうる）は node へ標準入力で渡す（コマンドの引数はプロセスの一覧に見える。12/10 レビュー）
  local e d oj line bad=0
  for e in $envs; do
    d=$(envdir "$e")
    if tf_init "$e" && oj=$(cd "$d" && tf_in "$e" output -json 2>/dev/null) && line=$(node -e '
        const o = JSON.parse(require("fs").readFileSync(0, "utf8") || "null");
        if (!o || typeof o !== "object" || Array.isArray(o)) process.exit(1);
        const v = (k) => (o[k] && typeof o[k].value === "string" && o[k].value !== "" ? o[k].value.replace(/\s+/g, "") : "-");
        process.stdout.write(v("faults_summary") + "\t" + v("watch_summary"));' <<<"$oj" 2>/dev/null); then
      printf '%s\t%s\n' "$e" "$line"
    else
      printf '%s\t?\t?\n' "$e"; bad=1
    fi
  done
  return $bad
}

cmd_status() {
  local envs; envs=$(parse_envs 1 "$@") || exit 2
  need_login $envs
  local e
  for e in $envs; do status_one "$e" & done
  wait
  say "| 環境 | 状態 | health | 台数（動いている/希望） | イメージ | データ | 直近15分 | URL |"
  say "|---|---|---|---|---|---|---|---|"
  for e in $envs; do cat "$OUT/$e/status.txt"; done
}

# ---------- 管理ユーザー ----------
# ユーザープールの ID。戻り値 0=あり（ID を出す） 3=立っていない 1=分からない（init・state・output の失敗）
# 失敗を「立っていない」にしない：消したいユーザーが消えていないのに成功に見えるため（レビューで指摘）
pool_of() {
  local e=$1 d sl; d=$(envdir "$e")
  tf_init "$e" >/dev/null 2>&1 || return 1
  sl=$(cd "$d" && tf_in "$e" state list 2>/dev/null) || return 1
  grep -q 'aws_cognito_user_pool\.' <<<"$sl" || return 3
  (cd "$d" && tf_in "$e" output -raw user_pool_id 2>/dev/null) || return 1
}

check_user() { [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{2,63}$ ]] || die "ユーザー名は英小文字・数字・. _ - で3〜64文字: $1"; }

cmd_admin_add() {
  [ $# -ge 2 ] || die "使い方: admin-add <ユーザー名> <環境...>"
  local user=$1; shift; check_user "$user"
  local envs; envs=$(parse_envs 0 "$@") || exit 2
  need_login $envs
  local pw pw2
  # 画面に出さない。PC の前の人が入力する（パイプで渡すこともできる）
  IFS= read -rsp "仮パスワード（$PW_RULE_TEXT。本人が初回ログインで変える）: " pw; echo >&2
  if [ -t 0 ]; then IFS= read -rsp 'もう一度: ' pw2; echo >&2; [ "$pw" = "$pw2" ] || die "2回の入力が違う"; fi
  pw_rule_ok "$pw" || die "仮パスワードが規則に合わない（$PW_RULE_TEXT）"
  local e pool rc bad=0
  for e in $envs; do
    pool=$(pool_of "$e"); rc=$?
    case $rc in 0) ;; 3) say "NG $e: 立っていない（ユーザープールが無い）"; bad=1; continue ;; *) say "NG $e: ユーザープールを確かめられない（$OUT/$e/init.txt）"; bad=1; continue ;; esac
    if aws_in "$e" cognito-idp admin-get-user --user-pool-id "$pool" --username "$user" >/dev/null 2>&1; then
      # 既にいる人は staff に入っているかだけ揃える（パスワードは変えない）
      if aws_in "$e" cognito-idp admin-add-user-to-group --user-pool-id "$pool" --username "$user" --group-name staff >/dev/null 2>"$OUT/$e/admin.err"; then
        say "-- $e: $user は既にある（staff に入っている。パスワードは変えない）"
      else
        say "NG $e: $user は既にあるが staff に入れられない（$OUT/$e/admin.err）"; bad=1
      fi
      continue
    fi
    if aws_in "$e" cognito-idp admin-create-user --user-pool-id "$pool" --username "$user" --temporary-password "$pw" --message-action SUPPRESS >/dev/null 2>"$OUT/$e/admin.err" \
      && aws_in "$e" cognito-idp admin-add-user-to-group --user-pool-id "$pool" --username "$user" --group-name staff >/dev/null 2>>"$OUT/$e/admin.err"; then
      say "OK $e: $user を作った（staff。初回ログインでパスワードを変える）"
    else
      say "NG $e: 作れない（$OUT/$e/admin.err）"; bad=1
    fi
  done
  unset pw pw2
  [ "$bad" = 0 ] || exit 1
}

cmd_admin_list() {
  local envs; envs=$(parse_envs 1 "$@") || exit 2
  need_login $envs
  local e pool rc users bad=0
  for e in $envs; do
    pool=$(pool_of "$e"); rc=$?
    case $rc in 0) ;; 3) say "$e: 立っていない"; continue ;; *) say "NG $e: ユーザープールを確かめられない"; bad=1; continue ;; esac
    if users=$(aws_in "$e" cognito-idp list-users-in-group --user-pool-id "$pool" --group-name staff --query 'Users[].[Username,UserStatus]' --output text 2>"$OUT/$e/admin.err"); then
      say "$e: $(tr '\t' ':' <<<"$users" | tr '\n' ' ')"
    else
      say "NG $e: 一覧を取れない（$OUT/$e/admin.err）"; bad=1
    fi
  done
  [ "$bad" = 0 ] || exit 1
}

cmd_admin_remove() {
  [ $# -ge 2 ] || die "使い方: admin-remove <ユーザー名> <環境...>"
  local user=$1; shift; check_user "$user"
  local envs; envs=$(parse_envs 0 "$@") || exit 2
  need_login $envs
  local e pool rc bad=0
  for e in $envs; do
    pool=$(pool_of "$e"); rc=$?
    case $rc in 0) ;; 3) say "-- $e: 立っていない（ユーザープールが無い）"; continue ;; *) say "NG $e: ユーザープールを確かめられない（消せたか分からない）"; bad=1; continue ;; esac
    if aws_in "$e" cognito-idp admin-delete-user --user-pool-id "$pool" --username "$user" >/dev/null 2>"$OUT/$e/admin.err"; then
      say "OK $e: $user を消した"
    elif grep -q UserNotFound "$OUT/$e/admin.err"; then
      say "-- $e: $user はいない"
    else
      say "NG $e: 消せない（$OUT/$e/admin.err）"; bad=1
    fi
  done
  [ "$bad" = 0 ] || exit 1
}

# ---------- DB パスワードの自動変更（台帳 L-12・相談 C2） ----------
# RDS が管理するパスワードは既定で7日ごとに変わる。アプリは起動時に1回だけ受け取るので、変わった後に新しく作る
# DB 接続が失敗する（12/3 に master で確認：殺到で一部 500、アプリを入れ替えるまで続く）。12/10 に立てると 12/17 に当たる。
# cancel-rotate-secret で止められ、止めてもその場では変わらず、Terraform の差分も出ない（12/3 に確認）。
# 戻り値 0=ARN を出す 3=DB が無い 1=分からない
secret_of() {
  local e=$1 out
  if out=$(aws_in "$e" rds describe-db-instances --db-instance-identifier "tp-$e-db" --query 'DBInstances[0].MasterUserSecret.SecretArn' --output text 2>"$OUT/$e/rotation.err"); then
    [[ "$out" == arn:aws:secretsmanager:* ]] || { echo "tp-$e-db はあるが、パスワードの置き場（MasterUserSecret.SecretArn）が取れない: $out" >>"$OUT/$e/rotation.err"; return 1; }
    printf '%s
' "$out"; return 0
  fi
  grep -q DBInstanceNotFound "$OUT/$e/rotation.err" && return 3
  return 1
}

# 自動変更が有効か。出力 False=止まっている True=有効。失敗は戻り値 1
rotation_of() {
  local v
  v=$(aws_in "$2" secretsmanager describe-secret --secret-id "$1" --query 'RotationEnabled' --output text 2>>"$OUT/$2/rotation.err") || return 1
  # None（項目が無い）は「止まっている」にしない。RDS 管理のパスワードは作られた時点で自動変更が設定され、止めても false が返る（12/3）
  case "$v" in True|False) echo "$v" ;; *) echo "RotationEnabled が True/False でない: $v" >>"$OUT/$2/rotation.err"; return 1 ;; esac
}

cmd_rotation() {
  local envs; envs=$(parse_envs 1 "$@") || exit 2
  need_login $envs
  local e arn rc v bad=0
  for e in $envs; do
    mkdir -p "$OUT/$e"
    arn=$(secret_of "$e"); rc=$?
    case $rc in 0) ;; 3) say "-- $e: 立っていない（DB が無い）"; continue ;; *) say "NG $e: 確かめられない（$OUT/$e/rotation.err）"; bad=1; continue ;; esac
    if ! v=$(rotation_of "$arn" "$e"); then say "NG $e: 確かめられない（$OUT/$e/rotation.err）"; bad=1
    elif [ "$v" = False ]; then say "OK $e: 自動変更は止まっている"
    else say "NG $e: 自動変更が有効（大会中に DB パスワードが変わる。ops/teams.sh rotation-off $e）"; bad=1; fi
  done
  [ "$bad" = 0 ] || exit 1
}

cmd_rotation_off() {
  [ $# -ge 1 ] || die "使い方: rotation-off <環境...>"
  local envs; envs=$(parse_envs 0 "$@") || exit 2
  need_login $envs
  local e arn rc v bad=0
  for e in $envs; do
    mkdir -p "$OUT/$e"
    arn=$(secret_of "$e"); rc=$?
    case $rc in 0) ;; 3) say "NG $e: 立っていない（DB が無い）"; bad=1; continue ;; *) say "NG $e: パスワードの置き場を確かめられない（$OUT/$e/rotation.err）"; bad=1; continue ;; esac
    if ! aws_in "$e" secretsmanager cancel-rotate-secret --secret-id "$arn" >/dev/null 2>>"$OUT/$e/rotation.err"; then
      say "NG $e: 止められない（$OUT/$e/rotation.err）"; bad=1; continue
    fi
    # 命令が通っただけで成功にしない。止まったことを読み直して確かめる
    if v=$(rotation_of "$arn" "$e") && [ "$v" = False ]; then say "OK $e: 自動変更を止めた（確かめた）"
    else say "NG $e: 止めたはずが、止まったと確かめられない（$OUT/$e/rotation.err）"; bad=1; fi
  done
  [ "$bad" = 0 ] || exit 1
}

# 入口。全体を関数にして最後の1行で呼び、すぐ exit する。bash はスクリプトを少しずつ読むので、
# 動いている最中にこのファイルを書き換える（ブランチの切り替えを含む）と、続きから別の中身を実行してしまう（12/3 に実際に起きた）
main() {
  [ $# -gt 0 ] || usage
  mkdir -p "$OUT"
  local cmd=$1; shift
  case "$cmd" in
    status) cmd_status "$@" ;;
    plan) cmd_plan create "$@" ;;
    plan-destroy) cmd_plan destroy "$@" ;;
    apply) cmd_apply "$@" ;;
    gone) cmd_gone "$@" ;;
    admin-add) cmd_admin_add "$@" ;;
    admin-list) cmd_admin_list "$@" ;;
    admin-remove) cmd_admin_remove "$@" ;;
    rotation) cmd_rotation "$@" ;;
    rotation-off) cmd_rotation_off "$@" ;;
    summary) cmd_summary "$@" ;;
    -h|--help|help) usage ;;
    *) die "知らないコマンド: $cmd" ;;
  esac
}
main "$@"; exit $?
