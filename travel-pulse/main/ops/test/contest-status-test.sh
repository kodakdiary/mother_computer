#!/usr/bin/env bash
# ops/contest-status.sh の検査（AWS・Terraform は使わない。証拠の道具と teams.sh を偽物に差し替える）
#   bash ops/test/contest-status-test.sh
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
pass() { echo "OK  $1"; }
fail() { echo "NG  $1"; fails=$((fails + 1)); }

# 偽物の証拠：見張りの最新の記録（watch-snapshot）は team1 が新しい・team2 が古い・team3 が無い。
# 詳しい確かめ（running・watch-writes）は team1 が正常、team2 は版が混ざる、team3 は読めない
cat >"$T/ev.sh" <<'EOF'
echo "$*" >> "$(dirname "$0")/calls.log"
if [ "$1" = watch-snapshot ]; then
  [ -f "$(dirname "$0")/snap-fail" ] && { echo "operations: AWS にログインしていない" >&2; exit 1; }
  shift
  for e in "$@"; do
    case "$e" in
      team1) printf 'team1\tok\t3\t12/18 01:27\tなし\t届いた 5・待ち 0・期限切れ 0・付けられない 0\tまだ\t-\n' ;;
      team2) printf 'team2\tok\t40\t12/18 00:50\tslow\t届いた 3・待ち 1・期限切れ 1・付けられない 0\tまだ\t台本の届け物の期限切れ 1（S-07）\n' ;;
      *) printf '%s\tnone\t-\t-\t-\t記録なし\tまだ\t-\n' "$e" ;;
    esac
  done
  exit 0
fi
case "$1:$2" in
  running:team1) printf 'api arn1 r/travel-pulse/api:abc1234\nweb arn2 r/travel-pulse/web:abc1234\nworker arn3 r/travel-pulse/api:abc1234\n' ;;
  running:team2) printf 'api arn1 r/travel-pulse/api:abc1234\nweb arn2 r/travel-pulse/web:p-team2-1111111\nworker arn3 r/travel-pulse/api:abc1234\n' ;;
  watch-writes:team1) echo 0 ;;
  watch-writes:team2) echo 1 ;;
  *) echo "読めない" >&2; exit 1 ;;
esac
EOF
cat >"$T/teams.sh" <<'EOF'
[ "$1" = summary ] || exit 9
echo "summary $*" >> "$(dirname "$0")/calls.log"
# summ.txt があればその中身（障害の決めた値との突き合わせの試験）。無ければ既定
[ -f "$(dirname "$0")/summ.txt" ] && { cat "$(dirname "$0")/summ.txt"; exit 0; }
printf 'team1\tapi_cpu=80%%\ton\nteam2\t-\t-\nteam3\t?\t?\n'; exit 1
EOF
mkdir -p "$T/contest/ledger" "$T/contest/ctl" "$T/out/team1" "$T/out/team2/env.lock" "$T/score/20261218-0430"
echo '{"contest":"c","scoring":true,"ledgerDir":"ledger","controlDir":"ctl","maintenance":[{"from":"03:00","to":"00:00"}]}' >"$T/contest/contest.json"
printf '{"at":"2026-12-17T16:10:00Z"}\n{"at":"2026-12-17T16:20:00Z"}\n' >"$T/contest/ledger/c-team1.jsonl"
touch "$T/contest/ledger/c-team1.jsonl.lock"
echo '{"state":"run"}' >"$T/contest/ctl/team1.json"
echo OK >"$T/out/team1/reset.status"
echo INCOMPLETE >"$T/out/team2/reset.status"
echo "123 reset 2026-12-17T01:00:00Z tok" >"$T/out/team2/env.lock/owner"
echo '{"updatedAt":"2026-12-18T05:00:00Z","cells":[{"status":"SKIP"},{"status":"PASS","cleanup":["x"]}]}' >"$T/score/20261218-0430/table.json"
echo '{"window":{"from":"00:00","to":"03:00"},"nights":["2026-12-17","2026-12-18"],"scoreAt":"2026-12-18T04:00:00+09:00"}' >"$T/sched.json"
# 採点の設定：そろったもの（既定）と、要決定が残ったもの
W='"sales":1,"sale-verdict":1,"logs":-1,"pii":-1,"waste":-1,"alarms":1,"biz":1,"p2":1'
P3OK='"p3":{"pii":{"perLine":1,"brackets":null,"cap":10},"logs":{"budgetBytes":null,"baselineBytes":1000,"baselineMultiple":3,"deduct":5}}'
echo "{\"judges\":[\"biz-04\",\"p2-dup\"],\"scoring\":{\"salesColumns\":[\"salesOnTime\"],\"salesMode\":\"factor\",\"weights\":{$W},$P3OK}}" >"$T/score-ok.json"
echo '{"judges":["biz-04","p2-dup"],"scoring":{"salesColumns":null,"weights":{"sales":null,"sale-verdict":1,"logs":1,"pii":1,"waste":1,"alarms":1,"biz":1},"p3":{"pii":{"perLine":null,"brackets":null,"cap":null},"logs":{"budgetBytes":null,"baselineBytes":null,"baselineMultiple":null,"deduct":null}}}}' >"$T/score-null.json"
# GPT ⑭：ログの量を参考（点にしない＝"reference"）にすれば、ログの量の予算は要らない（null＝要決定とは別）
echo '{"judges":["biz-04","p2-dup"],"scoring":{"salesColumns":["salesOnTime"],"salesMode":"factor","weights":{"sales":1,"sale-verdict":1,"logs":"reference","pii":-1,"waste":-1,"alarms":1,"biz":1,"p2":1},"p3":{"pii":{"perLine":1,"brackets":null,"cap":10},"logs":{"budgetBytes":null,"baselineBytes":null,"baselineMultiple":null,"deduct":null}}}}' >"$T/score-ref.json"

run() {
  CONTEST_STATUS_EVIDENCE="$T/ev.sh" CONTEST_STATUS_TEAMS="$T/teams.sh" CONTEST_CONFIG="$T/contest/contest.json" TP_SCORE_DIR="$T/score" TP_OUT="$T/out" \
    SCORE_SCHEDULE="${SCHED:-$T/sched.json}" SCORE_CONFIG="${SCFG:-$T/score-ok.json}" CONTEST_STATUS_NOW="${NOW:-2026-12-18T01:30:00+09:00}" bash "$ROOT/ops/contest-status.sh" "$@" >"$T/o.txt" 2>&1
  echo $?
}
has() { grep -qF -- "$1" "$T/o.txt"; }
row() { grep -E "^\| (NG )?$1 \|" "$T/o.txt"; }

: >"$T/calls.log"
[ "$(run team1 team2 team3)" = 1 ] && pass "NG があれば終了コード 1" || { fail "終了コードが 1 でない"; cat "$T/o.txt"; }
row team1 | grep -qF '| team1 | 3分前（12/18 01:27） | なし | 届いた 5・待ち 0・期限切れ 0・付けられない 0 | まだ | 送信中（印 run・2行・最後 2026-12-17T16:20:00Z） | OK | - | （--detail） | （--detail） | （--detail） |' \
  && pass "既定は見張りの最新の記録だけ（記録の時刻・症状・届け物・凍結）と手元の負荷配信・初期化" || { fail "team1 の行が違う"; cat "$T/o.txt"; }
! grep -qE '^(running|watch-writes|watch-age) team1' "$T/calls.log" && ! grep -q 'summary.*team1' "$T/calls.log" \
  && pass "記録が新しい環境はチームのアカウントを読まない（速い）" || { fail "既定でチームの AWS を読んだ"; cat "$T/calls.log"; }
[ "$(grep -c '^watch-snapshot' "$T/calls.log")" = 1 ] && grep -q '^watch-snapshot team1 team2 team3$' "$T/calls.log" \
  && pass "見張りの記録は全部の環境を1回の呼び出しで読む" || { fail "見張りの記録の読み方が違う"; cat "$T/calls.log"; }
row team2 | grep -q '^| NG team2 | 40分前（12/18 00:50） | slow |' && row team2 | grep -qF 'abc1234,p-team2-1111111 | on | - |' && has '版がそろっていない' && has '見張りの記録が 40 分前' \
  && has '台本の届け物の期限切れ 1（S-07）' && has '夜の時間帯なのに負荷配信が動いていない' && has '初期化が途中で終わっている' && row team2 | grep -qF '使用中（reset 2026-12-17T01:00:00Z）' \
  && pass "記録が古い環境は自動で詳しく（版・書き込み・仕掛け）。期限切れの届け物・時間帯に配信なし・初期化の途中・ロックを出す" || { fail "team2 の NG が足りない"; cat "$T/o.txt"; }
row team3 | grep -q '^| NG team3 | なし |' && row team3 | grep -qF '| ? | ? | ? |' && has '版を読めない' && pass "記録が無い環境も詳しく。読めないものは ? で NG（読めないを正常と取り違えない）" || { fail "team3 を読めないのに NG にしない"; cat "$T/o.txt"; }
has '詳しい確かめ〔チームのアカウント〕をした環境: team2 team3' && pass "詳しく見た環境を出す" || { fail "詳しく見た環境が出ない"; cat "$T/o.txt"; }
has 'いま: 時間帯の中（12/18 00:00〜03:00）' && has '次: なし' && has '前: 12/17 00:00〜03:00' && pass "夜の時間帯（いま・前・次）を出す" || { fail "夜の時間帯が出ない"; cat "$T/o.txt"; }
has '最後の採点: 20261218-0430（最後に書いた 2026-12-18T05:00:00Z・ます 2・判定不能 1・後片付けの残り 1）' && has '確定の印: なし' && pass "最後の採点と確定の印を出す" || { fail "最後の採点が出ない"; cat "$T/o.txt"; }
: >"$T/calls.log"; run team1 --detail team1 >/dev/null
grep -q '^running team1' "$T/calls.log" && row team1 | grep -qF '| abc1234 | off | api_cpu=80% |' && pass "--detail <環境> でその環境だけ詳しく読む" || { fail "--detail が効かない"; cat "$T/o.txt" "$T/calls.log"; }
NOW=2026-12-17T12:00:00+09:00 run team1 >/dev/null; has 'いま: 時間帯の外' && has '次: 12/18 00:00〜03:00' && ! has '夜の時間帯なのに' && pass "時間帯の外は、配信が止まっていても NG にしない" || { fail "時間帯の外の扱いが違う"; cat "$T/o.txt"; }
[ "$(NOW=2026-12-17T12:00:00+09:00 run team1)" = 0 ] && has 'OK 採点の設定' && pass "すべて正常（採点の設定もそろっている）なら終了コード 0" || { fail "正常なのに 0 でない"; cat "$T/o.txt"; }
[ "$(SCFG=$T/score-null.json NOW=2026-12-17T12:00:00+09:00 run team1)" = 1 ] && has 'scoring.salesColumns）が null＝要決定' && has 'scoring.weights.sales が null＝要決定' && has 'scoring.weights.p2 の欄が無い' \
  && pass "採点の設定の要決定（null の配点・売上の列・欠けた配点）を1つずつ NG で出す" || { fail "採点の設定の要決定を見逃した"; cat "$T/o.txt"; }
has 'scoring.p3.pii（perLine か brackets、と cap）が null＝要決定' && has 'scoring.p3.logs（budgetBytes か baselineBytes×baselineMultiple、と deduct）が null＝要決定' \
  && pass "P3 の決まり（個人情報の減点・ログの量の予算）の null も要決定として出す（GPT ⑭）" || { fail "P3 の決まりの null を見逃した"; cat "$T/o.txt"; }
[ "$(SCFG=$T/score-ref.json NOW=2026-12-17T12:00:00+09:00 run team1)" = 0 ] && has 'OK 採点の設定' && ! has 'scoring.p3.logs' \
  && pass "ログの量を参考（reference）にすればその予算は要らない（null とは別）" || { fail "reference の扱いが違う"; cat "$T/o.txt"; }
# 12/11 決定の形（logs＝"reference"・pii＝brackets [{atLeast:1,deduct:1}]・cap 1・lowFlagRatio 0.1）は要決定の NG を誤って出さない。lowFlagRatio が範囲の外なら NG
echo '{"judges":["biz-04","p2-dup"],"scoring":{"salesColumns":["salesOnTime","salesHidden"],"salesMode":"factor","weights":{"sales":1,"sale-verdict":1,"logs":"reference","pii":1,"waste":-1,"alarms":1,"biz":1,"p2":1},"p3":{"pii":{"perLine":null,"brackets":[{"atLeast":1,"deduct":1}],"cap":1},"logs":{"lowFlagRatio":0.1,"budgetBytes":null,"baselineBytes":null,"baselineMultiple":null,"deduct":null}}}}' >"$T/score-1211.json"
[ "$(SCFG=$T/score-1211.json NOW=2026-12-17T12:00:00+09:00 run team1)" = 0 ] && has 'OK 採点の設定' && ! has 'p3.' && ! has 'weights.logs' \
  && pass "12/11 決定の形（logs は reference・pii は1行でも −1・印の割合）は要決定の NG を出さない" || { fail "12/11 決定の形で誤った NG"; cat "$T/o.txt"; }
sed 's/"lowFlagRatio":0.1/"lowFlagRatio":5/' "$T/score-1211.json" >"$T/score-1211-bad.json"
[ "$(SCFG=$T/score-1211-bad.json NOW=2026-12-17T12:00:00+09:00 run team1)" = 1 ] && has 'lowFlagRatio は 0 より大きく 1 以下の数（5）' \
  && pass "印の割合（lowFlagRatio）が範囲の外なら NG" || { fail "lowFlagRatio の誤りを見逃した"; cat "$T/o.txt"; }
# 本物の設定は正式6枠の fixed-slots を使う。旧方式の null 診断は専用の設定で確かめる。
SCORE_CONFIG="$ROOT/ops/score/score-all.json" node "$ROOT/ops/score/check-config.ts" >"$T/o.txt" 2>&1 \
  && has 'OK 採点の設定（ops/score/score-all.json）' && ! has '要決定' \
  && pass "本物の設定は正式6枠の配点で OK" || { fail "本物の採点設定が通らない"; cat "$T/o.txt"; }
sed 's/"salesMode":"factor","weights":{"sales":1,/"salesMode":null,"weights":{"sales":null,/' "$T/score-1211.json" >"$T/score-legacy-null.json"
[ "$(SCFG=$T/score-legacy-null.json NOW=2026-12-17T12:00:00+09:00 run team1)" = 1 ] \
  && has 'scoring.salesMode が null＝要決定' && has 'scoring.weights.sales が null＝要決定' \
  && pass "旧方式の売上の出し方と重みの null を要決定として出す" || { fail "旧方式の売上の null を見逃した"; cat "$T/o.txt"; }
sed 's/"salesMode":"factor","weights":{"sales":1,/"salesMode":"normalize","salesMax":40,"weights":{"sales":null,/' "$T/score-1211.json" >"$T/score-norm.json"
[ "$(SCFG=$T/score-norm.json NOW=2026-12-17T12:00:00+09:00 run team1)" = 0 ] && has 'OK 採点の設定' \
  && pass "normalize なら weights.sales が null でも NG にしない" || { fail "normalize の扱いが違う"; cat "$T/o.txt"; }
sed 's/"salesMode":"factor"/"salesMode":"cap"/' "$T/score-1211.json" >"$T/score-badmode.json"
[ "$(SCFG=$T/score-badmode.json NOW=2026-12-17T12:00:00+09:00 run team1)" = 1 ] && has 'scoring.salesMode は "normalize" か "factor"' \
  && pass "salesMode の知らない値は NG" || { fail "salesMode の誤りを見逃した"; cat "$T/o.txt"; }
echo '{"contest":"c","scoring":true,"ledgerDir":"ledger","controlDir":"ctl","maintenance":[{"from":"12:00","to":"15:00"}]}' >"$T/contest/contest.json"
[ "$(NOW=2026-12-17T12:00:00+09:00 run team1)" = 1 ] && has 'NG 負荷配信の設定の maintenance が夜の時間帯と合わない' && pass "負荷配信の設定が夜の時間帯と食い違えば NG" || { fail "設定の食い違いを見逃した"; cat "$T/o.txt"; }
[ "$(SCHED=$ROOT/ops/contest/schedule.json run team1)" = 0 ] && has '夜の時間帯（確定）' && has '配信経路: AWS中央' \
  && row team1 | grep -qF 'AWS中央（稼働・台帳は未照会）' && ! has 'maintenance' && ! has '送信中（印' \
  && pass "本番の中央配信を手元の設定や台帳の印で判断しない" || { fail "中央配信を手元の台帳と取り違えた"; cat "$T/o.txt"; }
echo '{"contest":"c","scoring":true,"ledgerDir":"ledger","controlDir":"ctl","maintenance":[{"from":"03:00","to":"00:00"}]}' >"$T/contest/contest.json"
: >"$T/calls.log"; run team2 --no-tf >/dev/null; has '（--no-tf）' && ! grep -q summary "$T/calls.log" && pass "--no-tf は仕掛けの設定を読まない" || fail "--no-tf が効かない"
touch "$T/snap-fail"; : >"$T/calls.log"
[ "$(NOW=2026-12-17T12:00:00+09:00 run team1 team2)" = 1 ] && has 'NG 見張りの記録を読めない（operations: AWS にログインしていない）' && ! grep -q '^running' "$T/calls.log" \
  && pass "見張りの記録を読めない（ログイン切れ）は NG。全部を詳しく読みには行かない" || { fail "見張りの記録を読めないのを見逃した"; cat "$T/o.txt"; }
rm -f "$T/snap-fail"
echo '{"updatedAt":"2026-12-18T05:00:00Z","cells":[],"interrupted":{"reason":"AWS のログインが切れた（team1: x）"}}' >"$T/score/20261218-0430/table.json"
[ "$(NOW=2026-12-17T12:00:00+09:00 run team1)" = 1 ] && has '中断（AWS のログインが切れた' && has 'NG 最後の採点がログイン切れで中断している' && pass "最後の採点がログイン切れで中断していれば NG" || { fail "中断した採点を見逃した"; cat "$T/o.txt"; }
echo "確定 20261218-0430 小鷹 1797310000" >"$T/score/FINAL-CONFIRMED"; run team1 >/dev/null; has '確定の印: 確定 20261218-0430 小鷹' && pass "確定の印を出す" || fail "確定の印が出ない"
[ "$(run teamX)" = 2 ] && pass "知らない環境は止める" || fail "知らない環境を受けた"
[ "$(run --detail)" = 2 ] && [ "$(run --detail teamX)" = 2 ] && pass "--detail の後の環境が無い・違うなら止める" || fail "--detail の誤りを受けた"
# 読むだけ：証拠の道具に書く系の呼び方をしない・手元のファイルを変えない
: >"$T/calls.log"; run all --detail all >/dev/null
! grep -vE '^(running|watch-writes) (team[1-6]|master)$|^watch-snapshot( team[1-6]| master)+$|^summary ' "$T/calls.log" | grep -q . && pass "証拠の道具は読むものだけ呼ぶ" || { fail "読む以外の呼び方がある"; cat "$T/calls.log"; }
[ "$(cat "$T/contest/ctl/team1.json")" = '{"state":"run"}' ] && [ -f "$T/contest/ledger/c-team1.jsonl.lock" ] && [ -d "$T/out/team2/env.lock" ] && pass "操作の印・台帳の印・ロックを変えない" || fail "手元のファイルを変えた"

# 障害の決めた値（ops/contest/faults-expected.conf。12/11 決定）との突き合わせ。試験では決めた値のファイルを差し替える
rm -f "$T/score/FINAL-CONFIRMED"
echo '{"updatedAt":"2026-12-18T05:00:00Z","cells":[]}' >"$T/score/20261218-0430/table.json"
WANT='api_cpu=30%,db=150ms,cache=10ms,no_watch,waste,helper=a9a4445'   # 12/11 決定＋12/12 朝 waste・no_watch
printf '# 試験\nteam1 %s\nteam2 %s\n' "$WANT" "$WANT" >"$T/fexp.conf"
fx() { FAULTS_EXPECTED_FILE="$T/fexp.conf" NOW=2026-12-17T12:00:00+09:00 run "$@"; }
printf 'team1\t%s\ton\n' "$WANT" >"$T/summ.txt"
[ "$(fx team1 --detail team1)" = 0 ] && row team1 | grep -q '^| team1 |' && row team1 | grep -qF "| $WANT |" && ! has '障害が' \
  && pass "障害が決めた値と同じなら NG にしない" || { fail "決めた値と同じなのに NG"; cat "$T/o.txt"; }
printf 'team1\tapi_cpu=80%%\ton\n' >"$T/summ.txt"
[ "$(fx team1 --detail team1)" = 1 ] && row team1 | grep -q '^| NG team1 |' && has "障害が決めた値と違う：今 api_cpu=80%・決めた値 $WANT（12/13 夜の手順で入れる）" \
  && pass "障害が決めた値と違えば NG（今の値と決めた値を出す）" || { fail "違う値を見逃した"; cat "$T/o.txt"; }
# 12/11 の3つだけ入って waste・no_watch（12/12 朝に足した2つ）を入れ忘れたのも NG
printf 'team1\tapi_cpu=30%%,db=150ms,cache=10ms,helper=a9a4445\ton\n' >"$T/summ.txt"
[ "$(fx team1 --detail team1)" = 1 ] && row team1 | grep -q '^| NG team1 |' && has "障害が決めた値と違う：今 api_cpu=30%,db=150ms,cache=10ms,helper=a9a4445・決めた値 $WANT" \
  && pass "waste・no_watch の両方を入れ忘れたら NG" || { fail "waste・no_watch の入れ忘れを見逃した"; cat "$T/o.txt"; }
printf 'team1\tapi_cpu=30%%,db=150ms,cache=10ms,no_watch,helper=a9a4445\ton\n' >"$T/summ.txt"
[ "$(fx team1 --detail team1)" = 1 ] && has "障害が決めた値と違う：今 api_cpu=30%,db=150ms,cache=10ms,no_watch,helper=a9a4445" \
  && pass "waste だけ入れ忘れても NG" || { fail "waste の入れ忘れを見逃した"; cat "$T/o.txt"; }
printf 'team1\tapi_cpu=30%%,db=150ms,cache=10ms,waste,helper=a9a4445\ton\n' >"$T/summ.txt"
[ "$(fx team1 --detail team1)" = 1 ] && has "障害が決めた値と違う：今 api_cpu=30%,db=150ms,cache=10ms,waste,helper=a9a4445" \
  && pass "no_watch だけ入れ忘れても NG" || { fail "no_watch の入れ忘れを見逃した"; cat "$T/o.txt"; }
printf 'team1\t-\t-\n' >"$T/summ.txt"
[ "$(fx team1 --detail team1)" = 1 ] && has "障害が決めた値と違う：今 -（未設定）・決めた値 $WANT" \
  && pass "障害が未設定（-）も NG（入れ忘れ）" || { fail "未設定を見逃した"; cat "$T/o.txt"; }
: >"$T/calls.log"
[ "$(fx team1 --detail team1 --no-tf)" = 0 ] && ! has '障害が' && ! grep -q summary "$T/calls.log" && row team1 | grep -qF '（--no-tf）' \
  && pass "--no-tf は障害を読まないので突き合わせない" || { fail "--no-tf で突き合わせた"; cat "$T/o.txt"; }
printf '# 試験\nteam2 %s\n' "$WANT" >"$T/fexp-other.conf"; printf 'team1\t-\t-\n' >"$T/summ.txt"
[ "$(FAULTS_EXPECTED_FILE="$T/fexp-other.conf" NOW=2026-12-17T12:00:00+09:00 run team1 --detail team1)" = 0 ] && ! has '障害が' \
  && pass "試験用の設定に無い環境は突き合わせない" || { fail "対象でない環境を NG にした"; cat "$T/o.txt"; }
[ "$(FAULTS_EXPECTED_FILE="$T/none.conf" NOW=2026-12-17T12:00:00+09:00 run team1 --detail team1)" = 1 ] && has 'NG 障害の決めた値のファイルを読めない' \
  && pass "決めた値のファイルを読めなければ NG（黙って飛ばさない）" || { fail "決めた値のファイルを読めないのを見逃した"; cat "$T/o.txt"; }
rm -f "$T/summ.txt"

# 12/13 夜の確かめ（ops/faults-check.sh）：既定は決めた値のファイルの全部の環境。終了コードで NG が分かる
fc() { FAULTS_CHECK_TEAMS="$T/teams.sh" FAULTS_EXPECTED_FILE="${FEXP:-$T/fexp.conf}" bash "$ROOT/ops/faults-check.sh" "$@" >"$T/o.txt" 2>&1; echo $?; }
printf 'team1\t%s\ton\nteam2\t%s\toff\n' "$WANT" "$WANT" >"$T/summ.txt"; : >"$T/calls.log"
[ "$(fc)" = 0 ] && has "OK team1 $WANT" && has "OK team2 $WANT" && has '障害: すべて決めた値' && grep -q '^summary summary team1 team2$' "$T/calls.log" \
  && pass "faults-check：全部決めた値なら OK・終了コード 0（既定は決めた値のファイルの環境）" || { fail "faults-check の OK が違う"; cat "$T/o.txt" "$T/calls.log"; }
printf 'team1\t%s\ton\nteam2\t-\t-\n' "$WANT" >"$T/summ.txt"
[ "$(fc)" = 1 ] && has "OK team1" && has "NG team2 障害が決めた値と違う：今 -（未設定）" && pass "faults-check：未設定の環境があれば NG・終了コード 1" || { fail "faults-check が未設定を見逃した"; cat "$T/o.txt"; }
printf 'team1\tapi_cpu=30%%,db=150ms,cache=10ms,helper=1423e66\ton\nteam2\t?\t?\n' >"$T/summ.txt"
[ "$(fc)" = 1 ] && has "NG team1 障害が決めた値と違う：今 api_cpu=30%,db=150ms,cache=10ms,helper=1423e66" && has 'NG team2 障害の設定を読めない' \
  && pass "faults-check：違う値（同居コンテナの版の違いも）・読めない（?）は NG" || { fail "faults-check が違う値・読めないを見逃した"; cat "$T/o.txt"; }
printf 'team1\t%s\ton\nteam2\tapi_cpu=30%%,db=150ms,cache=10ms,no_watch,helper=a9a4445\ton\n' "$WANT" >"$T/summ.txt"
[ "$(fc)" = 1 ] && has "OK team1" && has "NG team2 障害が決めた値と違う：今 api_cpu=30%,db=150ms,cache=10ms,no_watch,helper=a9a4445" \
  && pass "faults-check：waste の入れ忘れ（12/12 朝に足した仕掛け）は NG・終了コード 1" || { fail "faults-check が waste の入れ忘れを見逃した"; cat "$T/o.txt"; }
printf 'team1\t%s\ton\n' "$WANT" >"$T/summ.txt"
[ "$(fc)" = 1 ] && has 'NG team2 障害の設定を読めない' && pass "faults-check：summary に行が無い環境（ログイン切れ等）も NG" || { fail "faults-check が行の無い環境を見逃した"; cat "$T/o.txt"; }
[ "$(fc team1)" = 0 ] && has "OK team1" && ! has team2 && pass "faults-check：環境を名指しできる" || { fail "faults-check の名指しが効かない"; cat "$T/o.txt"; }
[ "$(fc team6)" = 2 ] && [ "$(fc teamX)" = 2 ] && pass "faults-check：決めた値の無い環境・知らない環境は止める" || fail "faults-check が対象外の環境を受けた"
printf 'team1 api_cpu=30%% db=150ms\n' >"$T/fexp-bad.conf"
[ "$(FEXP=$T/fexp-bad.conf fc)" = 2 ] && has 'NG 障害の決めた値の書き方が違う' && pass "faults-check：決めた値のファイルの書き方が違えば止める" || { fail "決めた値のファイルの誤りを受けた"; cat "$T/o.txt"; }
rm -f "$T/summ.txt"
# 本物の決めた値のファイル：参考組を含む全環境で同じ値、master は対象外
( . "$ROOT/ops/lib/faults-expected.sh"; faults_expected_load || exit 1
  for e in team1 team2 team3 team4 team5 team6; do [ "${FAULTS_EXPECTED[$e]:-}" = "$WANT" ] || exit 1; done
  [ -z "${FAULTS_EXPECTED[master]:-}" ] ) \
  && pass "本物の決めた値のファイル：全6組が $WANT（master は対象外）" || fail "本物の決めた値のファイルが 12/11・12/12 朝の決定と違う"

 : > "$T/calls.log"
run --no-tf >/dev/null
grep -q '^watch-snapshot team1 team2 team3 team4 team5 team6$' "$T/calls.log" && row team6 >/dev/null \
  && pass "既定の実行環境は参考組を含む" || fail "既定の一覧に参考組がない"
[ "$fails" = 0 ] && echo "contest-status: すべて合格" || { echo "contest-status: $fails 件 NG"; exit 1; }
