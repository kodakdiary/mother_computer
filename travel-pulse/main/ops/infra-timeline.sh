#!/usr/bin/env bash
# 大会の後に、チームのアカウントの AWS 上の変更（作った・消した・設定を変えた）を年表にする（運営専用・読むだけ。AWS を変えない）。
# 12/12 小鷹さんの依頼「インフラ側の採点は後追いになるので、AWS 上の変更を後から追えるように」。使い方は docs/scoring-runbook.md
#
#   ops/infra-timeline.sh <team1〜team6> [開始] [終了] [--operators "fujihara kodaka"] [--no-github]
#     開始・終了  既定 2026-12-14T09:00+09:00 〜 2026-12-18T00:00+09:00（参加者が AWS を操作できる時間。形 YYYY-MM-DDTHH:MM[:SS] と Z か ±HH:MM）
#     --operators 運営の SSO のユーザー名（AdministratorAccess で入ったこの人たちを「運営」。ほかの人の AdministratorAccess は「要確認」）
#     --no-github GitHub の Actions の run を読みに行かない（証拠の欄は「確認できず」になる）
#
# 読むもの：
#   ① CloudTrail の Event history（書き込みの管理イベントだけ＝ReadOnly=false。ap-northeast-1 と us-east-1〔IAM・コンソールのサインインなど〕）
#      → 時刻・誰（参加者の SSO のユーザー名）・操作・資源・成功／失敗・接続元
#   ② AWS Config の構成の記録（infra/modules/audit-log。東京）
#      → ①に出てくる資源ごとに get-resource-config-history を読み、操作の後 15 分以内の記録と1つ前の記録の違いを「変更前→後」に出す。
#        操作に結び付かない記録（AWS のサービスによる変化など）も別の行で出す
# 列：時刻(JST)・チーム・操作した人・区分・資源・操作・変更前→後・証拠。決められないものは必ず「確認できず」と書く（空にしない）。
#   操作した人：人＝SSO のユーザー名／GitHub からの反映＝participant-teamN-deploy（run 番号つき）／運営の自動＝tp-teamN-ops-watch など役割の名前
#   証拠：CloudTrail の出来事の ID・Config の記録の時刻と ID・GitHub からの反映は Actions の run（gh で読めれば URL・コミット・結果。読めなければ「確認できず」）
#   GitHub の run：参加者のワークフローの役割のセッション名 actions-<run番号>-<試行> から、mother-computer/techcon-2026-MothCom-Travel-team0N の run を
#   gh api で読む（読むだけ。TP_TIMELINE_REPO_FMT で形を変えられる。%s＝チームの番号 1〜6）
# 区分（誰）：参加者（tp-participant の SSO）・参加者CD（participant-teamN-deploy）・運営（--operators の AdministratorAccess）・
#   運営(見張り)（tp-teamN-ops-watch*）・運営(CI)（github-terraform-*）・アプリ（tp-teamN-ecs-*）・AWS（サービス）・要確認（ほかの人の管理者の権限・
#   OrganizationAccountAccessRole・root）・不明。運営・見張り・CI・アプリ・AWS には「運営側」の印を付ける
# 出すもの：ops/.out/infra-timeline/<チーム>-<時刻>.csv（全行。Excel で開ける BOM 付き）・.md（参加者・要確認・不明の行と、運営側の数）・
#   -raw/（取ってきたページそのもの＝証拠）。出し先は TP_TIMELINE_OUT_DIR で変えられる
# 終わりの値：0＝作れた・2＝使い方の誤り・3＝読めない（ログイン切れ・アカウント違い・途中で失敗。半端な年表を「全部」と言わない）
#
# 限界：Event history は 90 日で消える（大会の後すぐ流す）。データイベント（S3 のオブジェクト・Lambda の呼び出し）と読むだけの操作は入らない。
#   Config の記録は 12/12 から（それより前の変化は無い）・ENI は記録しない・東京だけ。「変更前→後」は時刻で結び付けた推定
# 読むだけの柵：aws は ro_aws を通してだけ呼ぶ。AWS_CLI を差し替えると偽物の AWS で試せる（ops/test/infra-timeline-test.sh）
set -uo pipefail

DEF_FROM=2026-12-14T09:00+09:00
DEF_TO=2026-12-18T00:00+09:00
DEF_OPERATORS="fujihara kodaka"
DEF_REPO_FMT=mother-computer/techcon-2026-MothCom-Travel-team0%s
READ_ONLY_CALLS="sts:get-caller-identity account:get-account-information cloudtrail:lookup-events configservice:list-discovered-resources configservice:get-resource-config-history"

usage() {
  cat <<'EOF'
使い方: ops/infra-timeline.sh <team1〜team6> [開始] [終了] [--operators "fujihara kodaka"] [--no-github]
  既定の期間 2026-12-14T09:00+09:00 〜 2026-12-18T00:00+09:00。読むだけ。出し先 ops/.out/infra-timeline/
  終わりの値 0＝作れた・2＝使い方の誤り・3＝読めない
EOF
}

ro_aws() {
  case " $READ_ONLY_CALLS " in
    *" ${1:-}:${2:-} "*) "$AWS_REAL" "$@" ;;
    *) echo "止めました: 読むだけの道具が「${1:-} ${2:-}」を呼ぼうとした" >&2; return 97 ;;
  esac
}

to_utc() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?(Z|[+-][0-9]{2}:[0-9]{2})$ ]] || return 1
  date -u -d "$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null
}

# 1段目の "NextToken"/"nextToken"（AWS CLI の JSON は4字下げ）
next_token() { tr -d '\r' < "$1" | sed -n 's/^    "[Nn]extToken": "\(.*\)",\{0,1\}$/\1/p' | head -1; }

fail() { echo "NG $*"; exit 3; }

# node（Windows の node.exe）へ渡すパス。Git Bash では MSYS_NO_PATHCONV=1 で /c/… のまま渡り、node が C:\c\… と読む（12/12 実機）ので Windows の形にする
np() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

main() {
  export MSYS_NO_PATHCONV=1 AWS_PAGER=""
  export AWS_RETRY_MODE=${AWS_RETRY_MODE:-standard} AWS_MAX_ATTEMPTS=${AWS_MAX_ATTEMPTS:-10}   # lookup-events は1秒に2回まで
  AWS_REAL=${AWS_CLI:-aws}; AWS=ro_aws
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  local MAXP=${TP_TIMELINE_MAX_PAGES:-5000}
  local team="" from=$DEF_FROM to=$DEF_TO operators=$DEF_OPERATORS n=0 github=1
  while [ $# -gt 0 ]; do
    case "$1" in
      --operators) [[ "${2:-}" =~ ^[A-Za-z0-9._@\ -]+$ ]] || { echo "--operators の形が違う"; return 2; }; operators=$2; shift 2 ;;
      --no-github) github=0; shift ;;
      -h|--help) usage; return 2 ;;
      -*) echo "知らない引数: $1"; usage; return 2 ;;
      *) n=$((n + 1)); case $n in 1) team=$1 ;; 2) from=$1 ;; 3) to=$1 ;; *) echo "引数が多い: $1"; usage; return 2 ;; esac; shift ;;
    esac
  done
  [[ "$team" =~ ^team[1-6]$ ]] || { echo "チームは team1〜team6（今 ${team:-空}）"; usage; return 2; }
  local FROM TO
  FROM=$(to_utc "$from") || { echo "開始の形が違う: $from（例 2026-12-14T09:00+09:00）"; return 2; }
  TO=$(to_utc "$to") || { echo "終了の形が違う: $to（例 2026-12-18T00:00+09:00）"; return 2; }
  [[ "$FROM" < "$TO" ]] || { echo "開始（$FROM）が終了（$TO）より後か同じ"; return 2; }
  # Config の記録を読む下限（期間の3日前。変更前の記録を取るため。下限なしだと空のページが続いて読み終わらない＝12/12 実機）
  local EARLY; EARLY=$(date -u -d "$FROM - 3 days" +%Y-%m-%dT%H:%M:%SZ) || { echo "日付を計算できない"; return 2; }
  command -v node >/dev/null || { echo "node が無い（集計に使う）"; return 2; }

  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  local why; why=$(envmap_check "$team") || fail "$why"

  local out_dir=${TP_TIMELINE_OUT_DIR:-$ROOT/ops/.out/infra-timeline} base i=1 ts
  mkdir -p "$out_dir" || { echo "出し先を作れない: $out_dir"; return 2; }
  base=$team-$(date +%Y%m%d-%H%M%S); ts=$base
  until mkdir "$out_dir/$ts-raw" 2>/dev/null; do
    i=$((i + 1)); [ "$i" -le 99 ] || { echo "出し先を作れない: $out_dir/$base-raw"; return 2; }
    ts=$base-$i
  done
  local RAW=$out_dir/$ts-raw; mkdir -p "$RAW/ct" "$RAW/cfg"
  local LIB=$ROOT/ops/lib/infra-timeline.cjs
  echo "$team の変更の年表：期間 $FROM 〜 $TO（UTC）。CloudTrail（書き込みだけ）と Config を読む（読むだけ）"

  # ① CloudTrail の Event history
  local r p tok prev f total=0
  for r in ap-northeast-1 us-east-1; do
    p=0; tok=""
    while :; do
      p=$((p + 1)); [ "$p" -le "$MAXP" ] || fail "$r のページが $MAXP を超えた（TP_TIMELINE_MAX_PAGES）"
      f=$RAW/ct/$r-$(printf %05d "$p").json
      local -a args=(cloudtrail lookup-events --region "$r" --lookup-attributes AttributeKey=ReadOnly,AttributeValue=false
                     --start-time "$FROM" --end-time "$TO" --max-results 50 --no-paginate --output json)
      [ -n "$tok" ] && args+=(--next-token "$tok")
      aws_in "$team" "${args[@]}" > "$f" 2> "$f.err" || fail "$r の CloudTrail の $p ページ目を読めない: $(head -c 300 "$f.err" | tr -d '\r' | tr '\n' ' ')"
      rm -f "$f.err"
      grep -q '"Events"' "$f" || fail "$r の CloudTrail の $p ページ目の形が想定と違う"
      prev=$tok; tok=$(next_token "$f")
      [ -z "$tok" ] && break
      [ "$tok" != "$prev" ] || fail "$r の CloudTrail の続きの印が前と同じ（読み終われない）"
    done
    total=$((total + p))
  done
  echo "CloudTrail：$total ページ"

  # ② Config：①に出てくる資源ごとの構成の記録
  local list k=0 type name id ids got
  list=$(node "$(np "$LIB")" resources "$(np "$RAW")") || fail "CloudTrail のページを読めない"
  while IFS=$'\t' read -r type name; do
    [ -n "$type" ] || continue
    k=$((k + 1))
    # Config の ID を探す：名前そのもの（ID のことが多い）→ 名前で探す → ARN・URL の最後の部分の名前で探す
    id=""
    for got in "--resource-ids $name" "--resource-name $name" "--resource-name ${name##*[/:]}"; do
      # shellcheck disable=SC2086
      ids=$(aws_in "$team" configservice list-discovered-resources --region ap-northeast-1 --resource-type "$type" ${got%% *} "${got#* }" \
              --include-deleted-resources --query 'resourceIdentifiers[0].resourceId' --output text 2>"$RAW/cfg/$k.err") || {
        grep -q "ValidationException\|InvalidParameterValue" "$RAW/cfg/$k.err" && continue
        fail "Config で $type $name を探せない: $(head -c 300 "$RAW/cfg/$k.err" | tr -d '\r' | tr '\n' ' ')"
      }
      ids=${ids//$'\r'/}; ids=${ids//[[:space:]]/}
      [ -n "$ids" ] && [ "$ids" != None ] && { id=$ids; break; }
    done
    rm -f "$RAW/cfg/$k.err"
    [ -n "$id" ] || continue   # Config が記録しない種類・ENI・12/12 より前に消えた資源
    printf '%s\t%s\t%s\n' "$type" "$name" "$id" > "$RAW/cfg/$k.meta"
    p=0; tok=""
    while :; do
      p=$((p + 1)); [ "$p" -le "$MAXP" ] || fail "Config の $type $id のページが $MAXP を超えた"
      f=$RAW/cfg/$k-$(printf %05d "$p").json
      local -a cargs=(configservice get-resource-config-history --region ap-northeast-1 --resource-type "$type" --resource-id "$id"
                      --earlier-time "$EARLY" --later-time "$TO" --chronological-order Forward --limit 100 --no-paginate --output json)
      [ -n "$tok" ] && cargs+=(--next-token "$tok")
      aws_in "$team" "${cargs[@]}" > "$f" 2> "$f.err" || fail "Config の $type $id の記録を読めない: $(head -c 300 "$f.err" | tr -d '\r' | tr '\n' ' ')"
      rm -f "$f.err"
      prev=$tok; tok=$(next_token "$f")
      [ -z "$tok" ] && break
      [ "$tok" != "$prev" ] || fail "Config の $type $id の続きの印が前と同じ"
    done
  done <<< "$list"
  echo "Config：資源 $k 個を探した（記録のあるもの $(find "$RAW/cfg" -name '*.meta' | wc -l) 個）"

  # ③ GitHub の Actions の run（参加者の自動デプロイ。読めなければ書かない＝年表では「確認できず」）
  : > "$RAW/runs.tsv"
  local run url repo
  repo=$(printf "${TP_TIMELINE_REPO_FMT:-$DEF_REPO_FMT}" "${team#team}")
  if [ "$github" = 1 ]; then
    local GH=${GH_CLI:-gh}
    if command -v "$GH" >/dev/null 2>&1; then
      for run in $(node "$(np "$LIB")" runs "$(np "$RAW")"); do
        [[ "$run" =~ ^[0-9]+$ ]] || continue
        if url=$("$GH" api "repos/$repo/actions/runs/$run" --jq '[.html_url, .head_sha, .event, .conclusion, .actor.login] | @tsv' 2>/dev/null); then
          printf '%s\t%s\n' "$run" "${url//$'\r'/}" >> "$RAW/runs.tsv"
        fi
      done
    else
      echo "注意: gh が無いので GitHub の run は読まない（証拠は「確認できず」）"
    fi
  fi
  node "$(np "$LIB")" build "$(np "$RAW")" "$(np "$out_dir/$ts")" "$team" "$FROM" "$TO" "$operators" || fail "年表を作れない"
  echo "出した: $out_dir/$ts.csv・$out_dir/$ts.md（取ってきたページ: $RAW/）"
  return 0
}

main "$@"
