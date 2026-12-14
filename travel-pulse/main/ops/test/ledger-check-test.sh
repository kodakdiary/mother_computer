#!/usr/bin/env bash
# ledger-check.sh の検査：本物の台帳は合格し、壊した写しは「その壊し方の理由で」不合格になることを確かめる
set -u
main() {
  local root; root=$(cd "$(dirname "$0")/../.." && pwd)
  local chk="$root/ops/test/ledger-check.sh" src="$root/docs/contest-ledger.md"
  tmp=$(mktemp -d)   # trap（EXIT）から見えるよう local にしない
  marker="$root/app/__ledger_marker_test.ts"
  trap 'rm -rf "$tmp" "$marker"' EXIT
  local ok=0 ng=0
  if bash "$chk" "$src" >"$tmp/out" 2>&1; then echo "OK  本物の台帳は合格"; ok=$((ok+1)); else echo "NG  本物の台帳が不合格"; sed 's/^/      /' "$tmp/out"; ng=$((ng+1)); fi
  mut() { # mut <説明> <出るはずの文言> <sed の式>
    sed -E "$3" "$src" >"$tmp/m.md"
    if cmp -s "$src" "$tmp/m.md"; then echo "NG  $1（壊せていない＝式が当たっていない）"; ng=$((ng+1)); return; fi
    if bash "$chk" "$tmp/m.md" >"$tmp/out" 2>&1; then
      echo "NG  $1（合格してしまった）"; ng=$((ng+1))
    elif grep -qF -- "$2" "$tmp/out"; then
      echo "OK  $1"; ok=$((ok+1))
    else
      echo "NG  $1（止まったが理由が違う。期待: $2）"; sed 's/^/      /' "$tmp/out"; ng=$((ng+1))
    fi
  }
  # 把握表の行は「| L-xx | AWS/手元/読む |」、一覧の行は「| L-xx | 日付 |」で見分けて壊す
  mut "把握表から L-37 を消すと止まる"       "一覧にあって把握表に無い: L-37"            '/^\| L-37 \| AWS \|/d'
  mut "一覧から L-05 を消すと止まる"         "把握表にあって一覧に無い: L-05"            '/^\| L-05 \| 11\/27/d'
  mut "採用の行の確認を推測にすると止まる"   "L-38: 採用なのに把握表の確認が実測でない" 's/^(\| L-38 \| AWS \| )実測/\1コード/'
  mut "早見表から採用の L-37 を消すと止まる" "L-37: 採用なのに早見表に無い"             '/^\| (500|エラーと出た)/s/L-37/Lxx/g'
  mut "早見表が無い ID を指すと止まる"       "早見表が無い ID を指している: L-998"        's/^(\| 0円の日・0円のセールがある \| )L-05/\1L-998/'
  mut "把握表の欄を空にすると止まる"         "L-06: 把握表に空の欄がある"                's/^(\| L-06 \| 手元 \| )[^|]+/\1 /'
  mut "確かめ方の書き間違いで止まる"         "L-06: 確かめ方は"                          's/^\| L-06 \| 手元 \|/| L-06 | てもと |/'
  mut "確認の書き方の違反で止まる"           "L-09: 確認は"                              's/^(\| L-09 \| 読む \| )コード/\1たぶん/'
  mut "列が1つ多いと止まる"                  "L-06: 把握表の列の数が 7"                  's/^(\| L-06 \| 手元 \|)/\1 余計 |/'
  mut "一覧の ID の重複で止まる"             "一覧で ID が重複: L-06"                    's/^\| L-07 \| 11\/27 \|/| L-06 | 11\/27 |/'
  mut "無いファイルの場所を書くと止まる"     "台帳に書いた場所が無い: app/api/src/nodb.ts" 's#`app/api/src/db.ts`#`app/api/src/nodb.ts`#'
  mut "無いファイル名を書くと止まる"         "リポジトリに無い: netwerk.tf"              's#`network.tf`#`netwerk.tf`#'
  # 12/3 の敵対的レビューで見つかったすり抜け
  mut "早見表の「考えられる ID」列から L-37 を消すと止まる（見分け方の列は数えない）" "L-37: 採用なのに早見表に無い" '/^\| 500 が出る/s/L-12・L-37・/L-12・/'
  mut "状態をバッククォートで囲んでも採用として検査する" "L-38: 採用なのに把握表の確認が実測でない" 's/^(\| L-38 \| AWS \| )実測/\1コード/; /^\| L-38 \| 12\/2 \|/s/\| 採用 \|$/| `採用` |/'
  mut "決まりに無い状態の言葉で止まる"       "L-37: 状態は"                              '/^\| L-37 \| 12\/2 \|/s/\| 採用 \|$/| 障害として残す |/'
  mut "採用の確認を「実測予定」にすると止まる" "確認は「実測 月/日」"                     's/^(\| L-38 \| AWS \| )実測 12\/2/\1実測予定（順5）/'
  mut "全角の ID の行は黙って飛ばさない"     "ID の形が違う行"                           's/^\| L-06 \| 手元 \|/| Ｌ-06 | 手元 |/'
  # コードの中の目印（台帳の ID）は止まる（git に入れる前のファイルでも）
  printf '// 台帳 L-37 の場所\n' >"$marker"
  if bash "$chk" "$src" >"$tmp/out" 2>&1; then echo "NG  コードに目印を書いても合格してしまった"; ng=$((ng+1))
  elif grep -qF "コードに障害の目印がある" "$tmp/out"; then echo "OK  コードに目印を書くと止まる"; ok=$((ok+1))
  else echo "NG  コードの目印で止まったが理由が違う"; sed 's/^/      /' "$tmp/out"; ng=$((ng+1)); fi
  rm -f "$marker"
  echo "結果: OK $ok / NG $ng"
  [ "$ng" -eq 0 ]
}
main "$@"; exit $?
