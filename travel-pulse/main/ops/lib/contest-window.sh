# 大会の期間の決まり（運営の道具が共通に読む。docs/contest-overview.md X11＝12/10 決定）
#  - 大会の全実行環境（参考組を含む）は、2026-12-14 00:00（日本時間）から「採点が確定した」印が置かれるまで、書き込む初期化（ops/reset.sh）を止める。
#    終わりは時刻（12/18 0:00）ではなく、採点が確定した印（ops/score-all.sh confirm が置く）。採点の流し直しがあっても初期化で証拠を消さない
#  - 例外は ops/reset.sh の --during-contest=<環境>（いつもの藤原さんか小鷹さんの OK に加えて、大会中だと分かったうえで流す印）
#  - master だけ対象外。日程ファイルの読取不能や参加資格によって保護を外さない
# 試験用に差し替えられる値：CONTEST_NOW（今の時刻・エポック秒）、TP_SCORE_DIR（採点の記録の置き場。既定 ops/.out/score）
CONTEST_START_EPOCH=1797174000   # 2026-12-14T00:00:00+09:00
CONTEST_START_TEXT='2026-12-14 00:00（日本時間）'

contest_official_env() { [ "$1" != master ]; }

# 採点が確定した印（ops/score-all.sh confirm が書く）。中身は1行「確定 <採点の回> <誰> <エポック秒>」
contest_final_mark() { local root=$1; echo "${TP_SCORE_DIR:-$root/ops/.out/score}/FINAL-CONFIRMED"; }

# 印が有効か：形が合い、置いた時刻が大会の始まりより後（12/13 までの予行で置いた印で、大会中の初期化を開けない）
contest_final_confirmed() {
  local f; f=$(contest_final_mark "$1")
  [ -f "$f" ] || return 1
  local w ts by at
  read -r w ts by at < "$f" || return 1
  [ "$w" = 確定 ] && [[ "$at" =~ ^[0-9]+$ ]] && [ "$at" -ge "$CONTEST_START_EPOCH" ]
}

# 大会の期間か（始まった後・採点が確定する前）。0＝期間中
contest_in_window() {
  local root=$1 now=${CONTEST_NOW:-$(date +%s)}
  [ "$now" -ge "$CONTEST_START_EPOCH" ] || return 1
  contest_final_confirmed "$root" && return 1
  return 0
}
