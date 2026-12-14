#!/usr/bin/env bash
# 手元の通し試験（本物のアプリ API・Docker）。12/9 の負荷配信・累積採点のデモにも使う
# 前提：人の了承を取って Docker を起動し、別名のプロジェクトで立てて初期データを入れておく（手元の開発用 DB と混ぜない）
#   cd app && docker compose -p tp-e2e up -d --build && docker exec tp-e2e-api-1 node src/seed.ts
# 終わったら：cd app && docker compose -p tp-e2e down -v（そのプロジェクトのボリュームだけ消える）
# 別名のプロジェクトで流すときは E2E_PROJECT=名前（既定 tp-e2e）。タイムセールの道だけ流すときは E2E_PART=sale
# 1) 営業1回目→停止→再開→営業2回目（途中で DB を止めて結果不明）→照合×2→もう一度流す→累積集計→DB と突き合わせ
# 2) 届かない送信（web を止める）→照合で「今できた」→照合の取り消し（速さの上限）→DB と突き合わせ（確認用 K の需要）
# 3) タイムセールの需要（12/10）：時刻を今に上書きして流す→途中で DB を止めて結果不明→照合→もう一度流す→売れた数・台帳・DB を突き合わせ
# 台帳・需要は ops/.out/e2e に置く（git に入らない）
set -euo pipefail
C="$(cd "$(dirname "$0")" && pwd)"; OUT="$C/../.out/e2e"; mkdir -p "$OUT"; cd "$OUT"
B=http://127.0.0.1:8080; RC=0; PJ=${E2E_PROJECT:-tp-e2e}; PART=${E2E_PART:-all}
# 手元の開発用（travel-pulse）に流さない：tp-e2e の web・api・DB が動いていなければ止める（8080 は tp-e2e の web が持つ）
for c in $PJ-web-1 $PJ-api-1 $PJ-postgres-1; do
  [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ] || { echo "✗ $c が動いていない（cd app && docker compose -p $PJ up -d --build）"; exit 2; }
done
rm -rf ledger ctl demands.jsonl *.log
cat > cfg.json <<'J'
{ "contest": "e2e-1206", "scoring": true, "ratePerSec": 6, "maxInFlight": 50, "timeoutSec": 10, "cancelPerMin": 18,
  "maintenance": [], "ledgerDir": "ledger", "controlDir": "ctl" }
J
sed 's/"timeoutSec": 10/"timeoutSec": 1/' cfg.json > cfg-fast.json
psql() { local v; v=$(docker exec -i $PJ-postgres-1 psql -U travelpulse -d travelpulse -tAc "$1") || { echo "✗ DB を読めない" >&2; kill $$; }; echo "$v"; }
db() {
  echo "  DB 売上(確定の請求額)=$(psql "SELECT COALESCE(SUM(total_amount),0) FROM reservations WHERE email LIKE 'd%@demand.example.com' AND status='confirmed'")" \
       "予約行=$(psql "SELECT COUNT(*) FROM reservations WHERE email LIKE 'd%@demand.example.com'")" \
       "決済(請求-返金)=$(psql "SELECT COALESCE(SUM(CASE WHEN p.kind='charge' THEN p.amount ELSE -p.amount END),0) FROM payments p JOIN reservations r ON r.id=p.reservation_id WHERE r.email LIKE 'd%@demand.example.com'")" \
       "在庫のずれ=$(psql "SELECT COUNT(*) FROM inventory i WHERE i.booked <> (SELECT COUNT(*) FROM reservations r WHERE r.room_type_id=i.room_type_id AND r.status<>'cancelled' AND r.check_in<=i.stay_date AND i.stay_date<r.check_out)")"
}
T() { node "$C/contest.ts" "$@"; }
# 途中の失敗を合格にしない（12/6 GPT の指摘：最後の金額だけ合えば、途中の回が落ちても合格し得た）。判定は1つずつ RC に入れる
judge() { if eval "$2"; then echo "OK  $1"; else echo "NG  $1"; RC=1; fi; }
sentOf() { sed -n 's/.*この回に送った需要 \([0-9]*\) 件.*/\1/p' "$1" | tail -1; }
# 停止の判定（12/7 GPT の再レビュー：猶予つきで予約だけ数えるのでは、取り込みと完了待ちを分けられない）。
# 配信は止める印を読んだ瞬間にログへ「停止の印を読んだ：…（次は ID から）」を書く（行の頭の時刻＝読んだ時刻）。それを基準に台帳のこの回の行を見る：
#   lateMs  印を書いた時刻（印のファイルの更新時刻）から読んだ時刻まで → 0 以上 1 秒（読む間隔 0.5 秒＋余裕）以内（負＝印より前に読んだ＝記録の取り違え）
#   books   読んだ後に予約を送った行（予約の sent 行は取り込んだ瞬間に書かれる）→ 0（猶予なし）
#   later   「次の需要」以降の需要の行（取り込んでいない需要に触った）→ 0
#   cancels 読んだ後の取り消しの行（取り込み済みの需要の完了待ち。相手の予約の返事を待ってから書かれる）→ 件数を出すだけ
#   sent    この回の予約の sent 行（busy・飛ばしを含まない＝本当に API に送った）
stopCheck() { node -e '
const [f,dem,run,log,ctl]=process.argv.slice(1); const fs=require("fs");
const m=fs.readFileSync(log,"utf8").split("\n").map(l=>l.match(/^(\S+) .*停止の印を読んだ：.*次は (\S+) から/)).filter(Boolean).pop();
if(!m){console.log(JSON.stringify({error:"no-stop-line"}));process.exit(0)}
const seen=Date.parse(m[1]); const ids=fs.readFileSync(dem,"utf8").trim().split("\n").map(l=>JSON.parse(l).id); const nextIdx=m[2]==="終わり"?ids.length:ids.indexOf(m[2]);
if(nextIdx<0){console.log(JSON.stringify({error:"unknown-next"}));process.exit(0)}
const es=fs.readFileSync(f,"utf8").trim().split("\n").map(JSON.parse).filter(e=>e.runId===run); const after=e=>Date.parse(e.at)>seen;
console.log(JSON.stringify({lateMs:seen-Date.parse(ctl),books:es.filter(e=>e.kind==="book"&&e.outcome==="sent"&&after(e)).length,later:es.filter(e=>ids.indexOf(e.demandId)>=nextIdx).length,cancels:es.filter(e=>e.kind==="cancel"&&after(e)).length,sent:es.filter(e=>e.kind==="book"&&e.outcome==="sent").length}));
' ledger/e2e-1206-local.jsonl demands.jsonl "$@"; }
jq1() { node -e 'const o=JSON.parse(process.argv[1]); console.log(o[process.argv[2]] ?? "")' "$1" "$2"; }
# 営業回を裏で流して、STOP 秒後に止める。終了コード・終わり方・送った件数・停止の後に送っていないことを判定する
bgrun() { # 名前 設定 秒 [docker の割り込み]
  local name=$1 cfg=$2 secs=$3 hook=${4:-} P rc=0 ts
  T ctl --config cfg.json --team local --state run
  T run --config "$cfg" --team local --base $B --demands demands.jsonl --run-id "$name" > "$name.log" 2>&1 & P=$!
  if [ -n "$hook" ]; then eval "$hook"; else sleep "$secs"; fi
  # 止めた時刻は印のファイルの更新時刻（コマンドの前後で時計を読むと、Windows の node の起動の約1秒がずれになる。12/6 実測と敵対的レビュー）
  T ctl --config cfg.json --team local --state stop; ts=$(node -e 'console.log(new Date(require("fs").statSync(process.argv[1]).mtimeMs).toISOString())' ctl/local.json)
  wait "$P" || rc=$?
  tail -1 "$name.log"
  judge "$name: 終了コード 0（$rc）で、止める印で止まった" '[ "$rc" = 0 ] && grep -q "終わり：stopped" "$name.log"'
  local j; j=$(stopCheck "$name" "$name.log" "$ts"); echo "  停止の判定: $j"
  judge "$name: この回が API に予約を送った（台帳の予約の送り $(jq1 "$j" sent) 件。busy・飛ばしは含まない）" '[ "$(jq1 "$j" sent)" -gt 0 ]'
  judge "$name: 止める印を読む間隔の内に読んだ（印を書いてから $(jq1 "$j" lateMs) ms）" '[ -z "$(jq1 "$j" error)" ] && [ "$(jq1 "$j" lateMs)" -ge 0 ] && [ "$(jq1 "$j" lateMs)" -le 1000 ]'
  judge "$name: 読んだ後に新しく需要を取り込んでいない（予約の送り $(jq1 "$j" books) 件・次の需要以降の行 $(jq1 "$j" later) 件。完了待ちの取り消し $(jq1 "$j" cancels) 件は可）" '[ -z "$(jq1 "$j" error)" ] && [ "$(jq1 "$j" books)" = 0 ] && [ "$(jq1 "$j" later)" = 0 ]'
}

if [ "$PART" = all ]; then
T gen --base $B --seed 1214 --count 300 --stay-from 2027-01-10 --stay-to 2027-03-22 --contest-end 2026-12-17 --cancel-rate 0.12 --out demands.jsonl
echo "== 開始前"; db
echo "== 営業1回目（day1）→ 15秒で stop"
bgrun day1 cfg.json 15; db
echo "== 再開（day1 の続き）→ 10秒で stop"
bgrun day1b cfg.json 10; db
echo "== 営業2回目の前半を待ち時間 1 秒・途中 4 秒 DB を止めて結果不明を作る → stop"
bgrun day2fast cfg-fast.json 0 'sleep 3; docker pause $PJ-postgres-1 >/dev/null; sleep 4; docker unpause $PJ-postgres-1 >/dev/null; sleep 3'; db
echo "== 営業2回目（day2）最後まで"
T ctl --config cfg.json --team local --state run
rc=0; T run --config cfg.json --team local --base $B --demands demands.jsonl --run-id day2 > day2.log 2>&1 || rc=$?; tail -1 day2.log; db
judge "day2: 終了コード 0（$rc）で最後まで流れた（$(sentOf day2.log) 件）" '[ "$rc" = 0 ] && grep -q "終わり：done" day2.log && [ "$(sentOf day2.log)" -gt 0 ]'
echo "== 集計（照合の前）"; T tally --ledger-dir ledger > tally0.txt; head -8 tally0.txt
echo "== 照合1"; T reconcile --config cfg.json --team local --base $B --demands demands.jsonl --run-id rec1 | tail -1; db
echo "== 照合2（再送しても増えないこと）"; T reconcile --config cfg.json --team local --base $B --demands demands.jsonl --run-id rec2 | tail -1; db
echo "== 同じ需要をもう一度最後まで流す（送る需要が無いこと）"
N0=$(psql "SELECT COUNT(*) FROM reservations WHERE email LIKE 'd%@demand.example.com'")
rc=0; T run --config cfg.json --team local --base $B --demands demands.jsonl --run-id day2again > day2again.log 2>&1 || rc=$?; tail -1 day2again.log; db
N1=$(psql "SELECT COUNT(*) FROM reservations WHERE email LIKE 'd%@demand.example.com'")
judge "もう一度流す: 終了コード 0（$rc）・送った需要 0（$(sentOf day2again.log)）・予約行が増えない（$N0 → $N1）" '[ "$rc" = 0 ] && [ "$(sentOf day2again.log)" = 0 ] && [ "$N0" = "$N1" ]'
echo "== 累積集計"; T tally --ledger-dir ledger > tally.txt; cat tally.txt | head -8
tail -1 tally.txt > tally.json
echo "== 判定"
S=$(psql "SELECT COALESCE(SUM(total_amount),0) FROM reservations WHERE email LIKE 'd%@demand.example.com' AND status='confirmed'")
PAY=$(psql "SELECT COALESCE(SUM(CASE WHEN p.kind='charge' THEN p.amount ELSE -p.amount END),0) FROM payments p JOIN reservations r ON r.id=p.reservation_id WHERE r.email LIKE 'd%@demand.example.com'")
DRIFT=$(psql "SELECT COUNT(*) FROM inventory i WHERE i.booked <> (SELECT COUNT(*) FROM reservations r WHERE r.room_type_id=i.room_type_id AND r.status<>'cancelled' AND r.check_in<=i.stay_date AND i.stay_date<r.check_out)")
node -e '
const [t]=JSON.parse(require("fs").readFileSync("tally.json","utf8")); const [S,PAY,DRIFT]=process.argv.slice(1).map(Number);
const sum=t.salesOnTime+t.salesHidden+t.salesLateKept+t.salesAmbiguous;
const ok=(n,c)=>{console.log((c?"OK  ":"NG  ")+n); if(!c) process.exitCode=1};
ok(`台帳の売上(すぐ+隠れ+残した+見分けられない ${t.salesAmbiguous})=${sum} と DB の確定の請求額=${S} が同じ`, sum===S);
ok(`DB の決済(請求-返金)=${PAY} も同じ`, PAY===S);
ok(`取り消し待ちが 0（${t.salesLatePending}）`, t.salesLatePending===0);
ok(`在庫のずれが 0（${DRIFT}）`, DRIFT===0);
// 金額や需要ごとの最後の結果ではなく台帳の行で数える（見分けられない予約が後で取り消されると、金額にも最後の結果にも残らない。12/7 GPT の再レビュー）
const L=require("fs").readFileSync("ledger/e2e-1206-local.jsonl","utf8").trim().split("\n").map(JSON.parse); const lines=o=>L.filter(e=>e.outcome===o).length;
ok(`見分けられない予約が 0（台帳の found_ambiguous の行 ${lines("found_ambiguous")}・金額 ${t.salesAmbiguous}。照合中に API を止めていないので、出れば見分けの誤り）`, lines("found_ambiguous")===0&&t.salesAmbiguous===0);
ok(`照合で隠れ確定が見つかった（台帳の found_existing の行 ${lines("found_existing")}。0 なら照合の見分けを通っていない）`, lines("found_existing")>0);
ok(`営業回ごとの合計=${Object.values(t.byRun).reduce((a,v)=>a+v.onTime+v.hidden,0)} が すぐ+隠れ と同じ`, Object.values(t.byRun).reduce((a,v)=>a+v.onTime+v.hidden,0)===t.salesOnTime+t.salesHidden);
' "$S" "$PAY" "$DRIFT" || RC=1

echo "==== 2) 届かない送信と照合の取り消し"
rm -rf ledger-k ctl-k demands-k.jsonl
cat > cfg-k.json <<'J'
{ "contest": "e2e-1206k", "scoring": false, "ratePerSec": 6, "maxInFlight": 50, "timeoutSec": 2, "cancelPerMin": 18,
  "maintenance": [], "ledgerDir": "ledger-k", "controlDir": "ctl-k" }
J
T gen --check --base $B --seed 77 --count 120 --stay-from 2027-01-10 --stay-to 2027-03-22 --contest-end 2026-12-17 --cancel-rate 0.15 --out demands-k.jsonl
T ctl --config cfg-k.json --team local --state run
T run --config cfg-k.json --team local --base $B --demands demands-k.jsonl --run-id k1 > k1.log 2>&1 & P=$!
sleep 4; docker stop -t 0 $PJ-web-1 >/dev/null; sleep 4; docker start $PJ-web-1 >/dev/null; sleep 4
T ctl --config cfg-k.json --team local --state stop; rc=0; wait $P || rc=$?; tail -1 k1.log
judge "k1: 終了コード 0（$rc）で止まった" '[ "$rc" = 0 ] && grep -q "終わり：stopped" k1.log'
T ctl --config cfg-k.json --team local --state run
rc=0; T run --config cfg-k.json --team local --base $B --demands demands-k.jsonl --run-id k2 > k2.log 2>&1 || rc=$?; tail -1 k2.log
judge "k2: 終了コード 0（$rc）で最後まで流れた" '[ "$rc" = 0 ] && grep -q "終わり：done" k2.log'
echo "== 照合1"; T reconcile --config cfg-k.json --team local --base $B --demands demands-k.jsonl --run-id krec1 | tail -1
echo "== 照合2"; T reconcile --config cfg-k.json --team local --base $B --demands demands-k.jsonl --run-id krec2 | tail -1
T tally --ledger-dir ledger-k --include-check | tail -1 > tally-k.json; cat tally-k.json
grep -c '"outcome":"late_cancelled"' ledger-k/*.jsonl | sed 's/^/照合の取り消しが済んだ: /'
N429=$(cat ledger-k/*.jsonl | grep -c '"status":429\|"outcome":"throttled"' || true); echo "429・throttled の行: $N429"
S=$(psql "SELECT COALESCE(SUM(total_amount),0) FROM reservations WHERE email LIKE 'k%@demand.example.com' AND status='confirmed'")
PAY=$(psql "SELECT COALESCE(SUM(CASE WHEN p.kind='charge' THEN p.amount ELSE -p.amount END),0) FROM payments p JOIN reservations r ON r.id=p.reservation_id WHERE r.email LIKE 'k%@demand.example.com'")
DRIFT=$(psql "SELECT COUNT(*) FROM inventory i WHERE i.booked <> (SELECT COUNT(*) FROM reservations r WHERE r.room_type_id=i.room_type_id AND r.status<>'cancelled' AND r.check_in<=i.stay_date AND i.stay_date<r.check_out)")
node -e '
const [t]=JSON.parse(require("fs").readFileSync("tally-k.json","utf8")); const [S,PAY,DRIFT]=process.argv.slice(1).map(Number);
const sum=t.salesOnTime+t.salesHidden+t.salesLateKept+t.salesAmbiguous; const ok=(n,c)=>{console.log((c?"OK  ":"NG  ")+n); if(!c) process.exitCode=1};
ok(`台帳=${sum} と DB=${S}`, sum===S); ok(`決済=${PAY}`, PAY===S); ok(`取り消し待ち 0（${t.salesLatePending}）`, t.salesLatePending===0); ok(`在庫のずれ 0（${DRIFT}）`, DRIFT===0);
const L=require("fs").readdirSync("ledger-k").flatMap(f=>require("fs").readFileSync("ledger-k/"+f,"utf8").trim().split("\n").map(JSON.parse)); const lines=o=>L.filter(e=>e.outcome===o).length;
ok(`今できた予約があった（内訳 ${JSON.stringify(t.counts)}）`, (t.counts.late_cancelled||0)>0); ok(`見分けられない予約が 0（台帳の行 ${lines("found_ambiguous")}・金額 ${t.salesAmbiguous}）`, lines("found_ambiguous")===0&&t.salesAmbiguous===0);
ok(`照合の取り消しで 429・throttled が 0（${process.argv[4]}）`, Number(process.argv[4])===0);
' "$S" "$PAY" "$DRIFT" "$N429" || RC=1
fi

echo "==== 3) タイムセールの需要"
rm -rf ledger-s ctl-s demands-s.jsonl
cat > cfg-s.json <<'J'
{ "contest": "e2e-sale", "scoring": true, "ratePerSec": 6, "maxInFlight": 50, "timeoutSec": 1, "cancelPerMin": 18,
  "maintenance": [], "ledgerDir": "ledger-s", "controlDir": "ctl-s" }
J
sale_db() { psql "SELECT c.code||':'||c.sold||'/'||c.quota FROM campaigns c JOIN time_sales s ON s.id=c.sale_id ORDER BY c.code" | tr '\n' ' '; }
SOLD0=$(psql "SELECT COALESCE(json_object_agg(code, sold),'{}') FROM campaigns")
echo "  セール前の売れた数: $(sale_db)"
# 本番は /api/sale の期間（12/16 21:00〜）のまま作る。ここは試しなので始まりを今に上書きする（終わりは /api/sale のまま）
T gen --base $B --seed 1216 --count 20 --stay-from 2027-01-10 --stay-to 2027-03-22 --contest-end 2026-12-17 --cancel-rate 0 \
  --sale-per-item 8 --sale-from "$(node -e 'console.log(new Date().toISOString())')" --out demands-s.jsonl
T ctl --config cfg-s.json --team local --state run
# 途中で DB を止めて、セールの予約にも結果不明（確定したかもしれない）を作る
T run --config cfg-s.json --team local --base $B --demands demands-s.jsonl --run-id s1 > s1.log 2>&1 & P=$!
sleep 2; docker pause $PJ-postgres-1 >/dev/null; sleep 3; docker unpause $PJ-postgres-1 >/dev/null
rc=0; wait $P || rc=$?; tail -1 s1.log
judge "s1: 終了コード 0（$rc）で最後まで流れた" '[ "$rc" = 0 ] && grep -q "終わり：done" s1.log'
echo "== 照合1・2"; T reconcile --config cfg-s.json --team local --base $B --demands demands-s.jsonl --run-id srec1 | tail -1
T reconcile --config cfg-s.json --team local --base $B --demands demands-s.jsonl --run-id srec2 | tail -1
rc=0; T run --config cfg-s.json --team local --base $B --demands demands-s.jsonl --run-id s2 > s2.log 2>&1 || rc=$?
judge "s2: もう一度流しても送る需要が無い（$(sentOf s2.log)）" '[ "$rc" = 0 ] && [ "$(sentOf s2.log)" = 0 ]'
echo "  セール後の売れた数: $(sale_db)"
T tally --ledger-dir ledger-s | tail -1 > tally-s.json
SOLD1=$(psql "SELECT COALESCE(json_object_agg(code, sold),'{}') FROM campaigns")
DBSALE=$(psql "SELECT COALESCE(json_object_agg(code, n),'{}') FROM (SELECT c.code, COUNT(*) n FROM reservations r JOIN campaigns c ON c.id=r.campaign_id WHERE r.email LIKE 'd%@demand.example.com' AND r.status='confirmed' GROUP BY c.code) x")
DBSALEAMT=$(psql "SELECT COALESCE(SUM(r.total_amount),0) FROM reservations r JOIN campaigns c ON c.id=r.campaign_id WHERE r.email LIKE 'd%@demand.example.com' AND r.status='confirmed' AND r.total_amount=c.price")
DBSALEALL=$(psql "SELECT COUNT(*) FROM reservations r WHERE r.campaign_id IS NOT NULL AND r.email LIKE 'd%@demand.example.com'")
DRIFT=$(psql "SELECT COUNT(*) FROM inventory i WHERE i.booked <> (SELECT COUNT(*) FROM reservations r WHERE r.room_type_id=i.room_type_id AND r.status<>'cancelled' AND r.check_in<=i.stay_date AND i.stay_date<r.check_out)")
node -e '
const fs=require("fs"); const [t]=JSON.parse(fs.readFileSync("tally-s.json","utf8")); const [s0,s1,dbn]=process.argv.slice(1,4).map(JSON.parse); const [amt,all,drift]=process.argv.slice(4).map(Number);
const ok=(n,c)=>{console.log((c?"OK  ":"NG  ")+n); if(!c) process.exitCode=1};
const L=fs.readFileSync("ledger-s/e2e-sale-local.jsonl","utf8").trim().split("\n").map(JSON.parse);
const won=new Set(["confirmed","found_existing","found_ambiguous","late_kept"]);
// 需要ごとの最後の結果（予約・照合の行。取り消しの需要は無い）
const last=new Map(); for(const e of L) if(e.campaign && !["sent","recheck_sent","late_cancel_sent"].includes(e.outcome)) last.set(e.demandId,e);
const per={}; for(const e of last.values()) if(won.has(e.outcome)) per[e.campaign]=(per[e.campaign]||0)+1;
const rows=d=>L.filter(e=>e.demandId===d&&won.has(e.outcome)).length;
ok(`セールの需要ごとに、売れた行は多くても1本（${[...last.keys()].map(rows).join("")}）`, [...last.keys()].every(d=>rows(d)<=1));
for (const k of Object.keys(s1)) if (s1[k]!==s0[k]||per[k]) ok(`${k}: 売れた数の増え ${s1[k]-s0[k]} ＝ 台帳の売れた需要 ${per[k]||0} ＝ DB の確定 ${dbn[k]||0}`, s1[k]-s0[k]===(per[k]||0)&&(per[k]||0)===(dbn[k]||0));
ok(`満室・完売の拒否が出た（セールの室数は 100 なので、たいていは部屋の在庫の満室 sold_out。内訳 ${JSON.stringify(t.counts)}）・想定外のエラー 0`, (t.counts.rejected||0)>0 && !t.counts.error && !t.counts.unresolvable);
ok(`集計のうちセール ${t.salesSale}（${t.saleCount} 件）＝ DB のセール価格の確定 ${amt}`, t.salesSale===amt && t.saleCount===Object.values(per).reduce((a,b)=>a+b,0));
ok(`DB のセールの予約行（取り消し済みを含む ${all}）＝ 確定 ＋ 照合で今できて取り消した ${L.filter(e=>e.outcome==="late_cancelled").length}`, all===t.saleCount+L.filter(e=>e.outcome==="late_cancelled").length);
ok(`在庫のずれ 0（${drift}）`, drift===0);
console.log(`  結果不明→照合: unknown の行 ${L.filter(e=>e.outcome==="unknown").length}・found_existing ${L.filter(e=>e.outcome==="found_existing").length}・late_created ${L.filter(e=>e.outcome==="late_created").length}`);
' "$SOLD0" "$SOLD1" "$DBSALE" "$DBSALEAMT" "$DBSALEALL" "$DRIFT" || RC=1
exit $RC
