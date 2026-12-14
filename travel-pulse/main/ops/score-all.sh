#!/usr/bin/env bash
# まとめての採点（運営専用）。中身は ops/score/score-all.ts。手順は docs/scoring-runbook.md（小鷹さん向けの1枚）
#   ops/score-all.sh <team1〜6|all> [--resume <回>] [--only 項目,…] [--wait] [--start-now]
#   ops/score-all.sh <team1〜6> --resume <回> --force-redo 項目,… --reason <理由>   決まったますを人が名指しで流し直す
#   ops/score-all.sh all --rehearsal <schedule.json> [--wait]          正本の全組予行。ほかの予行は team6 のみ
#   ops/score-all.sh sales-report [--completed-day 1〜4] [--wait] [--rehearsal <schedule.json>]  全組予行は第1夜のみ
#   ops/score-all.sh freeze-sales-factor [--rehearsal <schedule.json>]   係数を標準出力へ
#   ops/score-all.sh verify-snapshots [--rehearsal <schedule.json>|--ranking-only]   固定台帳のローカル読み取り検証
#   ops/score-all.sh confirm <回> --by <名前> --approval <採点承認.json> [--accept-skip]
# 終了コード 5＝AWS を読めていない：ログイン切れ（aws sso login の後に --resume）か時間切れ（PC の負荷を下げるか score-all.json の timeouts を上げて --resume）
# 終了コード 2＝使い方・始める条件。画面の判定に要る playwright-core が無いときも始める前に止まる（npm install --prefix "$HOME/tp-judge" playwright-core と NODE_PATH。docs/scoring-runbook.md）
# 負荷配信を動かしている機械で、運営の SSO にログインしてから流す（証拠の読み取りに AWS を読む）
set -uo pipefail
export PYTHONUTF8=1   # Windows の aws が日本語を Shift-JIS で出すのを UTF-8 に（ops/lib/envmap.sh・12/13 朝）
ROOT=$(cd "$(dirname "$0")/.." && pwd)
exec node "$ROOT/ops/score/score-all.ts" "$@"
