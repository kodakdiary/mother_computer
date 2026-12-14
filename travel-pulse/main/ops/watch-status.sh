#!/usr/bin/env bash
# 運営の見張り（watch。docs/watch.md）を運営の PC から見る・判定のときのセールの期間を上書きする道具。運営専用。AWS は運営アカウントの S3 だけ読む／置く
# 使い方: ops/watch-status.sh check [環境...] [--max-age=<分>]
#           記録（S3 の <環境>/state.json）が max-age 分（既定 15）より古ければ NG（見張りが止まっている：起動の失敗・イメージが無い・権限など）。
#           記録が無い環境は「-」（見張りが off か、まだ一度も動いていない）。今出ている症状も出す。NG が1つでもあれば終了コード 1
#         ops/watch-status.sh sale <環境>                                       （今の上書きを見る）
#         ops/watch-status.sh sale <環境> --start=<RFC3339> --end=<RFC3339> [--rejudge]
#           （正しいセールの期間を上書きする。ops/sale-window.sh が期間をずらしたとき）。既定は予行（purpose rehearsal＝採点に使わない）。
#           --rejudge は判定し直し（purpose rejudge と名指しの時刻 designatedAt を置く）。決まった期間の判定が「判定できない」でない（合格・0点）環境には置けない。
#           採点（ops/score/score-lib.ts）が判定し直しを使うのは、決まった期間の判定が「判定できない」・無いときだけ（GPT ⑭）
#         ops/watch-status.sh sale <環境> --clear                               （上書きを消す＝決まった期間に戻す。sale-window.sh --restore の後）
#         ops/watch-status.sh sale-verdict <環境>                               （タイムセールの判定〔合格／0点／判定できない〕と証拠〔確認の時刻・画面の写しの場所〕を出す）
# 上書きは次の見張りの回（5分以内）から効く。反映（terraform）は要らない
# 上書きの期間で判定し直すときは、開始を「今から（猶予＋10）分以上先」・長さを（猶予＋10）分以上にする（猶予 saleGraceMin は既定10分＝20分。判定は開始−猶予より前の確認と、開始＋猶予からの確認を使う。docs/watch.md）
# AWS_CLI（既定 aws）を差し替えると偽物の AWS で試せる（ops/test/watch-status-test.sh）
set -uo pipefail

main() {
  export MSYS_NO_PATHCONV=1
  AWS=${AWS_CLI:-aws}
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  local bucket="travel-pulse-watch-$(envmap_get ops account)"
  local cmd=${1:-}; shift || true
  case "$cmd" in
    check) check "$bucket" "$@" ;;
    sale) sale "$bucket" "$@" ;;
    sale-verdict) sale_verdict "$bucket" "$@" ;;
    *) echo "使い方: ops/watch-status.sh check [環境...] [--max-age=<分>] | sale <環境> [--start=… --end=… | --clear] | sale-verdict <環境>"; return 2 ;;
  esac
}

check() {
  local bucket=$1; shift
  local envs="" max=15 a e
  for a in "$@"; do
    case "$a" in
      --max-age=*) max=${a#--max-age=} ;;
      master|team[1-6]) envs+=" $a" ;;
      *) echo "知らない引数: $a"; return 2 ;;
    esac
  done
  [[ "$max" =~ ^[0-9]+$ ]] && [ "$max" -ge 6 ] || { echo "--max-age は6以上の整数（分。見張りは5分ごと）"; return 2; }
  if [ -z "$envs" ]; then
    . "$ROOT/ops/lib/contest-teams.sh" && contest_teams_load || return 2
    envs="master $EXECUTION_TEAMS"
  fi
  envmap_check ops || return 2
  local bad=0 out lm st age
  echo "| 環境 | 最後の記録（日本時間） | 何分前 | 判定 | 今出ている症状 |"
  echo "|---|---|---|---|---|"
  for e in $envs; do
    if ! out=$(aws_in ops s3api head-object --bucket "$bucket" --key "$e/state.json" --query LastModified --output text 2>&1); then
      if grep -qE 'Not Found|404|NoSuchKey' <<<"$out"; then echo "| $e | - | - | - | （記録なし：見張りが off か、まだ動いていない） |"; continue; fi
      echo "| $e | ? | ? | NG | 読めない（$(tr -d '\r\n' <<<"$out" | cut -c1-120)） |"; bad=1; continue
    fi
    lm=$(tr -d '\r\n' <<<"$out")
    st=$(aws_in ops s3 cp "s3://$bucket/$e/state.json" - 2>/dev/null) || st=""
    read -r age jst active < <(node -e '
      const [lm, st] = process.argv.slice(1);
      const t = Date.parse(lm);
      if (!Number.isFinite(t)) { console.log("? ? 読めない"); process.exit(0); }
      const age = Math.floor((Date.now() - t) / 60000);
      const j = new Date(t + 9 * 3600000).toISOString().slice(0, 16).replace("T", " ");
      let a = "なし";
      try { const k = Object.keys(JSON.parse(st).active || {}); if (k.length) a = k.join(","); } catch { a = "（記録の中身が読めない）"; }
      console.log(age + " " + j.replace(" ", "_") + " " + a);' "$lm" "$st")
    jst=${jst//_/ }
    if [ "$age" = "?" ] || [ "$age" -gt "$max" ]; then
      echo "| $e | $jst | $age | NG（$max 分より古い＝見張りが止まっている。docs/watch.md 7.） | $active |"; bad=1
    else
      echo "| $e | $jst | $age | OK | $active |"
    fi
  done
  return $bad
}

sale() {
  local bucket=$1; shift
  local e=${1:-}; shift || true
  case "$e" in master|team[1-6]) ;; *) echo "使い方: ops/watch-status.sh sale <master|team1〜6> [--start=… --end=… | --clear]"; return 2 ;; esac
  local start="" end="" clear=0 rejudge=0 a
  for a in "$@"; do
    case "$a" in
      --start=*) start=${a#--start=} ;;
      --end=*) end=${a#--end=} ;;
      --clear) clear=1 ;;
      --rejudge) rejudge=1 ;;
      *) echo "知らない引数: $a"; return 2 ;;
    esac
  done
  envmap_check ops || return 2
  local key="$e/sale-window.json"
  if [ "$clear" = 1 ]; then
    [ -z "$start$end" ] && [ "$rejudge" = 0 ] || { echo "--clear と --start・--end・--rejudge は一緒に使えない"; return 2; }
    aws_in ops s3 rm "s3://$bucket/$key" >/dev/null || { echo "上書きを消せない"; return 1; }
    echo "OK $e: セールの期間の上書きを消した（次の回から決まった期間で判定する）"; return 0
  fi
  if [ -z "$start$end" ]; then
    [ "$rejudge" = 0 ] || { echo "--rejudge は --start・--end と一緒に使う"; return 2; }
    local cur; cur=$(aws_in ops s3 cp "s3://$bucket/$key" - 2>/dev/null) || { echo "$e: 上書きなし（決まった期間で判定している）"; return 0; }
    echo "$e: 上書きあり $cur"; return 0
  fi
  local grace v
  v=$(aws_in ops s3 cp "s3://$bucket/$e/sale-verdicts.json" - 2>/dev/null) || v=""
  # 判定し直しは、決まった期間の判定が「判定できない」か無いときだけ（合格・0点を予行・判定し直しで変えない。GPT ⑭）
  if [ "$rejudge" = 1 ]; then
    local dec
    dec=$(printf '%s' "$v" | node -e 'let r="";process.stdin.on("data",d=>r+=d).on("end",()=>{let o=[];try{o=Object.values(JSON.parse(r)).filter(x=>(x.purpose??(x.source==="config"?"official":"rehearsal"))==="official"&&(x.result==="pass"||x.result==="fail")).map(x=>x.result)}catch{}console.log(o.join(","))})')
    [ -z "$dec" ] || { echo "$e: 決まった期間の判定が「${dec}」なので判定し直さない（判定し直せるのは「判定できない」か判定が無いときだけ）"; return 2; }
  fi
  local body
  body=$(node -e '
    const [s, e, rj] = process.argv.slice(1);
    const re = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;
    if (!re.test(s) || !re.test(e) || !(Date.parse(s) < Date.parse(e))) process.exit(1);
    process.stdout.write(JSON.stringify(rj === "1" ? { start: s, end: e, purpose: "rejudge", designatedAt: new Date().toISOString() } : { start: s, end: e, purpose: "rehearsal" }));' "$start" "$end" "$rejudge") \
    || { echo "--start・--end は時差付きの RFC3339（例 2026-12-18T10:05:00+09:00）で、start < end"; return 2; }
  printf '%s' "$body" | aws_in ops s3 cp - "s3://$bucket/$key" --content-type application/json >/dev/null || { echo "上書きを置けない"; return 1; }
  if [ "$rejudge" = 1 ]; then
    echo "OK $e: 判定し直し（purpose rejudge）としてセールの期間を $start 〜 $end に上書きした（次の回から。戻すときは --clear）"
  else
    echo "OK $e: 予行（purpose rehearsal＝採点に使わない）としてセールの期間を $start 〜 $end に上書きした（次の回から。戻すときは --clear。採点に使う判定し直しは --rejudge）"
  fi
  # 判定（sale-verdict）に要る確認が取れない期間なら知らせる（止めはしない）。猶予は見張りが判定の置き場に書いた saleGraceMin（無ければ既定の10分）。
  # 開始前は「開始−猶予より前に1回」、開始後は「開始＋猶予から1回」の確認が要る（見張りは5分ごと＋余裕5分）
  grace=$(printf '%s' "$v" | node -e 'let r="";process.stdin.on("data",d=>r+=d).on("end",()=>{let g=10;try{const x=Object.values(JSON.parse(r)).map(v=>v.graceMin).filter(n=>Number.isFinite(n));if(x.length)g=x.at(-1)}catch{}console.log(g)})')
  node -e '
    const [s, e] = process.argv.slice(1, 3).map(Date.parse); const g = Number(process.argv[3]); const need = (g + 10) * 60000;
    if (s - Date.now() < need) console.log(`注意: 開始まで${g + 10}分ない。開始の${g}分（猶予）より前の確認が取れず、判定は「判定できない」になりうる（ops/watch-status.sh sale-verdict）`);
    if (e - s < need) console.log(`注意: 長さが${g + 10}分ない。開始の${g}分後から終了までに確認が取れず、判定は「判定できない」になりうる`);' "$start" "$end" "$grace"
}

# タイムセールの判定（見張りが <環境>/sale-verdicts.json に期間ごとに残す。ops/watch/src/verdict.ts）を読みやすく出す
sale_verdict() {
  local bucket=$1; shift
  local e=${1:-}; shift || true
  case "$e" in master|team[1-6]) ;; *) echo "使い方: ops/watch-status.sh sale-verdict <master|team1〜6>"; return 2 ;; esac
  [ $# -eq 0 ] || { echo "知らない引数: $*"; return 2; }
  envmap_check ops || return 2
  local st
  st=$(aws_in ops s3 cp "s3://$bucket/$e/sale-verdicts.json" - 2>/dev/null) || { echo "$e: 判定の記録（sale-verdicts.json）が無いか読めない（見張りが off・まだ動いていない・権限）"; return 1; }
  printf '%s' "$st" | node -e '
    const [env, bucket] = process.argv.slice(1);
    let raw = ""; process.stdin.on("data", (d) => raw += d).on("end", () => {
      let st; try { st = JSON.parse(raw); } catch { console.log(env + ": 記録の中身が読めない"); process.exit(1); }
      const vs = Object.values(st || {});
      if (!vs.length) { console.log(env + ": タイムセールの判定の記録がまだ無い"); return; }
      const j = (iso) => new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 19).replace("T", " ");
      const label = { pass: "合格", fail: "0点", undetermined: "判定できない（人が確かめる）" };
      const ev = (name, x) => {
        if (!x) { console.log("  " + name + ": なし"); return; }
        console.log("  " + name + ": " + j(x.at) + "（日本時間）");
        for (const o of [x.hotel, x.list]) console.log("    - " + o.page + "：" + ({ bookable: "予約できる", not_bookable: "予約できない", sold_out: "完売の枠だけ", not_found: "セールのお部屋の枠が見つからない（画面の写しを確認）", unknown: "分からない（押して確かめられない）" })[o.status]
          + "（押せるもの " + (o.enabled ?? o.bookable) + "／ボタン・リンク " + o.buttons + "・予約の手がかり " + o.bookable + "・枠 " + o.deals + "・完売 " + o.soldOut + "・帯 " + (o.banner ?? "なし") + "）写し " + (o.shot ? "s3://" + bucket + "/" + o.shot : "なし")
          + (o.click ? "\n      押して進んだ予約の画面：" + ({ ok: "セールの値段", wrong_price: "値段が違う", error: "エラー・進まない", unmeasured: "測れていない" })[o.click.status] + "（" + o.click.reason + "）写し " + (o.click.shot ? "s3://" + bucket + "/" + o.click.shot : "なし") : "")
          + (o.probe ? "\n      押して確かめた：" + o.probe.reason : ""));
      };
      for (const v of vs.sort((a, b) => Date.parse(a.period.start) - Date.parse(b.period.start))) {
        const purpose = v.purpose ?? (v.source === "config" ? "official" : "rehearsal");
        const plabel = { official: "決まった期間", rehearsal: "上書きの期間・予行（採点に使わない）", rejudge: "上書きの期間・判定し直し（" + (v.designatedAt ? j(v.designatedAt) + " に名指し" : "名指しの時刻なし＝採点に使わない") + "）" }[purpose] ?? purpose;
        console.log(env + ": 期間 " + j(v.period.start) + " 〜 " + j(v.period.end) + "（" + plabel + "・猶予 " + v.graceMin + "分）");
        console.log("  判定: " + (v.result ? label[v.result] + "（" + j(v.decidedAt) + " に決定）" : "まだ決まっていない"));
        if (v.result) console.log("  通知: " + (v.notifiedAt ? j(v.notifiedAt) + " に送った" : "まだ届いていない（見張りが次の回に送り直す）"));
        for (const r of v.reasons || []) console.log("  理由: " + r);
        if (v.undeterminedKind) console.log("  判定できないの種類: " + (v.undeterminedKind === "ui_changed" ? "画面が変わった（写しを見て人が決める）" : "環境・前提"));
        ev("開始前の最後の確認", v.before);
        for (const r of v.beforeSkipReasons || []) console.log("    開始前に証拠にできなかった: " + r);
        if (v.beforeUnknownAt) console.log("  開始前に予約できるか分からなかった最後の回: " + j(v.beforeUnknownAt) + "（" + (v.beforeUnknownReasons || []).join(" / ") + "）");
        ev("開始後の最初の確認", v.after);
        if (v.afterSkipped) console.log("  開始後にページを測れず飛ばした回: " + v.afterSkipped);
        for (const r of v.afterSkipReasons || []) console.log("    証拠にできなかった: " + r);
      }
    });' "$e" "$bucket"
}

main "$@"; exit $?
