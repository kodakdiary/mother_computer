#!/usr/bin/env bash
# aws を呼ぶ運営の道具が、日本語を UTF-8 で受け取る設定（PYTHONUTF8=1）を通っているかの検査。
# Windows の aws は管・ファイルに出すと Shift-JIS で書き、JSON が壊れる（12/13 朝：ops/infra-timeline.sh が止まった）。
# ops/lib/envmap.sh を source するか、自分で export PYTHONUTF8=1 すること。終了コード 0＝合格
set -u
root=$(cd "$(dirname "$0")/../.." && pwd)
ng=0
grep -q '^export PYTHONUTF8=1' "$root/ops/lib/envmap.sh" || { echo "NG ops/lib/envmap.sh に export PYTHONUTF8=1 が無い"; ng=$((ng+1)); }
for f in "$root"/ops/*.sh "$root"/ops/score/*.sh; do
  [ -f "$f" ] || continue
  grep -qE '(^|[^A-Za-z_])(aws|"\$AWS"|\$AWS) ' "$f" || continue
  grep -q 'envmap.sh' "$f" && continue
  grep -q '^export PYTHONUTF8=1' "$f" && continue
  echo "NG ${f#$root/}: aws を呼ぶのに PYTHONUTF8=1 を通っていない（ops/lib/envmap.sh を source するか export する）"; ng=$((ng+1))
done
[ "$ng" -eq 0 ] && { echo "OK aws の出力の文字コードの検査に合格"; exit 0; }
echo "結果: NG $ng 件"; exit 1
