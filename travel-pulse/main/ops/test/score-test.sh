#!/usr/bin/env bash
# ops/score.sh の検査：偽物の AWS と負荷試験の代わりで、「始める条件」と二重採点の防止を確かめる。本物の AWS には触らない
set -u
main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/../.." && pwd)
  T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
  . "$ROOT/ops/test/single-envs.sh"; test_confirmed > "$T/confirmed.conf"; export TP_ACCT_CONFIRMED="$T/confirmed.conf"   # 確認済みの一覧（検査用。12/7）
  mkdir -p "$T/repo/ops/lib"; cp "$ROOT/ops/score.sh" "$T/repo/ops/score.sh"
  cp "$ROOT/ops/lib/envmap.sh" "$T/repo/ops/lib/"; cp "$ROOT/ops/lib/envlock.sh" "$T/repo/ops/lib/" 2>/dev/null; (. "$ROOT/ops/test/single-envs.sh"; single_envs "$ROOT/ops/envs.conf" > "$T/repo/ops/envs.conf")   # 環境とアカウントの対応表（P1）
  local OUT=$T/repo/ops/.out/team1; mkdir -p "$OUT"
  # 偽物の aws。sts は本物の Windows の aws と同じく行末に \r を付けて運営アカウントを返す。呼ばれたことを calls に残す
  printf '#!/usr/bin/env bash\necho "[${AWS_PROFILE:--}] $*" >> %s/calls\ncase "$*" in *get-caller-identity*) if [ -f %s/acct-${AWS_PROFILE:-x} ]; then cat %s/acct-$AWS_PROFILE; else printf "481116707014\\r\\n"; fi ;; *get-account-information*) echo "mc-techcon-2026-${AWS_PROFILE#tp-}" ;; *describe-services*) echo td/tp-team1-api:9 ;; *describe-task-definition*) cat %s/img ;; esac\n' "$T" "$T" "$T" "$T" > "$T/aws"; chmod +x "$T/aws"
  printf '#!/usr/bin/env bash\necho "== $1: browse"; echo "結果: 合格"; echo "== $1: rush"; echo "│ 0 │ '"'"'POST reservations (rush)'"'"' │ 200 │ 80 │ 1500 │ 2000 │"; echo "結果: 合格"; echo "== $1: check"; echo "結果: 合格"; if grep -q " score.sh team1 " %s/repo/ops/.out/team1/env.lock/owner 2>/dev/null; then touch %s/held; fi; [ -f %s/runner-fail ] && exit 1; exit 0\n' "$T" "$T" "$T" > "$T/runner"; chmod +x "$T/runner"
  echo "123.dkr/travel-pulse/api:a182317" > "$T/img"
  run() { AWS_CLI="$T/aws" SCORE_RUNNER="$T/runner" bash "$T/repo/ops/score.sh" "$@" > "$T/out" 2>&1; echo $?; }
  local ok=0 ng=0
  check() { if eval "$2"; then echo "OK  $1"; ok=$((ok+1)); else echo "NG  $1"; sed 's/^/      /' "$T/out" | tail -5; ng=$((ng+1)); fi; }
  # 初期化の記録は「状態 環境 版 実行ID 時刻 アカウントID リージョン」
  fresh() { rm -rf "$OUT/env.lock"; rm -f "$OUT"/* "$T/calls"; echo "OK team1 a182317 20261204160000-123 2026-12-04T07:00:00Z 481116707014 ap-northeast-1" > "$OUT/reset.status"; rm -f "$T/runner-fail"; (. "$ROOT/ops/test/single-envs.sh"; single_envs "$ROOT/ops/envs.conf" > "$T/repo/ops/envs.conf"); }

  rm -f "$OUT"/*; rc=$(run team1)
  check "初期化の記録が無ければ止まる" '[ "$rc" = 2 ] && grep -q "記録が無い" "$T/out"'
  fresh; echo "INCOMPLETE team1 a182317 20261204160000-123 x" > "$OUT/reset.status"; rc=$(run team1)
  check "INCOMPLETE なら止まる" '[ "$rc" = 2 ] && grep -q "合格していない" "$T/out"'
  fresh; echo "OK" > "$OUT/reset.status"; rc=$(run team1)
  check "古い形の記録（環境・版・実行 ID なし）なら止まる" '[ "$rc" = 2 ]'
  fresh; echo "OK team2 a182317 20261204160000-123 x 481116707014 ap-northeast-1" > "$OUT/reset.status"; rc=$(run team1)
  check "記録の環境が違えば止まる" '[ "$rc" = 2 ] && grep -q "環境が違う" "$T/out"'
  fresh; echo "123.dkr/travel-pulse/api:7d9ea3c" > "$T/img"; rc=$(run team1); echo "123.dkr/travel-pulse/api:a182317" > "$T/img"
  check "初期化の後に版が変わっていれば止まる" '[ "$rc" = 2 ] && grep -q "版が変わっている" "$T/out"'
  fresh; rc=$(run team1)
  check "条件がそろえば流れ、要約が書かれ、記録が USED になる" '[ "$rc" = 0 ] && grep -q "\"allPassed\": true" "$OUT/score-20261204160000-123.json" && grep -q "\"p50ms\": 1500" "$OUT/score-20261204160000-123.json" && [ "$(cut -d" " -f1 "$OUT/reset.status")" = USED ]'
  rc=$(run team1)
  check "同じ初期化の結果では二度採点できない" '[ "$rc" = 2 ]'
  echo "OK team1 a182317 20261204160000-123 x 481116707014 ap-northeast-1" > "$OUT/reset.status"; rc=$(run team1)
  check "記録を OK に書き戻しても、使った実行 ID なら止まる" '[ "$rc" = 2 ] && grep -q "もう採点に使った" "$T/out"'
  # 環境とアカウントの対応表（docs/plan-accounts.md P1）
  fresh; echo "OK team1 a182317 20261204160000-123 2026-12-04T07:00:00Z" > "$OUT/reset.status"; rc=$(run team1)
  check "アカウント・リージョンの無い古い形の記録でも、今の単一アカウントなら初期化し直さずに採点できる" '[ "$rc" = 0 ] && grep -q "古い形の初期化の記録" "$T/out" && [ "$(cut -d" " -f1,6,7 "$OUT/reset.status")" = "USED 481116707014 ap-northeast-1" ]'
  fresh; sed -i "s/^team1 .*/team1 222222222222 ap-northeast-1 tp-team1/" "$T/repo/ops/envs.conf"; echo "OK team1 a182317 20261204160000-123 2026-12-04T07:00:00Z" > "$OUT/reset.status"; rc=$(run team1)
  check "古い形の記録は、環境を別アカウントに移した後では使えない" '[ "$rc" = 2 ] && grep -q "対応表の team1" "$T/out" && [ ! -f "$OUT/scored.ids" ]'
  fresh; echo "OK team1 a182317 20261204160000-123 2026-12-04T07:00:00Z 481116707014" > "$OUT/reset.status"; rc=$(run team1)
  check "アカウントだけでリージョンが欠けた記録は止まる" '[ "$rc" = 2 ] && grep -q "欠けている" "$T/out"'
  fresh; echo "OK team1 a182317 20261204160000-123 2026-12-04T07:00:00Z 222222222222 ap-northeast-1" > "$OUT/reset.status"; rc=$(run team1)
  check "記録のアカウントが対応表と違えば止まる（別のアカウントで初期化した記録で採点しない）" '[ "$rc" = 2 ] && grep -q "対応表の team1" "$T/out" && [ ! -f "$OUT/scored.ids" ]'
  fresh; sed -i "s/^team1 .*/team1 222222222222 ap-northeast-1 tp-team1/" "$T/repo/ops/envs.conf"; echo "OK team1 a182317 20261204160000-123 2026-12-04T07:00:00Z 222222222222 ap-northeast-1" > "$OUT/reset.status"; rc=$(run team1)
  check "今いるアカウントが対応表と違えば、版を読む前に止まる" '[ "$rc" = 2 ] && grep -q "アカウントが違う" "$T/out" && ! grep -q describe-services "$T/calls" && [ ! -f "$OUT/scored.ids" ]'
  fresh; rm -f "$T"/acct-*; sed -i "s/^team1 .*/team1 222222222222 ap-northeast-1 tp-team1/" "$T/repo/ops/envs.conf"; echo 222222222222 > "$T/acct-tp-team1"
  echo "OK team1 a182317 20261204160000-124 2026-12-04T07:00:00Z 222222222222 ap-northeast-1" > "$OUT/reset.status"; rc=$(run team1); rm -f "$T"/acct-*
  check "正しいアカウントなら、版を読むのも環境のプロファイルで（確かめる経路と同じアカウント）" '[ "$rc" = 0 ] && grep -q "^\[tp-team1\] ecs describe-services" "$T/calls" && ! grep -v "^\[tp-team1\]" "$T/calls" | grep -q .'
  # 12/9 GPT の再レビュー⑪：OK を読んだ直後にほかの処理（partner-check・reset）が割り込めないよう、ロックを取ってから記録を読み、終わるまで持つ
  fresh; rm -f "$T/held"; rc=$(run team1)
  check "負荷試験の間は環境のロック（env.lock・持ち主 score.sh）を持ち、終われば外す" '[ "$rc" = 0 ] && [ -f "$T/held" ] && [ ! -e "$OUT/env.lock" ]'
  fresh; mkdir -p "$OUT/env.lock"; echo "4242 partner-check.mjs team1 2026-12-09T05:00:00Z tok" > "$OUT/env.lock/owner"; rc=$(run team1)
  check "ほかの処理がロックを持っていれば、記録を読む前に止まる（OK のまま・使った印を付けない・ロックは消さない）" '[ "$rc" = 2 ] && grep -q "ほかの処理が使っている" "$T/out" && [ "$(cut -d" " -f1 "$OUT/reset.status")" = OK ] && [ ! -f "$OUT/scored.ids" ] && [ -f "$OUT/env.lock/owner" ]'
  rm -rf "$OUT/env.lock"
  fresh; touch "$T/runner-fail"; rc=$(run team1)
  check "負荷試験が途中で失敗したら 1・使った印は残る（同じ結果で採点し直させない）" '[ "$rc" = 1 ] && grep -qx 20261204160000-123 "$OUT/scored.ids"'
  echo "結果: OK $ok / NG $ng"
  [ "$ng" = 0 ]
}
main "$@"; exit $?
