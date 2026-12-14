# 大会の環境の障害の決めた値（ops/contest/faults-expected.conf）を読み、Terraform の出力 faults_summary と突き合わせる（1か所で決める）。
# ops/faults-check.sh と ops/contest-status.sh が使う。source して使う
#   faults_expected_load [ファイル]   … FAULTS_EXPECTED（環境→期待の文字列）を作る。読めない・書き方が違えば理由を出して 1
#   faults_expected_reason <環境> <今の値>  … 決めた値と違えば理由を出して 1。対象でない環境・同じなら何も出さず 0
#     今の値は ops/teams.sh summary の2列目（未設定は「-」、読めないは「?」）

declare -gA FAULTS_EXPECTED=()

faults_expected_load() {
  local f=${1:-${FAULTS_EXPECTED_FILE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../contest" && pwd)/faults-expected.conf}}
  local line e v rest n=0 verify=0
  [ -n "${1:-${FAULTS_EXPECTED_FILE:-}}" ] || verify=1
  FAULTS_EXPECTED=()
  [ -r "$f" ] || { echo "障害の決めた値のファイルを読めない: $f"; return 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    read -r e v rest <<<"$line"
    [[ "$e" =~ ^(master|team[1-6])$ ]] && [ -n "$v" ] && [ -z "$rest" ] && [[ "$v" =~ ^[a-z_]+(=[0-9A-Za-z%]+)?(,[a-z_]+(=[0-9A-Za-z%]+)?)*$ ]] \
      || { echo "障害の決めた値の書き方が違う（環境 期待の文字列）: $line"; return 1; }
    [ -z "${FAULTS_EXPECTED[$e]:-}" ] || { echo "障害の決めた値に同じ環境が2回: $e"; return 1; }
    FAULTS_EXPECTED[$e]=$v; n=$((n + 1))
  done <"$f"
  if [ "$verify" = 1 ]; then
    local ROOT; ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
    . "$ROOT/ops/lib/contest-teams.sh" && contest_teams_load || return 1
    local value=""
    for e in $EXECUTION_TEAMS; do
      v=${FAULTS_EXPECTED[$e]:-}
      [[ -n "$v" && ( -z "$value" || "$v" = "$value" ) ]] || { echo "障害の期待値が未指定または不統一: $e"; return 1; }
      value=$v
    done
  fi
  [ "$n" -gt 0 ] || { echo "障害の決めた値が1行も無い: $f"; return 1; }
}

faults_expected_reason() {
  local e=$1 now=$2 want=${FAULTS_EXPECTED[$1]:-}
  [ -n "$want" ] || return 0
  [ "$now" = "$want" ] && return 0
  case "$now" in
    '?') echo "障害の設定を読めない（決めた値 $want）" ;;
    -|'') echo "障害が決めた値と違う：今 -（未設定）・決めた値 $want（12/13 夜の手順で入れる）" ;;
    *) echo "障害が決めた値と違う：今 $now・決めた値 $want（12/13 夜の手順で入れる）" ;;
  esac
  return 1
}
