#!/usr/bin/env bash
# 大会の環境に障害が決めた値で入っているかを確かめる（運営専用・読むだけ。AWS は変えない。Terraform の作業フォルダの準備〔init〕だけ手元に書く）。
#   bash ops/faults-check.sh [環境…]
#   既定は ops/contest/faults-expected.conf に書いた全部の環境（実行6組）。12/13 夜の「障害を入れる」の後・紐づけの前に流す
#   環境ごとに Terraform の出力 faults_summary（ops/teams.sh summary）を決めた値と突き合わせ、OK / NG を1行ずつ。
#   1つでも NG（違う・未設定・読めない）なら終了コード 1。使い方の誤り・決めた値のファイルの誤りは 2
# 運営の SSO にログインしてから流す（aws sso login --profile techcon。AWS_PROFILE=techcon）
# 試験のための差し替え：FAULTS_CHECK_TEAMS（ops/teams.sh）・FAULTS_EXPECTED_FILE（決めた値のファイル）
set -uo pipefail
export PYTHONUTF8=1   # Windows の aws が日本語を Shift-JIS で出すのを UTF-8 に（ops/lib/envmap.sh・12/13 朝）

main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  local TEAMS=${FAULTS_CHECK_TEAMS:-$ROOT/ops/teams.sh}
  # shellcheck source=lib/faults-expected.sh
  . "$ROOT/ops/lib/faults-expected.sh"
  local msg; msg=$(faults_expected_load) || { echo "NG $msg"; return 2; }
  faults_expected_load >/dev/null
  local envs=() e
  for e in "$@"; do
    [[ "$e" =~ ^(master|team[1-6])$ ]] || { echo "使い方: ops/faults-check.sh [環境…]（既定は決めた値のファイルの全部の環境）" >&2; return 2; }
    [ -n "${FAULTS_EXPECTED[$e]:-}" ] || { echo "$e は決めた値のファイル（ops/contest/faults-expected.conf）に無い＝突き合わせる相手が無い" >&2; return 2; }
    envs+=("$e")
  done
  if [ ${#envs[@]} = 0 ]; then
    . "$ROOT/ops/lib/contest-teams.sh" && contest_teams_load || return 2
    for e in master $EXECUTION_TEAMS; do [ -n "${FAULTS_EXPECTED[$e]:-}" ] && envs+=("$e"); done
  fi
  local summ line now why ng=0
  summ=$(bash "$TEAMS" summary "${envs[@]}" 2>&1)
  for e in "${envs[@]}"; do
    line=$(awk -F'\t' -v e="$e" '$1 == e' <<<"$summ")
    if [ -z "$line" ]; then now='?'; else now=$(cut -f2 <<<"$line" | tr -d '\r'); [ -n "$now" ] || now='?'; fi
    if why=$(faults_expected_reason "$e" "$now"); then
      echo "OK $e $now"
    else
      ng=1; echo "NG $e $why"
    fi
  done
  if [ "$ng" = 1 ] && ! grep -qE $'^(master|team[1-6])\t' <<<"$summ"; then
    echo "（ops/teams.sh summary の出力: $(tr -d '\r' <<<"$summ" | grep -v '^$' | tail -1 | cut -c1-200)）"
  fi
  [ "$ng" = 0 ] && echo "障害: すべて決めた値" || echo "障害: 決めた値と違う環境がある（入れ忘れ・違う値。12/13 夜の手順で入れてから流し直す）"
  return $ng
}
main "$@"; exit $?
