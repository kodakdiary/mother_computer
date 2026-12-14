#!/usr/bin/env bash
# 課題台帳（docs/contest-ledger.md）の検査。運営が「どこに何の障害があるか」を取りこぼさないための仕組み。
#  1. 一覧と把握表の ID が1対1でそろっている（片方だけに足した・消したを止める）
#  2. 列の数・空の欄・確かめ方（AWS／手元／読む）と確認（実測／コード／未確認）の書き方
#  3. 状態が「採用」の行は、把握表の確認が「実測」（推測のまま障害に使わない）
#  4. 早見表は実在する ID だけを指し、採用の行はすべて早見表に出てくる
#  5. 台帳に書いたファイルの場所（`app/…` 等）が実在する（コードを動かしたのに台帳が古い、を止める）
#  6. app・infra に障害の目印（台帳の ID・「台帳」）が無い
# 使い方: ops/test/ledger-check.sh [台帳のパス]   （既定は docs/contest-ledger.md。終了コード 0＝合格）
# Windows の Git Bash は fork が遅く失敗もするので、表の検査は awk 1回で行う
set -u

main() {
  local root; root=$(cd "$(dirname "$0")/../.." && pwd)
  local f=${1:-$root/docs/contest-ledger.md}
  [ -f "$f" ] || { echo "NG 台帳が無い: $f"; return 1; }
  local out ng=0
  out=$(awk '
    function trim(s) { gsub(/^[ \t]+|[ \t]+$/, "", s); return s }
    function bad(m) { print "NG " m; n++ }
    /^## / { sec = ""; if (index($0, "## 一覧") == 1) sec = "list"; else if (index($0, "## 運営の把握表") == 1) sec = "grasp"; else if (index($0, "## 症状から引く早見表") == 1) sec = "quick"; next }
    sec == "" || !/^\| / { next }
    {
      k = split($0, c, "|"); cols = k - 2; id = trim(c[2])
      if (sec == "quick") {
        if (id == "症状" || id ~ /^-+$/) next
        seenquick = 1; s = c[3]   # 「考えられる ID」の列だけを数える（見分け方の列に書いた ID は数えない）
        while (match(s, /L-[0-9]+/)) { q = substr(s, RSTART, RLENGTH); quick[q] = 1; s = substr(s, RSTART + RLENGTH) }
        next
      }
      if (id == "ID" || id ~ /^-+$/) next
      if (id !~ /^L-[0-9]+$/) { bad("ID の形が違う行（L-数字 で書く。全角・注記つきは黙って飛ばされる）: " id); next }
      if (sec == "list") {
        if (id in list) bad("一覧で ID が重複: " id)
        list[id] = 1; order[++nl] = id
        if (cols != 8) bad(id ": 一覧の列の数が " cols "（8のはず）")
        st[id] = trim(c[9]); gsub(/[`*]/, "", st[id])
        if (st[id] !~ /^(候補|採用|修正|不採用|残す)/) bad(id ": 状態は 候補・採用・修正・不採用・残す のどれかで始める（今: " st[id] "）")
      } else {
        if (id in grasp) bad("把握表で ID が重複: " id)
        grasp[id] = 1; ng2++
        if (cols != 6) { bad(id ": 把握表の列の数が " cols "（6のはず）"); next }
        for (i = 3; i <= 7; i++) if (trim(c[i]) == "") { bad(id ": 把握表に空の欄がある"); break }
        how = trim(c[3]); if (how != "AWS" && how != "手元" && how != "読む") bad(id ": 確かめ方は AWS・手元・読む のどれか（今: " how "）")
        chk[id] = trim(c[4]); if (chk[id] !~ /^(実測 [0-9]+[/][0-9]+|コード|未確認)/) bad(id ": 確認は「実測 月/日」・コード・未確認 のどれかで始める")
      }
    }
    END {
      if (nl == 0) bad("一覧の表が見つからない")
      if (ng2 == 0) bad("運営の把握表が見つからない")
      if (!seenquick) bad("早見表が見つからない")
      for (i = 1; i <= nl; i++) { id = order[i]
        if (!(id in grasp)) bad("一覧にあって把握表に無い: " id)
        if (st[id] ~ /^採用/) {
          if (chk[id] !~ /^実測 [0-9]+[/][0-9]+/) bad(id ": 採用なのに把握表の確認が実測でない（推測のまま障害に使わない）")
          if (!(id in quick)) bad(id ": 採用なのに早見表に無い（大会中に症状から引けない）")
        }
      }
      for (id in grasp) if (!(id in list)) bad("把握表にあって一覧に無い: " id)
      for (q in quick) if (!(q in list)) bad("早見表が無い ID を指している: " q)
      if (n == 0) print "TABLES_OK " nl " " ng2
    }' "$f") || { echo "NG 表の検査（awk）が失敗した"; return 1; }
  ng=$(grep -c '^NG' <<<"$out")
  grep '^NG' <<<"$out"

  # 台帳に書いたファイルの場所が実在するか（`a/b.ext` の形。拡張子のある名前だけ）
  local p paths
  paths=$(grep -oE '`[A-Za-z0-9_./-]+/[A-Za-z0-9_.-]+\.(ts|tsx|js|cjs|tf|sh|md|json|yml|yaml|sql|css)`' "$f" | tr -d '`' | sort -u)
  for p in $paths; do
    [ -e "$root/$p" ] || { echo "NG 台帳に書いた場所が無い: $p"; ng=$((ng+1)); }
  done

  # ファイル名だけの書き方（`ecs.tf` 等）は、その名前のファイルがリポジトリのどこかにあるか（git の一覧で1回だけ調べる）
  local names files n
  names=$(grep -oE '`[A-Za-z0-9_.-]+\.(ts|tsx|js|cjs|tf|sh|md|json|yml|yaml|sql|css)`' "$f" | tr -d '`' | sort -u)
  files=$(git -C "$root" ls-files | sed 's#.*/##' | sort -u)
  for n in $names; do
    grep -qxF "$n" <<<"$files" || { echo "NG 台帳に書いたファイル名がリポジトリに無い: $n"; ng=$((ng+1)); }
  done

  # 障害の目印をコードに書かない（参加者がコードを読むと答えが漏れる）。app・infra に台帳の ID・「台帳」が無いこと
  # （ops・docs は運営専用なので見ない。git に入れる前のファイルも見る）
  local marks mrc
  marks=$(git -C "$root" grep --untracked -nE '台帳|(^|[^A-Za-z0-9])L-[0-9]{2}([^0-9]|$)' -- app infra 2>&1); mrc=$?
  if [ "$mrc" -gt 1 ]; then
    echo "NG 目印の検査（git grep）が失敗した: $marks"; ng=$((ng+1))
  elif [ -n "$marks" ]; then
    echo "NG コードに障害の目印がある（台帳の ID・「台帳」を app・infra に書かない）:"; sed 's/^/     /' <<<"$marks"
    ng=$((ng+1))
  fi

  # 演習の参加者向けの資料（docs/exercises/*/participant.md）に、運営向けの答え・台帳の ID が混ざっていないか（資料は読者で分ける）
  local pf hit
  for pf in "$root"/docs/exercises/*/participant.md; do
    [ -f "$pf" ] || continue
    local grc
    hit=$(grep -nE '台帳|(^|[^A-Za-z0-9])L-[0-9]{2}([^0-9]|$)|想定回答|合格条件|運営専用|answer\.md' "$pf"); grc=$?
    # grep の誤り（rc 2）を「混ざっていない」と取り違えない（12/4：式の誤りで黙って合格していた）
    if [ "$grc" -gt 1 ]; then echo "NG 参加者向けの資料の検査（grep）が失敗した（$pf）"; ng=$((ng+1)); fi
    [ -z "$hit" ] || { echo "NG 参加者向けの資料に運営向けの内容が混ざっている（$pf）:"; sed 's/^/     /' <<<"$hit"; ng=$((ng+1)); }
    # 書いて出す答え（回答・確かめ方）は集めず採点もしない（12/10 方針。docs/contest-overview.md）。問題文で求めない
    hit=$(grep -nE '回答を書|確かめたかを書|対応してほしいこと' "$pf"); grc=$?
    if [ "$grc" -gt 1 ]; then echo "NG 参加者向けの資料の検査（grep）が失敗した（$pf）"; ng=$((ng+1)); fi
    [ -z "$hit" ] || { echo "NG 参加者向けの資料が、集めない答え（回答・確かめ方を書く）を求めている（$pf）:"; sed 's/^/     /' <<<"$hit"; ng=$((ng+1)); }
  done

  if [ "$ng" -eq 0 ]; then
    set -- $(grep '^TABLES_OK' <<<"$out")
    echo "OK 台帳の検査に合格（一覧 $2 行・把握表 $3 行・場所 $(wc -w <<<"$paths") 個）"
    return 0
  fi
  echo "結果: NG $ng 件"
  return 1
}
main "$@"; exit $?
