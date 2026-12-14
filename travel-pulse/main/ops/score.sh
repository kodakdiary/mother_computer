#!/usr/bin/env bash
# 採点の予行の道具：1つの環境に負荷試験（閲覧・殺到・整合の確認）を流し、結果を保存する。
# 採点の方式（A1）は未決定なので、今は負荷試験の数字（合否・想定外のエラー数・殺到の p50/p95）を記録するだけ。
#
# 使い方: ops/score.sh <環境>      （例: ops/score.sh team1）
# 始める条件（どれかが違えば何もせずに止まる＝二重採点・汚れた環境での採点を防ぐ）:
#   - 同じ環境のロック ops/.out/<環境>/env.lock を取れる（初期化・掲載施設向け画面の確認が動いていない。取ってから下の記録を読み、終わるまで持つ）
#   - ops/.out/<環境>/reset.status が「OK」（ops/reset.sh の合格の記録。INCOMPLETE・記録なし・読めないは拒否）
#   - 記録の環境名がこの環境、記録の版が今配備中の版と同じ
#   - 記録のアカウント・リージョンが、環境とアカウントの対応表（ops/envs.conf）の値と同じで、今そのアカウントに入っている
#   - 記録の実行 ID がまだ採点に使われていない（採点は予約・セールを作るので、採点し直すには初期化し直す）
# 結果: ops/.out/<環境>/score-<実行ID>.txt（全文）と score-<実行ID>.json（要約）。使った実行 ID は scored.ids に足し、reset.status を USED にする
# 終了コード: 0＝最後まで流れた（負荷試験の合否は要約に書く） 1＝途中で失敗 2＝始める条件を満たさない
# AWS_CLI（既定 aws）と SCORE_RUNNER（既定＝負荷試験を流す）を差し替えると試験できる（ops/test/score-test.sh）
set -uo pipefail

main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  export MSYS_NO_PATHCONV=1
  local AWS=${AWS_CLI:-aws}
  local E=${1:-}
  case "$E" in master|team[1-6]) ;; *) echo "使い方: ops/score.sh <master|team1〜6>"; return 2 ;; esac
  local C=tp-$E OUT=$ROOT/ops/.out/$E
  local STATUS=$OUT/reset.status IDS=$OUT/scored.ids
  # ⓪ 環境のロック（12/9 GPT の再レビュー⑪）：記録を読む前に取り、採点が終わるまで持つ。OK を読んでから USED を書くまでの間に、
  #   初期化（reset.sh）・掲載施設向け画面の確認（partner-check.mjs）が割り込めない。外すのは終わるとき（trap EXIT）
  # shellcheck source=lib/envlock.sh
  . "$ROOT/ops/lib/envlock.sh"
  envlock_take "$OUT" "score.sh $E" || return 2
  SCORE_LOCK_OUT=$OUT
  trap 'envlock_release "$SCORE_LOCK_OUT"' EXIT
  trap 'exit 1' INT TERM HUP
  # ① 初期化の合格の記録
  [ -f "$STATUS" ] || { echo "初期化の記録が無い（$STATUS）。先に ops/reset.sh $E --yes=$E"; return 2; }
  local st env img runid at acct region
  read -r st env img runid at acct region < "$STATUS" || { echo "初期化の記録を読めない"; return 2; }
  [ "$st" = OK ] || { echo "初期化が合格していない（$st）。ops/reset.sh $E --yes=$E をやり直す"; return 2; }
  [ "$env" = "$E" ] || { echo "初期化の記録の環境が違う（記録 $env・採点 $E）"; return 2; }
  [ -n "${runid:-}" ] || { echo "初期化の記録に実行 ID が無い（古い形の記録）。初期化し直す"; return 2; }
  # 記録のアカウント・リージョンが対応表と同じか。以後の aws はこの環境のアカウントで呼ぶ（docs/plan-accounts.md P1）
  # shellcheck source=lib/envmap.sh
  . "$ROOT/ops/lib/envmap.sh"; envmap_load || return 2
  # 古い形（5項目）の記録は、アカウント・リージョンを持たない。古い reset.sh は 481116707014・ap-northeast-1 以外では
  # 動かなかったので、その値で記録されたものとみなす（今の単一アカウントの環境に初期化し直しを求めない）。
  # 対応表でその環境を別アカウントに移していれば、下の比較で止まる
  if [ -z "${acct:-}" ] && [ -z "${region:-}" ]; then
    acct=481116707014 region=ap-northeast-1
    echo "（古い形の初期化の記録。アカウント $acct・$region で初期化したものとして扱う）"
  fi
  [ -n "${acct:-}" ] && [ -n "${region:-}" ] || { echo "初期化の記録のアカウント・リージョンが欠けている。初期化し直す"; return 2; }
  [ "$acct" = "$(envmap_get "$E" account)" ] && [ "$region" = "$(envmap_get "$E" region)" ]     || { echo "初期化の記録のアカウント・リージョン（$acct・$region）が、対応表の $E（$(envmap_get "$E" account)・$(envmap_get "$E" region)）と違う"; return 2; }
  local prof why; prof=$(envmap_get "$E" profile)
  [ "$prof" = - ] || export AWS_PROFILE=$prof
  export AWS_REGION=$region AWS_DEFAULT_REGION=$region
  why=$(envmap_check "$E") || { echo "止めました: $why"; return 2; }
  if [ -f "$IDS" ] && grep -qxF "$runid" "$IDS"; then echo "この初期化の結果（$runid）はもう採点に使った。採点し直すなら初期化し直す"; return 2; fi
  # ② 今配備中の版が、初期化したときと同じか
  local td now
  td=$("$AWS" ecs describe-services --cluster "$C" --services api --query 'services[0].taskDefinition' --output text) || { echo "配備中の版を読めない"; return 2; }
  now=$("$AWS" ecs describe-task-definition --task-definition "$td" --query 'taskDefinition.containerDefinitions[0].image' --output text) || { echo "配備中の版を読めない"; return 2; }
  now=${now##*:}
  [ "$now" = "$img" ] || { echo "初期化した後に版が変わっている（初期化 $img・今 $now）。初期化し直す"; return 2; }
  # ③ 使った印を先に付ける（途中で失敗しても、同じ初期化の結果で採点し直させない）
  echo "$runid" >> "$IDS"
  echo "USED $E $img $runid $at $acct $region" > "$STATUS"
  local txt=$OUT/score-$runid.txt json=$OUT/score-$runid.json
  np() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s
' "$1"; fi; }  # Windows の node は Git Bash の /tmp/… を読めない
  echo "$(date +%H:%M:%S) 採点の予行を始める: $E（版 $img・初期化 $runid）" | tee "$txt"
  # ④ 負荷試験
  if ! ${SCORE_RUNNER:-"$ROOT/ops/score/run-load.sh"} "$E" >> "$txt" 2>&1; then
    echo "$(date +%H:%M:%S) 負荷試験の途中で失敗（全文 $txt）" | tee -a "$txt"
    node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({env:process.argv[2],image:process.argv[3],runId:process.argv[4],finished:false},null,1))' "$(np "$json")" "$E" "$img" "$runid"
    return 1
  fi
  # ⑤ 要約（負荷試験の出力から読む）
  node -e '
    const fs=require("fs"); const t=fs.readFileSync(process.argv[1],"utf8");
    const scen={}; let cur=null;
    for (const line of t.split(/\r?\n/)) {
      const m=line.match(/^== \S+: (\w+)/); if (m) { cur=m[1]; scen[cur]={pass:null}; continue; }
      if (!cur) continue;
      if (/^結果: 合格/.test(line)) scen[cur].pass=true;
      if (/^結果: 不合格/.test(line)) scen[cur].pass=false;
      const u=line.match(/想定外 (\d+) 件/); if (u) scen[cur].unexpected=Number(u[1]);
      const r=line.match(/POST reservations \(rush\)[^│]*│\s*(\d+)\s*│[^│]*│\s*(\d+)\s*│\s*(\d+)/); if (r) Object.assign(scen[cur],{requests:Number(r[1]),p50ms:Number(r[2]),p95ms:Number(r[3])});
    }
    const out={env:process.argv[3],image:process.argv[4],runId:process.argv[5],finished:true,scenarios:scen,allPassed:Object.values(scen).length>0&&Object.values(scen).every(x=>x.pass===true)};
    fs.writeFileSync(process.argv[2], JSON.stringify(out,null,1)); console.log(JSON.stringify(out));' "$(np "$txt")" "$(np "$json")" "$E" "$img" "$runid" >> "$txt" 2>&1 || { echo "$(date +%H:%M:%S) 要約を作れない（全文 $txt）"; return 1; }
  tail -1 "$txt"
  echo "$(date +%H:%M:%S) 採点の予行が終わった。要約 $json・全文 $txt。採点し直すなら ops/reset.sh で初期化し直す" | tee -a "$txt"
  return 0
}
main "$@"; exit $?
