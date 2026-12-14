#!/usr/bin/env bash
# 参加者リポジトリへの「他チームの人の書き込み」を見つける（運営専用・GitHub は読むだけ。防がない＝見つけるだけ。docs/final-check-1213.md「GitHub の書き込みの見張り」）。
# 背景：組織のメンバー14人が team01〜06 の全部に write を持ち、他チームの main へも push できる（main への push はそのチームの AWS へ自動デプロイ）。
# 組織の設定は変えない方針（12/12 藤原さん・案B）。防ぐ側（main のルールセット）は小鷹さんに相談中。
#
#   ops/github-push-audit.sh [--from <時刻>] [--to <時刻>] [--roster <名簿>] [--notify]
#     --from / --to  既定 2026-12-14T09:00+09:00 〜 2026-12-18T03:00+09:00（大会期間。形 YYYY-MM-DDTHH:MM[:SS] と Z か ±HH:MM）
#     --roster       名簿「GitHubログイン<TAB>teamN」（# から後は無視）。既定 ops/.out/github-roster.tsv（git に入らない）。
#                    ファイルが無ければ SSM SecureString /travel-pulse/ops/github-roster（運営アカウント。TP_GH_AUDIT_PROFILE か AWS_PROFILE）を読む。
#                    どちらも無い・空・形が違う → 判定できない（3）。黙って全部 OK にしない
#     --notify       新しく見つけた NG（前回知らせた分を除く）と「確かめられない」（1時間ごと）を、運営の部屋（SNS tp-ops-watch → Teams）へ送る。
#                    送れたときだけ「知らせた」を記録する（送れなければ次の回にもう一度）。--notify なしの手で流す回は記録を変えない
# 読むもの：日程正本の全実行リポジトリの
#   GET /repos/{owner}/{repo}/activity（push・force push・ブランチの作成と削除・PR のマージ。どのブランチも）と
#   GET /repos/{owner}/{repo}/events（タグ・リリース・Issue・PR・コメント・fork など。activity を読めなければ push もここから＝遅れることがある）
# 許すもの：名簿でそのチームの人・運営（fujiken-mc・kodakdiary）・GitHub Actions の bot（github-actions[bot]）。TP_GH_AUDIT_ALLOW（空白区切り）で足せる
# 出すもの：NG の表（ログイン名だけ。名簿の人の名前は出さない）、記録 ops/.out/github-audit/<時刻>.json と取ってきたページ <時刻>-raw/
# 終わりの値：0＝見つからない（実行6組を全部読めた・名簿あり）・1＝見つかった・2＝使い方の誤り・3＝読めない／名簿が無い（見つかったものがあっても 3）・
#   4＝--notify で送れなかった（結果の値より優先しない＝3・1 のときはそれを返し、送れなかったことは画面と cron.log に出す）
# 認証：今の gh のログイン（読むだけ。gh api の GET だけを通す柵）。AWS は名簿の SSM を読むときと --notify のときだけ（ssm get-parameter・sns publish だけを通す柵）
# 試験のための差し替え：GH_CLI・AWS_CLI・TP_GH_AUDIT_OUT（記録の置き場）・TP_GH_AUDIT_NOW（今の時刻）・TP_GH_AUDIT_RETRY_SLEEP（やり直しの待ち秒。既定 3）・
#   TP_GH_AUDIT_MAX_PAGES（1つの読み先のページの上限。既定 30）・TP_GH_AUDIT_TIMEOUT（gh の1回の秒。既定 60）・TP_GH_ROSTER_SSM（SSM の名前。空なら SSM を読まない）・TP_GH_AUDIT_TOPIC（SNS の ARN）
set -uo pipefail
export PYTHONUTF8=1   # Windows の aws が日本語を Shift-JIS で出すのを UTF-8 に（ops/lib/envmap.sh・12/13 朝）

ORG=mother-computer
REPO_PREFIX=techcon-2026-MothCom-Travel-team0
DEF_FROM=2026-12-14T09:00+09:00
DEF_TO=2026-12-18T03:00+09:00
OPS_ALLOW="fujiken-mc kodakdiary github-actions[bot]"
REGION=ap-northeast-1
DEF_TOPIC=arn:aws:sns:ap-northeast-1:481116707014:tp-ops-watch

usage() {
  cat <<'EOF'
使い方: ops/github-push-audit.sh [--from <時刻>] [--to <時刻>] [--roster <名簿>] [--notify]
  既定の期間 2026-12-14T09:00+09:00 〜 2026-12-18T03:00+09:00。名簿 ops/.out/github-roster.tsv（無ければ SSM /travel-pulse/ops/github-roster）
  終わりの値 0＝見つからない・1＝見つかった・2＝使い方の誤り・3＝読めない／名簿が無い・4＝知らせを送れなかった
EOF
}

# 読むだけの柵：gh は「gh api <パス> [-i]」だけ（-X・-f・-F・--input などの書き込みになる引数を止める）
ro_gh() {
  [ "${1:-}" = api ] || { echo "止めました: gh ${1:-} は呼ばない（gh api の GET だけ）" >&2; return 97; }
  local a
  for a in "${@:2}"; do
    case "$a" in
      -i|--include) ;;
      -*) echo "止めました: gh api に $a は渡さない（読むだけ）" >&2; return 97 ;;
      repos/"$ORG"/"$REPO_PREFIX"[1-6]/activity\?*|repos/"$ORG"/"$REPO_PREFIX"[1-6]/events\?*) ;;
      https://api.github.com/repositories/[0-9]*/activity\?*|https://api.github.com/repositories/[0-9]*/events\?*) ;;
      *) echo "止めました: gh api の読み先が想定外: $a" >&2; return 97 ;;
    esac
  done
  # 回線が遅いと1回の呼び出しが数分止まる（12/12 実測）。1回 TP_GH_AUDIT_TIMEOUT 秒（既定 60）で切ってやり直す
  if command -v timeout >/dev/null; then MSYS_NO_PATHCONV=1 timeout "$GH_TIMEOUT" "$GH_REAL" "$@"; else MSYS_NO_PATHCONV=1 "$GH_REAL" "$@"; fi
}
ro_aws() {
  case "${1:-} ${2:-}" in
    "ssm get-parameter") ;;
    "sns publish") [ "$NOTIFY" = 1 ] || { echo "止めました: --notify なしで sns publish" >&2; return 97; } ;;
    *) echo "止めました: aws ${1:-} ${2:-} は呼ばない" >&2; return 97 ;;
  esac
  MSYS_NO_PATHCONV=1 "$AWS_REAL" "$@"
}

to_utc() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?(Z|[+-][0-9]{2}:[0-9]{2})$ ]] || return 1
  date -u -d "$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null
}

# 1回の GET（やり直し3回）。ヘッダーを $1.h、中身を $1 に。失敗は理由を標準出力に
gh_get() {
  local out=$1 url=$2 try=0 err
  while :; do
    try=$((try + 1))
    if ro_gh api -i "$url" > "$out.all" 2> "$out.err"; then
      tr -d '\r' < "$out.all" | awk -v H="$out.h" -v B="$out" 'body { print > B; next } /^$/ { body = 1; next } { print > H }'
      [ -f "$out" ] || : > "$out"
      rm -f "$out.all" "$out.err"
      return 0
    fi
    err=$(head -c 300 "$out.err" | tr -d '\r' | tr '\n' ' ')
    [ -n "$err" ] || err="応答が無い（${GH_TIMEOUT} 秒で切った・回線）"
    [ "$try" -lt 3 ] || { echo "$err"; rm -f "$out.all"; return 1; }
    case "$err" in *"HTTP 404"*|*"HTTP 401"*|*"Not Found"*|*"Bad credentials"*) echo "$err"; rm -f "$out.all"; return 1 ;; esac
    sleep "$RETRY_SLEEP"
  done
}

# 1つの読み先（activity か events）を新しい順にたどる。期間の始まりより古いものが出たらやめる
fetch_src() {
  local team=$1 src=$2 n=0 url f why oldest next
  local repo=$ORG/$REPO_PREFIX${team#team}
  url="repos/$repo/$src?per_page=100"; [ "$src" = activity ] && url="$url&direction=desc"
  while :; do
    n=$((n + 1))
    [ "$n" -le "$MAXP" ] || { echo "##SRC $team $src ng ページが $MAXP を超えた（TP_GH_AUDIT_MAX_PAGES）" >> "$W/src"; return; }
    f=$RAW/$team-$src-$(printf %03d "$n").json
    if ! why=$(gh_get "$f" "$url"); then echo "##SRC $team $src ng $n ページ目を読めない: $why" >> "$W/src"; return; fi
    head -c 1 "$f" | grep -q '\[' || { echo "##SRC $team $src ng $n ページ目の形が想定と違う（配列でない）" >> "$W/src"; return; }
    oldest=$(grep -oE '"(timestamp|created_at)": ?"[0-9TZ:-]+"' "$f" | sed -E 's/.*"([0-9TZ:-]+)"$/\1/' | sort | head -1)
    next=$(grep -i '^link:' "$f.h" 2>/dev/null | grep -oE '<[^>]+>; rel="next"' | sed -E 's/^<([^>]+)>.*/\1/' | head -1)
    rm -f "$f.h"
    [ -z "$next" ] && break
    [ -n "$oldest" ] && [[ "$oldest" < "$FROM" ]] && break
    [ "$next" != "$url" ] || { echo "##SRC $team $src ng 続きの印が前と同じ（読み終われない）" >> "$W/src"; return; }
    url=$next
  done
  echo "##SRC $team $src ok" >> "$W/src"
}

# 名簿を ##ROSTER の行に（形が違う行があれば ##ROSTERERR）
roster_lines() {
  awk -F'\t' '
    { sub(/\r$/, ""); sub(/#.*/, ""); gsub(/^[ \t]+|[ \t]+$/, "") }
    $0 == "" { next }
    { if (NF != 2 && split($0, s, /[ \t]+/) == 2) { $1 = s[1]; $2 = s[2]; NF = 2 } }
    NF != 2 { print "##ROSTERERR " NR " 行目の形が違う（GitHubログイン<TAB>teamN）"; next }
    { t = $2; if (t ~ /^team0[1-6]$/) t = "team" substr(t, 6) }
    $1 !~ /^[A-Za-z0-9][A-Za-z0-9-]*$/ || length($1) > 39 { print "##ROSTERERR " NR " 行目のログインの形が違う"; next }
    t !~ /^team[1-6]$/ { print "##ROSTERERR " NR " 行目のチームの形が違う（team1〜6）"; next }
    { print "##ROSTER " $1 " " t; n++ }
    END { if (n == 0) print "##ROSTERERR 名簿が空（1行も無い）" }'
}

load_roster() {
  if [ -n "$ROSTER" ]; then
    [ -f "$ROSTER" ] || { echo "##ROSTERERR 名簿のファイルが無い: $ROSTER"; return; }
    echo "名簿: $ROSTER" >&2
    roster_lines < "$ROSTER"; return
  fi
  if [ -f "$DEF_ROSTER" ]; then echo "名簿: $DEF_ROSTER" >&2; roster_lines < "$DEF_ROSTER"; return; fi
  [ -n "$SSM_NAME" ] || { echo "##ROSTERERR 名簿が無い（$DEF_ROSTER も SSM も無い）"; return; }
  local v err
  if v=$(ro_aws ssm get-parameter --region "$REGION" --name "$SSM_NAME" --with-decryption --query Parameter.Value --output text 2> "$W/ssm.err"); then
    echo "名簿: SSM $SSM_NAME" >&2
    printf '%s\n' "$v" | roster_lines
  else
    err=$(head -c 200 "$W/ssm.err" | tr -d '\r' | tr '\n' ' ')
    case "$err" in *ParameterNotFound*) err="SSM に $SSM_NAME が無い" ;; esac
    echo "##ROSTERERR 名簿が無い（$DEF_ROSTER が無く、SSM も読めない: $err）"
  fi
}

main() {
  # MSYS_NO_PATHCONV は全体には付けない（node に渡す手元のパスを Windows の形に直してもらう）。gh・aws を呼ぶときだけ付ける
  export AWS_PAGER=""
  GH_REAL=${GH_CLI:-gh}; AWS_REAL=${AWS_CLI:-aws}
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  MAXP=${TP_GH_AUDIT_MAX_PAGES:-30}; RETRY_SLEEP=${TP_GH_AUDIT_RETRY_SLEEP:-3}; GH_TIMEOUT=${TP_GH_AUDIT_TIMEOUT:-60}
  [[ "$GH_TIMEOUT" =~ ^[1-9][0-9]*$ ]] || { echo "TP_GH_AUDIT_TIMEOUT は数字"; return 2; }
  [[ "$MAXP" =~ ^[1-9][0-9]*$ ]] || { echo "TP_GH_AUDIT_MAX_PAGES は数字"; return 2; }
  DEF_ROSTER=${TP_GH_AUDIT_DEF_ROSTER:-$ROOT/ops/.out/github-roster.tsv}   # 試験は手元の本物の名簿を読まないよう差し替える（12/13：名簿を置いたら試験の6件が落ちた）
  SSM_NAME=${TP_GH_ROSTER_SSM-/travel-pulse/ops/github-roster}
  local from=$DEF_FROM to=$DEF_TO a
  ROSTER=""; NOTIFY=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --from) from=${2:-}; shift 2 || { usage; return 2; } ;;
      --to) to=${2:-}; shift 2 || { usage; return 2; } ;;
      --roster) ROSTER=${2:-}; [ -n "$ROSTER" ] || { usage; return 2; }; shift 2 ;;
      --notify) NOTIFY=1; shift ;;
      -h|--help) usage; return 2 ;;
      *) echo "知らない引数: $1"; usage; return 2 ;;
    esac
  done
  FROM=$(to_utc "$from") || { echo "--from の形が違う: $from（例 2026-12-14T09:00+09:00）"; return 2; }
  TO=$(to_utc "$to") || { echo "--to の形が違う: $to（例 2026-12-18T03:00+09:00）"; return 2; }
  [[ "$FROM" < "$TO" ]] || { echo "--from（$FROM）が --to（$TO）より後か同じ"; return 2; }
  local NOW
  if [ -n "${TP_GH_AUDIT_NOW:-}" ]; then NOW=$(to_utc "$TP_GH_AUDIT_NOW") || { echo "TP_GH_AUDIT_NOW の形が違う"; return 2; }
  else NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); fi
  command -v node >/dev/null || { echo "node が無い（判定に使う）"; return 2; }
  for a in ${TP_GH_AUDIT_ALLOW:-}; do [[ "$a" =~ ^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$ ]] || { echo "TP_GH_AUDIT_ALLOW の形が違う: $a"; return 2; }; done

  . "$ROOT/ops/lib/contest-teams.sh" && contest_teams_load || return 2
  local out_dir=${TP_GH_AUDIT_OUT:-$ROOT/ops/.out/github-audit} ts base i=1
  mkdir -p "$out_dir" || { echo "記録の置き場を作れない: $out_dir"; return 2; }
  base=$(date +%Y%m%d-%H%M%S); ts=$base
  until mkdir "$out_dir/$ts-raw" 2>/dev/null; do
    i=$((i + 1)); [ "$i" -le 99 ] || { echo "記録の置き場を作れない: $out_dir/$base-raw"; return 2; }
    ts=$base-$i
  done
  RAW=$out_dir/$ts-raw; W=$RAW/.work; mkdir "$W" || return 2; : > "$W/src"
  # 古い記録は2日で消す（5分ごとに流すと1日に288回分たまる）
  find "$out_dir" -maxdepth 1 -name '2*' -mmin +2880 -exec rm -rf {} + 2>/dev/null

  local roster; roster=$(load_roster)
  echo "期間 $FROM 〜 $TO（UTC）・$ORG の team01〜06 を読む（読むだけ）"
  local n t role
  for t in $EXECUTION_TEAMS; do
    fetch_src "$t" activity
    fetch_src "$t" events
  done

  local json=$out_dir/$ts.json state=$out_dir/state.json next=$W/state.next.json note=$W/notify.txt rc
  {
    echo "##PARAM from $FROM"; echo "##PARAM to $TO"; echo "##PARAM now $NOW"; echo "##PARAM org $ORG"
    for a in $OPS_ALLOW ${TP_GH_AUDIT_ALLOW:-}; do echo "##ALLOW $a"; done
    printf '%s\n' "$roster"
    for t in $EXECUTION_TEAMS; do
      n=${t#team}
      role=participant
      [[ " $REFERENCE_TEAMS " == *" $t "* ]] && role=reference
      echo "##REPO $t $ORG/$REPO_PREFIX$n $role"
    done
    cat "$W/src"
    local f b
    for f in "$RAW"/team*-*.json; do
      [ -f "$f" ] || continue
      b=${f##*/}; b=${b%.json}
      echo "##PAGE ${b%%-*} $(echo "$b" | cut -d- -f2) $(echo "$b" | cut -d- -f3)"
      tr -d '\r' < "$f"; echo
    done
  } > "$W/input"
  (cd "$ROOT" && node ops/lib/github-push-audit.cjs run "$json" "$state" "$next" "$note") < "$W/input"; rc=$?
  case "$rc" in 0|1|3) ;; *) echo "NG 判定できない（node が $rc で終わった）"; rc=3 ;; esac
  echo "記録: $json（取ってきたページ: $RAW）"

  if [ "$NOTIFY" = 1 ]; then
    if [ -s "$note" ]; then
      local subj body
      subj=$(head -1 "$note"); body=$(tail -n +2 "$note")
      if ro_aws sns publish --region "$REGION" --topic-arn "${TP_GH_AUDIT_TOPIC:-$DEF_TOPIC}" --subject "$subj" --message "$body" > "$W/sns.out" 2> "$W/sns.err"; then
        mv "$next" "$state"; echo "運営の部屋へ知らせた: $subj"
      else
        echo "NG 運営の部屋へ知らせられなかった（次の回にもう一度送る）: $(head -c 300 "$W/sns.err" | tr -d '\r' | tr '\n' ' ')"
        [ "$rc" = 0 ] && rc=4
      fi
    else
      mv "$next" "$state"; echo "運営の部屋へ知らせる新しいものは無い"
    fi
  fi
  return "$rc"
}

main "$@"
