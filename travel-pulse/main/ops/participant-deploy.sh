#!/usr/bin/env bash
# 参加者の提出したコードを、運営が手で1つのチームの環境に入れて、元に戻す道具（予備案 A。docs/participant-deploy.md）
# Git Bash（Windows）で動かす。中身の約束は AGENTS.md 4章と同じ：
#  - 反映（apply）はこの道具ではしない。計画を藤原さんか小鷹さんに見せて OK をもらい、人が ops/teams.sh apply を打つ
#  - Docker（イメージを作る・置く）は人の了承の後だけ（build は --run を付けたときだけ実行し、付けなければ手順を出すだけ）
#  - DB の初期化（reset.sh）はしない（データは残したまま、版だけ替える）
#
#   check    <提出物の git フォルダ> <コミット> --base <配ったコミット> --env <環境> [--allow-migrations]
#            （--host は道具の自己試験用。実提出には使わない：TP_ALLOW_HOST_BUILD=1 が無ければ止まる）
#   build    <提出物の git フォルダ> <コミット> --env <環境> [--run]
#   plan     <環境> --tag <タグ>          今の版を記録 → 今の入口の許可 IP を全部読んで ops/teams.sh plan → 計画の中身を検査
#   verify   <環境> --tag <タグ> [--wait <分>]   入れた後の確かめ（3つのサービスの版・入れ替えの完了・入口の 200）
#   rollback <環境> [--to <タグ>]         最後に反映した（apply を始めた）計画の、反映の前の向け先へ戻す（before-<計画の番号>.txt）
#   history  <環境>                       記録（いつ・どの版からどの版へ）
set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${TP_OPS_OUT:-$ROOT/ops/.out}
TF=${TF:-terraform}
AWS=${AWS:-aws}
DOCKER=${DOCKER:-docker}
TEAMS=${TP_TEAMS_SH:-$ROOT/ops/teams.sh}
# この道具で入れてよい環境（12/8 は team6＝検証用だけ。本番5チームへ広げるかは 12/9 に人が決める）
PDEPLOY_ENVS=${TP_PDEPLOY_ENVS:-team6}
export AWS_REGION=ap-northeast-1 AWS_PAGER="" MSYS_NO_PATHCONV=1
# shellcheck source=lib/envmap.sh
. "$ROOT/ops/lib/envmap.sh"
envmap_load || { echo "エラー: 環境とアカウントの対応表（ops/envs.conf）を読めない" >&2; exit 2; }

say() { printf '%s\n' "$*"; }
die() { printf 'エラー: %s\n' "$*" >&2; exit 2; }
native_path() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s\n' "$1"; fi; }

usage() {
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

check_env() {
  local e=$1
  [[ "$e" =~ ^team[1-6]$ ]] || die "環境は team1〜team6（master には入れない）: $e"
  case " $PDEPLOY_ENVS " in *" $e "*) ;; *) die "$e はこの道具で入れてよい環境に無い（今は $PDEPLOY_ENVS。広げるのは人が決める）" ;; esac
}
pdir() { local d="$OUT/$1/pdeploy"; mkdir -p "$d"; echo "$d"; }
now() { date +%Y-%m-%dT%H:%M:%S%z; }

# ---------- 提出物 ----------
# git（Windows 版）は MSYS_NO_PATHCONV=1 の下では Git Bash の /c/…・/tmp/… を読めない → C:\… で渡す（12/8 検査で見つけた）
gitc() { local d=$1; shift; git -C "$(native_path "$d")" "$@"; }
# git のフォルダとコミットを確かめて、完全なコミットの番号を返す
resolve_commit() {
  local dir=$1 c=$2 full
  [ -d "$dir" ] || die "提出物のフォルダが無い: $dir"
  [[ "$c" =~ ^[0-9a-f]{7,40}$ ]] || die "コミットは16進の番号で（ブランチ名・タグ名は使わない。後から動くため）: $c"
  full=$(gitc "$dir" rev-parse --verify --quiet "$c^{commit}") || die "提出物にコミット $c が無い（$dir）"
  echo "$full"
}
# api と web の場所（参加者のリポジトリの形。配る側の切り出しが決める＝app/api か api/）
layout_of() {
  local dir=$1 c=$2
  if gitc "$dir" cat-file -e "$c:app/api/package.json" 2>/dev/null && gitc "$dir" cat-file -e "$c:app/web/package.json" 2>/dev/null; then echo "app/api app/web"
  elif gitc "$dir" cat-file -e "$c:api/package.json" 2>/dev/null && gitc "$dir" cat-file -e "$c:web/package.json" 2>/dev/null; then echo "api web"
  else return 1; fi
}
# コミットの中身を作業用のフォルダへ書き出す（checkout しない＝提出物のフォルダの hook・設定を動かさない）
export_tree() {
  local dir=$1 c=$2 to=$3
  mkdir -p "$to"
  gitc "$dir" archive --format=tar "$c" | tar -x -C "$to" || die "コミット $c を書き出せない"
}

cmd_check() {
  local dir="" c="" base="" env="" host=0 allow_mig=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --base) base=${2-}; shift 2 ;;
      --env) env=${2-}; shift 2 ;;
      --host) host=1; shift ;;
      --allow-migrations) allow_mig=1; shift ;;
      -*) die "知らないオプション: $1" ;;
      *) if [ -z "$dir" ]; then dir=$1; elif [ -z "$c" ]; then c=$1; else die "引数が多い: $1"; fi; shift ;;
    esac
  done
  [ -n "$dir" ] && [ -n "$c" ] && [ -n "$base" ] && [ -n "$env" ] || die "使い方: check <提出物の git フォルダ> <コミット> --base <配ったコミット> --env <環境>"
  check_env "$env"
  # --host は参加者のコード（npm の scripts・build の設定）を運営の PC・運営のユーザーで動かす（隔離ではない）。
  # 実提出では使わない。道具の自己試験だけ、明示（TP_ALLOW_HOST_BUILD=1）したときに使える（12/9 GPT の再レビュー⑨）
  if [ "$host" = 1 ] && [ "${TP_ALLOW_HOST_BUILD:-}" != 1 ]; then
    die "--host は使えない（参加者のコードを運営の PC で動かすため。実提出は Docker の中だけで検査する。道具の自己試験だけ TP_ALLOW_HOST_BUILD=1）"
  fi
  local full bfull layout api web
  full=$(resolve_commit "$dir" "$c") || exit 2
  bfull=$(resolve_commit "$dir" "$base") || exit 2
  gitc "$dir" merge-base --is-ancestor "$bfull" "$full" || die "配ったコミット $base が、提出のコミット $c の祖先でない（別のリポジトリ・履歴の書き換え？）"
  layout=$(layout_of "$dir" "$full") || die "提出物に api と web が見つからない（app/api・app/web か api・web）"
  read -r api web <<<"$layout"
  say "提出物: $dir のコミット ${full:0:12}（配ったコミット ${bfull:0:12} から）"
  # 変えたファイルの検査（何を許すかは要決定。今は「イメージの作り方・入口の設定」と「適用済みの移行の書き換え」を止める）
  local bad=0 st p mig_added="" changed=0 diffs
  # 名前の変更は「消す＋足す」として見る（--no-renames。移行のファイルの付け替えも「書き換え」として止める）
  # 読めなかったときに「変えたファイル0件」で進まない（12/9 GPT の再レビュー⑩）
  diffs=$(gitc "$dir" diff --no-renames --name-status "$bfull" "$full") || die "変えたファイルを読めない（git diff が失敗した）"
  while IFS=$'\t' read -r st p; do
    [ -n "$st" ] || continue
    changed=$((changed+1))
    case "$p" in
      */Dockerfile|Dockerfile|*/.dockerignore|.dockerignore|*/nginx/*|nginx/*)
        say "  止める: $p（イメージの作り方・入口の設定は運営の PC の Docker で動く。変えてよいかは要決定）"; bad=1 ;;
      "$api"/migrations/*)
        if [ "${st:0:1}" != A ]; then
          say "  止める: $p（$st。適用済みの移行の書き換え・削除は動いている DB に効かず、立て直したときだけ効く）"; bad=1
        elif [ "$allow_mig" = 1 ]; then
          say "  注意: $p（DB の移行を足す。起動時に自動で適用され、元の版に戻しても DB は戻らない）"; mig_added+="${mig_added:+,}${p##*/}"
        else
          say "  止める: $p（DB の移行を足す。戻しても DB は戻らない。分かったうえで入れるなら --allow-migrations）"; bad=1
        fi ;;
      "$api"/src/seed.ts|"$api"/src/seed/*)
        say "  注意: $p（見本データ。起動のたびに動いている DB へ入る＝SEED_ON_START）" ;;
      "$api"/package.json|"$web"/package.json|"$api"/package-lock.json|"$web"/package-lock.json)
        say "  注意: $p（依存・npm の scripts。検査の npm run は参加者の書いたコマンドを Docker の中で動かす）" ;;
    esac
  done <<<"$diffs"
  say "  変えたファイル: ${changed}件（git diff --stat ${bfull:0:12} ${full:0:12} で中身を見る）"
  [ "$bad" = 0 ] || { say "止めました（変えてはいけないファイル）"; exit 1; }

  local d work; d=$(pdir "$env"); work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  export_tree "$dir" "$full" "$work/src"
  # 参加者用の自動テスト（test.yml）のうち、DB の要らない部分（API の型検査と、画面の build）。API のテスト（npm test）は DB・Redis・SQS が要るので流さない＝参加者の Actions の test が緑かを人が見る（docs/participant-deploy.md）
  # npm の install の台本（postinstall 等）は動かさない（--ignore-scripts）
  local script="cd /w/$api && npm ci --ignore-scripts --no-audit --no-fund && npm run typecheck && cd /w/$web && npm ci --ignore-scripts --no-audit --no-fund && npm run build"
  local rc
  if [ "$host" = 1 ]; then
    # この PC で直接動かす（Docker の了承が無いとき）。参加者のコード（画面の build の設定・型検査の道具）がこの PC で動く。
    # AWS の認証の場所を見えなくして動かすが、隔離ではない（同じユーザーのファイルは読める）。中身を読んでから使う
    say "注意: --host（自己試験用）は参加者のコードをこの PC で動かします（隔離ではない）。実提出には使わない"
    mkdir -p "$work/home"
    (
      cd "$work/src" || exit 1
      env -u AWS_PROFILE -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN -u GH_TOKEN -u GITHUB_TOKEN \
        AWS_CONFIG_FILE="$work/home/none" AWS_SHARED_CREDENTIALS_FILE="$work/home/none" HOME="$work/home" USERPROFILE="$(native_path "$work/home")" \
        bash -c "${script//\/w\//$work/src/}"
    ) >"$d/check.log" 2>&1; rc=$?
  else
    # Docker の中で動かす（AWS の認証は入れない）。人の了承の後だけ
    "$DOCKER" run --rm -v "$(native_path "$work/src"):/w" node:24-slim sh -c "$script" >"$d/check.log" 2>&1; rc=$?
  fi
  if [ "$rc" != 0 ]; then
    rm -f "$d/check-${full}.ok"
    say "NG 検査が落ちた（全文: $d/check.log）"; tail -20 "$d/check.log"; exit 1
  fi
  printf 'commit=%s\ntree=%s\nbase=%s\nlayout=%s\nmigrations=%s\nchecked=%s\nwhere=%s\n' "$full" "$(gitc "$dir" rev-parse "$full^{tree}")" "$bfull" "$layout" "${mig_added:--}" "$(now)" \
    "$([ "$host" = 1 ] && echo host || echo docker)" >"$d/check-${full}.ok"
  say "OK 検査が通った（記録: $d/check-${full}.ok）。次: ops/participant-deploy.sh build $dir ${full:0:12} --env $env"
}

cmd_build() {
  local dir="" c="" env="" run=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --env) env=${2-}; shift 2 ;;
      --run) run=1; shift ;;
      -*) die "知らないオプション: $1" ;;
      *) if [ -z "$dir" ]; then dir=$1; elif [ -z "$c" ]; then c=$1; else die "引数が多い: $1"; fi; shift ;;
    esac
  done
  [ -n "$dir" ] && [ -n "$c" ] && [ -n "$env" ] || die "使い方: build <提出物の git フォルダ> <コミット> --env <環境> [--run]"
  check_env "$env"
  local full d ok layout api web tag reg
  full=$(resolve_commit "$dir" "$c") || exit 2
  d=$(pdir "$env"); ok="$d/check-${full}.ok"
  [ -f "$ok" ] || die "このコミットの検査の記録が無い（先に check。落ちたものは作らない）"
  [ "$(sed -n 's/^tree=//p' "$ok")" = "$(gitc "$dir" rev-parse "$full^{tree}")" ] || die "検査したときと中身が違う（記録 $ok）"
  # 実提出は Docker の中で検査したものだけ作る（--host の記録は道具の自己試験〔TP_ALLOW_HOST_BUILD=1〕のときだけ。12/9 GPT の再レビュー⑩）
  local where; where=$(sed -n 's/^where=//p' "$ok")
  if [ "$where" != docker ] && ! { [ "$where" = host ] && [ "${TP_ALLOW_HOST_BUILD:-}" = 1 ]; }; then
    die "検査の記録が Docker の中の検査でない（where=${where:-無い}）。実提出は check を Docker で流し直す"
  fi
  layout=$(sed -n 's/^layout=//p' "$ok"); read -r api web <<<"$layout"
  tag="p-$env-${full:0:7}"
  reg="$(envmap_get ops account).dkr.ecr.$(envmap_get ops region).amazonaws.com"
  if [ "$run" = 0 ]; then
    cat <<EOF
（Docker を使うので、人の了承の後に --run を付けて流す。中身は下のとおり）
  1. コミット ${full:0:12} を作業用のフォルダに書き出す（git archive。検査と同じ中身）
  2. docker build --platform linux/amd64 -t $reg/travel-pulse/api:$tag <書き出し>/$api
     docker build --platform linux/amd64 -t $reg/travel-pulse/web:$tag <書き出し>/$web
  3. 運営アカウントの置き場へ push（認証は作業の間だけの DOCKER_CONFIG。master-runbook 2. と同じ）
  4. 置き場にタグ $tag が api・web ともあることを読んで確かめる
次: ops/participant-deploy.sh plan $env --tag $tag
EOF
    return 0
  fi
  envmap_check ops >/dev/null || die "運営アカウントにログインしていない（techcon）"
  local r have=0
  for r in api web; do
    aws_in ops ecr describe-images --repository-name "travel-pulse/$r" --image-ids "imageTag=$tag" --output text >/dev/null 2>&1 && have=$((have+1))
  done
  if [ "$have" = 2 ]; then
    # タグは7桁。頭7桁が同じ別のコミットのイメージを「もうある」で通さない（この道具で同じコミットから作った記録があるときだけ。12/8 レビュー）
    grep -qE "^[^ ]+ build $tag $full\$" "$d/history" 2>/dev/null \
      || die "置き場に $tag があるが、このコミット（${full:0:12}）から作った記録が無い（頭7桁が同じ別のコミット？）。人が確かめる"
    say "置き場にもう $tag がある（同じコミットから作った。上書きできない）。次: ops/participant-deploy.sh plan $env --tag $tag"; return 0
  fi
  [ "$have" = 0 ] || die "置き場に $tag が api・web の片方だけある（途中で止まった？）。中身を見てから人が片付ける"
  local work; work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  export_tree "$dir" "$full" "$work/src"
  export DOCKER_CONFIG="$work/docker"; mkdir -p "$DOCKER_CONFIG"
  local auth pw
  pw=$(aws_in ops ecr get-login-password) && [ -n "$pw" ] || die "置き場の一時パスワードを取れない"
  auth=$(printf 'AWS:%s' "$pw" | base64 -w0); unset pw
  printf '{"auths":{"%s":{"auth":"%s"}}}' "$reg" "$auth" >"$DOCKER_CONFIG/config.json"; unset auth
  for r in api web; do
    local sub=$api; [ "$r" = web ] && sub=$web
    "$DOCKER" build --platform linux/amd64 -t "$reg/travel-pulse/$r:$tag" "$(native_path "$work/src/$sub")" >"$d/build-$r.log" 2>&1 || die "$r のイメージを作れない（$d/build-$r.log）"
    "$DOCKER" push "$reg/travel-pulse/$r:$tag" >>"$d/build-$r.log" 2>&1 || die "$r のイメージを置けない（$d/build-$r.log）"
  done
  rm -rf "$DOCKER_CONFIG"; unset DOCKER_CONFIG
  for r in api web; do
    aws_in ops ecr describe-images --repository-name "travel-pulse/$r" --image-ids "imageTag=$tag" --output text >/dev/null 2>&1 || die "置いたはずの $r:$tag が置き場に見えない"
  done
  printf '%s build %s %s\n' "$(now)" "$tag" "$full" >>"$d/history"
  say "OK 置き場に $tag（api・web）。次: ops/participant-deploy.sh plan $env --tag $tag"
}

# ---------- 今の状態（AWS を読むだけ） ----------
# 今動いている版の読み方は ops/teams.sh の仕掛けだけの計画（X12）と共通（ops/lib/running.sh：running_state・running_images・tags_of・running_tag・from_ops_registry）
# shellcheck source=lib/running.sh
. "$ROOT/ops/lib/running.sh"

# 画面に入れる送信元（ALB の受け口のセキュリティグループ）を全部読む。全部 /32・80 番でなければ止める
current_ips() {
  local e=$1 sg rules out="" c f t
  sg=$(aws_in "$e" ec2 describe-security-groups --filters "Name=group-name,Values=tp-$e-alb" "Name=tag:Stack,Values=$e" --query 'SecurityGroups[].GroupId' --output text 2>/dev/null) || { echo "セキュリティグループを読めない"; return 1; }
  sg=$(tr -d '\r' <<<"$sg" | xargs)
  [[ "$sg" =~ ^sg-[0-9a-f]+$ ]] || { echo "入口のセキュリティグループ（tp-$e-alb）が1つに決まらない（${sg:-無い}）"; return 1; }
  rules=$(aws_in "$e" ec2 describe-security-group-rules --filters "Name=group-id,Values=$sg" --query 'SecurityGroupRules[?IsEgress==`false`].[CidrIpv4,FromPort,ToPort]' --output text 2>/dev/null) || { echo "受け口の規則を読めない"; return 1; }
  while read -r c f t; do
    [ -n "${c:-}" ] || continue
    [[ "$c" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/32$ ]] && [ "$f" = 80 ] && [ "$t" = 80 ] || { echo "受け口に /32・80 番でない規則がある（$c $f-$t）。Terraform の外で足された？ 人が確かめる"; return 1; }
    out+="${out:+,}$c"
  done < <(tr -d '\r' <<<"$rules")
  [ -n "$out" ] || { echo "受け口の規則が無い（誰も入れない状態）。人が確かめる"; return 1; }
  echo "$out"
}

# ---------- 計画 ----------
do_plan() {
  local e=$1 tag=$2 why=$3
  local d; d=$(pdir "$e")
  local msg
  for n in ops "$e"; do msg=$(envmap_check "$n") || die "$msg"; done
  local state imgs cur
  state=$(running_state "$e") || die "$e の今のイメージを読めない（ログイン・環境が立っているか）"
  imgs=$(awk '{ print $1 " " $3 }' <<<"$state")
  if ! cur=$(running_tag "$e"); then
    # 版が混ざっている（一部だけ入れ替わった・ECS が一部だけ自動で戻した）：入れるときは止める。戻すときは記録した戻り先へ進める
    say "$imgs"
    [ "$why" = rollback ] || die "$e の api・web・worker の版がそろっていない。人が確かめる（戻すなら ops/participant-deploy.sh rollback $e）"
    cur=mixed
    say "注意: 版が混ざっている。戻り先 $tag へ3つともそろえる計画を作る"
  fi
  say "今の版: $cur"
  from_ops_registry "$imgs" || say "注意: 今は運営の置き場の外のイメージで動いている（自動反映の版）。この計画は運営の置き場の版に替える"
  local ips; ips=$(current_ips "$e") || die "$ips"
  say "画面に入れる送信元（今の許可を全部そのまま渡す）: $ips"
  # 事業者別の管理画面の切り替え（partner_portal）は今の設定に合わせる（版だけ替えて、ほかを変えない）
  local pp=false
  aws_in "$e" ecs describe-task-definition --task-definition "$(aws_in "$e" ecs describe-services --cluster "tp-$e" --services api --query 'services[0].taskDefinition' --output text 2>/dev/null | tr -d '\r')" \
    --query 'taskDefinition.containerDefinitions[0].environment[?name==`PARTNER_PORTAL`].value' --output text 2>/dev/null | grep -q on && pp=true
  rm -f "$d/plan.json" "$d/plan.ok"
  local log="$d/teams-plan.txt"
  TF_VAR_partner_portal=$pp "$TEAMS" plan "$e" --tag "$tag" --ip "$ips" >"$log" 2>&1; local rc=$?
  cat "$log"
  [ "$rc" = 0 ] || die "ops/teams.sh plan が通らなかった（上の表）"
  local meta="$OUT/$e/plan.meta" bin="$OUT/$e/plan.bin" id
  [ -f "$meta" ] && [ -f "$bin" ] || die "計画のファイルが無い"
  id=$(sed -n 's/^id=//p' "$meta")
  [ "$(sha256sum "$bin" | cut -c1-8)" = "$id" ] || die "計画の番号が合わない"
  # 計画の中身を JSON にして検査（タスク定義のイメージとサービスの向け先だけが変わるか）
  local op; op=$(envmap_get ops profile)
  local -a ev=(); [ "$op" = - ] || ev+=("AWS_PROFILE=$op")
  (cd "$ROOT/infra/teams/$e" && env ${ev[@]+"${ev[@]}"} "$TF" show -json -no-color "$(native_path "$bin")") >"$d/plan.json" 2>"$d/plan-json.err" \
    || { rm -f "$bin" "$meta"; die "計画を JSON にできない（$d/plan-json.err）。計画を消しました"; }
  chmod 600 "$d/plan.json" 2>/dev/null   # 計画には環境の値が入る（画面・git に出さない。ops/.out は git に入らない）
  local res verdict
  # node（Windows 版）は Git Bash の /c/... を読めない（MSYS_NO_PATHCONV=1 のため）→ C:\... で渡す（12/8 本物で、検査が動かないまま進んだ）
  # 承認した置き場（運営アカウントの ECR）。イメージはここの travel-pulse/<api|web>:<タグ> と完全に一致しなければ NG
  local oreg; oreg="$(envmap_get ops account).dkr.ecr.$(envmap_get ops region).amazonaws.com"
  res=$(node "$(native_path "$ROOT/ops/lib/check-deploy-plan.cjs")" "$(native_path "$d/plan.json")" "$e" "$tag" "$oreg" 2>&1); rc=$?
  verdict=$(head -1 <<<"$res")
  say ""
  say "計画の中身の検査: $verdict"
  tail -n +2 <<<"$res" | sed 's/^/  /'
  # 検査が動かなかった（node が無い・落ちた）ときを「要確認」と取り違えない：判定の文字と終了コードが組で合うときだけ進む
  if ! { [ "$rc" = 0 ] && [ "$verdict" = OK ]; } && ! { [ "$rc" = 1 ] && [ "$verdict" = 要確認 ]; }; then
    rm -f "$bin" "$meta"
    die "タスク定義とサービスの更新だけの計画ではないので止めました（計画を消しました。全文: $OUT/$e/plan.txt）"
  fi
  [ "$(sha256sum "$bin" | cut -c1-8)" = "$id" ] || die "検査の間に計画が変わった"
  printf '%s %s %s -> %s id=%s %s\n' "$(now)" "$why" "$cur" "$tag" "$id" "$verdict" >>"$d/history"
  printf 'id=%s\ntag=%s\nfrom=%s\nverdict=%s\n' "$id" "$tag" "$cur" "$verdict" >"$d/plan.ok"
  # 反映の前の向け先（サービスごとのタスク定義の ARN とイメージ）を残す。途中で止まって版が混ざっても、ここから戻り先が分かる
  { printf '# %s %s 計画 id=%s の前の向け先（サービス タスク定義 イメージ）\n' "$(now)" "$why" "$id"; printf '%s\n' "$state"; } >"$d/before-$id.txt"
  printf '%s state id=%s %s\n' "$(now)" "$id" "$(awk '{ printf "%s%s=%s", (NR>1?",":""), $1, $2 }' <<<"$state")" >>"$d/history"
  say ""
  say "この表と検査の結果を藤原さんか小鷹さんに見せて OK をもらってから:  ops/teams.sh apply $e=$id"
  say "反映の後:  ops/participant-deploy.sh verify $e --tag $tag"
  say "戻すとき:  ops/participant-deploy.sh rollback $e   （戻り先: $cur。反映の前の向け先: $d/before-$id.txt）"
  mig_note "$e" "$tag" "$cur"
}

# 移行（DB の表の変更）の注意：入れる版・戻す元の版が移行を足していたら、戻しても DB は戻らないことを出す
mig_note() {
  local e=$1 to=$2 from=$3 d f m; d=$(pdir "$e")
  for f in "$d"/check-*.ok; do
    [ -f "$f" ] || continue
    m=$(sed -n 's/^migrations=//p' "$f"); [ "$m" != - ] || continue
    case "$(sed -n 's/^commit=//p' "$f")" in
      "${from#p-$e-}"*) say "注意: 今の版（$from）は DB の移行（$m）を足している。戻しても DB の表は戻らない（前の版がその表の形で動くか、人が確かめる）" ;;
      "${to#p-$e-}"*) say "注意: 入れる版（$to）は DB の移行（$m）を足す。起動時に自動で適用され、戻しても DB は戻らない" ;;
    esac
  done
}

cmd_plan() {
  local e="" tag=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --tag) tag=${2-}; shift 2 ;;
      -*) die "知らないオプション: $1" ;;
      *) [ -z "$e" ] || die "環境は1つだけ: $1"; e=$1; shift ;;
    esac
  done
  [ -n "$e" ] || die "使い方: plan <環境> --tag <タグ>"
  check_env "$e"
  [[ "$tag" =~ ^(p-$e-)?[0-9a-f]{7,40}$ ]] || die "--tag は p-$e-<コミット7桁>（参加者の版）か運営の版のコミット番号: $tag"
  do_plan "$e" "$tag" plan
}

# 戻り先（--to が無いとき）：最後に反映した（apply を始めた）計画の、反映の前の向け先（before-<計画の番号>.txt）。
# 「最後に作った計画」ではなく「反映した計画」から決める＝作っただけで反映していない計画が、実際の記録を覆わない（12/9 GPT の再レビュー⑩）。
# 反映した計画は ops/teams.sh が残すファイル（反映中は plan.inuse.bin・反映の後は plan.used）の指紋＝計画の番号で分かる。
# 記録の欠け・壊れ・食い違いは当て推量せずに止める（--to で人が決める）
# 12/9 GPT の再レビュー⑪：history の行（計画の番号・反映前の版・サービス別の ARN）と before の3行が全部一致しなければ止める。
# 反映中の印（plan.inuse.bin）があれば、反映中か途中で止まったかを人が確かめるまで自動では選ばない（記録の戻り先は --to の案内として出す）
recorded_target() {
  local e=$1 d bin id f n hist from st tags rows inuse=0; d=$(pdir "$e")
  if [ -f "$OUT/$e/plan.inuse.bin" ]; then bin="$OUT/$e/plan.inuse.bin"; inuse=1
  elif [ -f "$OUT/$e/plan.used" ]; then bin="$OUT/$e/plan.used"
  else echo "反映した計画の記録（$OUT/$e/plan.used）が無い"; return 1; fi
  id=$(sha256sum "$bin" | cut -c1-8)
  f="$d/before-$id.txt"
  [ -f "$f" ] || { echo "最後に反映した計画 $id の、反映の前の向け先の記録（$f）が無い（この道具で作った計画でない？）"; return 1; }
  hist=$(grep -E "^[^ ]+ (plan|rollback) [^ ]+ -> [^ ]+ id=$id " "$d/history" 2>/dev/null | tail -1)
  [ -n "$hist" ] || { echo "記録（$d/history）に計画 $id の行が無い（before の記録と食い違う）"; return 1; }
  [ "$(awk '{ print $2 }' <<<"$hist")" = plan ] || { echo "最後に反映したのは戻しの計画（$id）。もう戻っている？ 進め直すなら plan で"; return 1; }
  from=$(awk '{ print $3 }' <<<"$hist")
  head -1 "$f" | grep -qE "^# .* 計画 id=$id " || { echo "反映の前の向け先の記録（$f）の見出しが計画 $id と合わない（壊れている）"; return 1; }
  # 行ごとに自分の系列：api・worker は tp-<環境>-api / -worker のタスク定義で運営の置き場の api のイメージ、web は tp-<環境>-web で web のイメージ
  local oreg; oreg="$(envmap_get ops account)\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/travel-pulse"
  rows=$(grep -v '^#' "$f")
  n=$(grep -cE "^api arn:aws:ecs:[^ ]+:task-definition/tp-$e-api:[0-9]+ $oreg/api:[^ ]+$|^worker arn:aws:ecs:[^ ]+:task-definition/tp-$e-worker:[0-9]+ $oreg/api:[^ ]+$|^web arn:aws:ecs:[^ ]+:task-definition/tp-$e-web:[0-9]+ $oreg/web:[^ ]+$" <<<"$rows")
  [ "$n" = 3 ] && [ "$(grep -c . <<<"$rows")" = 3 ] && [ "$(awk '{ print $1 }' <<<"$rows" | sort -u | tr '\n' ' ')" = "api web worker " ]     || { echo "反映の前の向け先の記録（$f）が壊れている（api・web・worker の3行・それぞれ自分の系列のタスク定義・運営の置き場のイメージでない）"; return 1; }
  tags=$(tags_of "$(awk '{ print $1 " " $3 }' <<<"$rows")")
  [ "$(grep -c . <<<"$tags")" = 1 ] || { echo "反映の前から版が混ざっていた（$(tr '\n' ' ' <<<"$tags")）。戻り先は人が決める"; return 1; }
  # history の反映前の版と before の版
  [ "$from" = "$tags" ] || { echo "記録が食い違う：history では反映前が $from、before（$f）では $tags。戻り先は人が決める"; return 1; }
  # history のサービス別の ARN（state id=<番号> api=…,web=…,worker=…）と before の ARN
  st=$(grep -E "^[^ ]+ state id=$id " "$d/history" 2>/dev/null | tail -1 | awk '{ print $4 }')
  [ -n "$st" ] || { echo "記録（$d/history）に計画 $id のサービス別の向け先（state）が無い"; return 1; }
  [ "$(tr ',' '\n' <<<"$st" | sort)" = "$(awk '{ print $1 "=" $2 }' <<<"$rows" | sort)" ]     || { echo "記録が食い違う：history のサービス別の向け先（$st）と before（$f）の ARN が違う。戻り先は人が決める"; return 1; }
  if [ "$inuse" = 1 ]; then
    echo "反映中の印（$bin）がある：反映中か、途中で止まったかが確定していない。ops/teams.sh status $e で反映が動いていないこと（apply の画面・プロセスが終わっていること）を人が確かめてから、記録の戻り先へ --to $tags で戻す"
    return 1
  fi
  echo "$tags"
}

cmd_rollback() {
  local e="" to=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --to) to=${2-}; shift 2 ;;
      -*) die "知らないオプション: $1" ;;
      *) [ -z "$e" ] || die "環境は1つだけ: $1"; e=$1; shift ;;
    esac
  done
  [ -n "$e" ] || die "使い方: rollback <環境> [--to <タグ>]"
  check_env "$e"
  local d cur imgs tags; d=$(pdir "$e")
  for n in ops "$e"; do msg=$(envmap_check "$n") || die "$msg"; done
  imgs=$(running_images "$e") || die "$e の今の版を読めない"
  tags=$(tags_of "$imgs")
  if ! cur=$(running_tag "$e"); then cur=mixed; say "$imgs"; say "注意: 版が混ざっている（$(tr '\n' ' ' <<<"$tags")）"; fi
  if [ -z "$to" ]; then
    local r; r=$(recorded_target "$e") || die "記録から戻り先が決まらない（$r）。--to <タグ> で指定する（運営の版は ops/teams.sh status で見る）"
    to=$r
    say "戻り先: 最後に反映した計画の、反映の前の向け先（$to）"
  fi
  [[ "$to" =~ ^(p-$e-)?[0-9a-f]{7,40}$ ]] || die "戻り先のタグの形が違う: $to"
  [ "$to" != "$cur" ] || die "もう $to で動いている"
  say "戻します: $cur → $to（DB の中身はそのまま。初期化はしない。もう $to のサービスはそのまま、残りだけ戻す計画も通す）"
  say "注意: 版を戻しても、入れていた間に書かれた予約・取り消し・処理済みのキュー（売上の集計など）は戻らない（DB・キューはそのまま）"
  do_plan "$e" "$to" rollback
}

cmd_verify() {
  local e="" tag="" wait=10
  while [ $# -gt 0 ]; do
    case "$1" in
      --tag) tag=${2-}; shift 2 ;;
      --wait) wait=${2-}; shift 2 ;;
      -*) die "知らないオプション: $1" ;;
      *) [ -z "$e" ] || die "環境は1つだけ: $1"; e=$1; shift ;;
    esac
  done
  [ -n "$e" ] && [ -n "$tag" ] || die "使い方: verify <環境> --tag <タグ> [--wait <分>]"
  check_env "$e"
  [[ "$wait" =~ ^[0-9]+$ ]] || die "--wait は分（整数）"
  for n in ops "$e"; do msg=$(envmap_check "$n") || die "$msg"; done
  local d; d=$(pdir "$e")
  local dns url end=$(( $(date +%s) + wait * 60 )) imgs svc img_ok roll_ok h hw
  dns=$(aws_in "$e" elbv2 describe-load-balancers --names "tp-$e" --query 'LoadBalancers[0].DNSName' --output text 2>/dev/null | tr -d '\r')
  [ -n "$dns" ] && [ "$dns" != None ] || die "入口（ALB tp-$e）を読めない"
  url="http://$dns"
  while :; do
    img_ok=1; roll_ok=1
    imgs=$(running_images "$e") || imgs=""
    # 置き場まで比べる（自動反映の版と同じタグの文字でも、運営の置き場の版でなければ違う。12/8 レビュー）
    local oreg; oreg="$(envmap_get ops account)\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com/travel-pulse"
    if [ -z "$imgs" ] || grep -qvE "^(api|worker) $oreg/api:$tag\$|^web $oreg/web:$tag\$" <<<"$imgs"; then img_ok=0; fi
    svc=$(aws_in "$e" ecs describe-services --cluster "tp-$e" --services api web worker \
      --query 'services[].[serviceName,runningCount,desiredCount,length(deployments),deployments[0].rolloutState]' --output text 2>/dev/null | tr -d '\r') || svc=""
    [ "$(awk '$2 == $3 && $2 > 0 && $4 == 1 && $5 == "COMPLETED"' <<<"$svc" | grep -c .)" = 3 ] || roll_ok=0
    h=$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "$url/api/health"); hw=$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "$url/")
    if [ "$img_ok" = 1 ] && [ "$roll_ok" = 1 ] && [ "$h" = 200 ] && [ "$hw" = 200 ]; then break; fi
    if [ "$(date +%s)" -ge "$end" ]; then
      say "NG まだそろわない（${wait}分待った）"
      say "  版: $(tr '\n' ' ' <<<"${imgs:-読めない}")"
      say "  サービス（名前 動いている 希望 入れ替え中の数 状態）: $(tr '\n' ';' <<<"${svc:-読めない}")"
      say "  入口: /api/health $h ・ / $hw（000 はこの PC の IP が許可に無い・つながらない）"
      say "  入れ替えに失敗したサービスは ECS が前の版へ自動で戻す（deployment_circuit_breaker）。戻すなら: ops/participant-deploy.sh rollback $e"
      printf '%s verify-ng %s\n' "$(now)" "$tag" >>"$d/history"
      exit 1
    fi
    sleep "${TP_VERIFY_SLEEP:-15}"
  done
  printf '%s verified %s\n' "$(now)" "$tag" >>"$d/history"
  say "OK $e は $tag で動いている（3つのサービスの入れ替えが完了・/api/health と / が 200）"
  say "表で見る: ops/teams.sh status $e   採点の予行まで見るなら、初期化の OK をもらってから ops/reset.sh → ops/score.sh（DB の中身が消える）"
}

cmd_history() {
  [ $# = 1 ] || die "使い方: history <環境>"
  check_env "$1"
  cat "$OUT/$1/pdeploy/history" 2>/dev/null || say "記録なし"
}

main() {
  [ $# -ge 1 ] || usage
  local cmd=$1; shift
  case "$cmd" in
    check) cmd_check "$@" ;;
    build) cmd_build "$@" ;;
    plan) cmd_plan "$@" ;;
    rollback) cmd_rollback "$@" ;;
    verify) cmd_verify "$@" ;;
    history) cmd_history "$@" ;;
    *) usage ;;
  esac
}

# 入口は最後の1行（実行中に道具を書き換えても続きを実行しない。teams.sh と同じ）
main "$@"; exit $?
