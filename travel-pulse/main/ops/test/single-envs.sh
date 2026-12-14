# 検査の土台の対応表：本物の ops/envs.conf の形（説明の行・並び・リージョン）を保ったまま、
# 全部の環境を運営アカウント 481116707014・プロファイル「-」（単一アカウント案）にそろえて出す。
# 本物の表は、チームを別のアカウントに移すたびに変わる（12/6 team2）。検査が本物の表の中身に頼ると、
# 表を書き換えただけで道具の検査が落ちる。各検査はこの土台から、確かめたい行だけを書き換えて使う。
# 本物の表そのものが読めることは envs-conf-tf-test.sh の「今の表は通る」が確かめる。
# 使い方: . "$ROOT/ops/test/single-envs.sh"; single_envs "$ROOT/ops/envs.conf" > 出力
single_envs() {
  awk '/^[[:space:]]*(#|$)/ { print; next } { printf "%-6s 481116707014 %s -\n", $1, $3 }' "$1"
}

# 検査用の「確認済みのアカウントの一覧」（本物は ops/acct-confirmed.conf＝岩田さんの ID だけ）：検査で使う架空の ID と運営アカウントを、
# 全部の環境の名前と組にして出す。各検査は TP_ACCT_CONFIRMED でこれを指す（一覧との突き合わせそのものは acct-check-test.sh が確かめる。12/7）
test_confirmed() {
  local n a
  for n in ops master team1 team2 team3 team4 team5 team6; do
    for a in 481116707014 111111111111 222222222222 333333333333 444444444444 555555555555 666666666666 777777777777 888888888888 999999999999; do echo "$n $a"; done
  done
  # 本物の確認済みの一覧も足す（本物の ops/envs.conf を読む検査がある。partner-test.sh。12/7 敵対的レビュー）
  cat "$(dirname "${BASH_SOURCE[0]}")/../acct-confirmed.conf"
}
