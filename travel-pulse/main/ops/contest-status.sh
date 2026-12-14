#!/usr/bin/env bash
# 大会中の様子を1つのコマンドで見る（運営専用・読むだけ。AWS も負荷配信・判定・採点の記録も変えない。仕掛けの欄のために Terraform の作業フォルダの準備〔init〕だけは手元に書く＝--no-tf なら書かない）。
#   ops/contest-status.sh [環境… | all] [--detail <環境|all>]… [--no-tf]
#   既定と all は日程正本の実行対象。
#   既定（速い）：見張りが運営の S3 に置いた最新の記録だけを読む（ops/score/evidence.sh watch-snapshot。運営アカウントの確かめ1回＋環境ごとに3つを並べて読む。GPT ⑭-4）
#     ＝最後の記録の時刻・今の症状・届け物（届いた・待ち・期限切れ）・締め切り後のログインの凍結。チームのアカウントには入らない
#   --detail <環境>：その環境だけ、チームのアカウントの AWS も読む（動いている版・見張りが DB に書くか・仕掛け〔Terraform の state の出力〕）。1回 3〜4 秒の aws を何回も呼ぶので遅い
#     見張りの記録が無い・古い（WATCH_MAX_MIN 分より前）・読めない環境は、名指ししなくても自動でこの詳しい確かめをする（止まった見張りの原因を見るため）
#   --no-tf：詳しい確かめで仕掛け・見張りの設定（Terraform の state の出力）を読まない（速い）＝障害の決めた値との突き合わせもしない
#   詳しい確かめで読んだ仕掛けが、障害の決めた値（ops/contest/faults-expected.conf。全実行環境）と違う・未設定なら NG（入れ忘れを止める。全部まとめては ops/faults-check.sh）
# 表の上に負荷配信の夜の時間帯（いま・前・次。ops/contest/schedule.json）と採点の設定の要決定（ops/score/check-config.ts）、下に最後の採点（ops/.out/score/<回>/table.json）と確定の印
# 1つでも NG があれば終了コード 1（NG の行の頭に NG）。1時間ごとに流して NG のときだけ知らせる案は docs/contest-overview.md（設計だけ・配備しない）
# 運営の SSO にログインしてから流す（AWS を読む）。中央配信の個別稼働は Scheduler・ECS・固定台帳の証跡で確認する。
# 試験のための差し替え：FAULTS_EXPECTED_FILE（障害の決めた値）・CONTEST_STATUS_EVIDENCE（ops/score/evidence.sh）・CONTEST_STATUS_TEAMS（ops/teams.sh）・CONTEST_CONFIG（手元試験の設定）・
#   TP_SCORE_DIR（採点の記録）・TP_OUT（ops/.out）・SCORE_SCHEDULE（夜の時間帯）・SCORE_CONFIG（採点の設定）・CONTEST_STATUS_NOW（今の時刻 ISO）・WATCH_MAX_MIN（見張りの記録の古さの上限。既定 15 分）
set -uo pipefail
export PYTHONUTF8=1   # Windows の aws が日本語を Shift-JIS で出すのを UTF-8 に（ops/lib/envmap.sh・12/13 朝）

main() {
  local ROOT; ROOT=$(cd "$(dirname "$0")/.." && pwd)
  # MSYS_NO_PATHCONV は付けない（node に渡す手元のパスを Windows の形に直してもらう。AWS は evidence.sh が読む）
  local EV=${CONTEST_STATUS_EVIDENCE:-$ROOT/ops/score/evidence.sh}
  local TEAMS=${CONTEST_STATUS_TEAMS:-$ROOT/ops/teams.sh}
  local CCFG=${CONTEST_CONFIG:-}
  local SDIR=${TP_SCORE_DIR:-$ROOT/ops/.out/score}
  local OUTD=${TP_OUT:-$ROOT/ops/.out}
  local MAXMIN=${WATCH_MAX_MIN:-15}
  . "$ROOT/ops/lib/contest-teams.sh" && contest_teams_load || return 2
  local execution=()
  read -r -a execution <<<"$EXECUTION_TEAMS"
  local envs=() detail=() notf=0 a e ng=0 want_detail=0
  for a in "$@"; do
    if [ "$want_detail" = 1 ]; then
      case "$a" in
        all) detail+=("${execution[@]}" master) ;;
        master|team[1-6]) detail+=("$a") ;;
        *) echo "--detail の後は環境（master・team1〜6・all）" >&2; return 2 ;;
      esac
      want_detail=0; continue
    fi
    case "$a" in
      --no-tf) notf=1 ;;
      --detail) want_detail=1 ;;
      all) envs+=("${execution[@]}") ;;
      master|team[1-6]) envs+=("$a") ;;
      *) echo "使い方: ops/contest-status.sh [環境… | all] [--detail <環境|all>]… [--no-tf]" >&2; return 2 ;;
    esac
  done
  [ "$want_detail" = 0 ] || { echo "--detail の後に環境を書く" >&2; return 2; }
  [ ${#envs[@]} -gt 0 ] || envs=("${execution[@]}")
  # --detail で名指しした環境は表にも出す
  for e in "${detail[@]}"; do [[ " ${envs[*]} " == *" $e "* ]] || envs+=("$e"); done

  # 正式な配信経路と夜の時間帯（いま・前・次）。maintenance の照合は手元試験だけ。
  local sched route now_arg=() config_arg=()
  [ -n "${CONTEST_STATUS_NOW:-}" ] && now_arg=(--now "$CONTEST_STATUS_NOW")
  [ -n "$CCFG" ] && config_arg=(--contest-config "$CCFG")
  sched=$(node "$ROOT/ops/score/schedule.ts" "${config_arg[@]}" "${now_arg[@]}" 2>&1) || ng=1
  echo "$sched"
  route=$(sed -n 's/^配信経路: //p' <<<"$sched" | tr -d '\r')
  local inwin=0; grep -q 'いま: 時間帯の中' <<<"$sched" && inwin=1

  # 採点の設定（売上の列・配点）の要決定。null のままだと 12/18 の表に合計が出ない（GPT ⑭-3。値は人が決める）
  local scfg
  scfg=$(node "$ROOT/ops/score/check-config.ts" 2>&1) || ng=1
  echo "$scfg"

  # 手元試験の設定（台帳と操作の印の置き場）
  local cinfo=
  [ "$route" = ローカル試験 ] && [ -f "$CCFG" ] && cinfo=$(node -e '
    const p = require("path"), f = process.argv[1], c = JSON.parse(require("fs").readFileSync(f, "utf8"));
    console.log([c.contest, p.resolve(p.dirname(f), c.ledgerDir), p.resolve(p.dirname(f), c.controlDir)].join("\t"));' "$CCFG" 2>/dev/null)
  local contest= ledgerDir= controlDir=
  [ -n "$cinfo" ] && IFS=$'\t' read -r contest ledgerDir controlDir <<<"$cinfo"

  # 見張りの最新の記録（速い。運営の S3 だけ）
  local snap snaperr snaprc
  snaperr=$(mktemp)
  snap=$(WATCH_SNAPSHOT_NOW=${CONTEST_STATUS_NOW:-} bash "$EV" watch-snapshot "${envs[@]}" 2>"$snaperr"); snaprc=$?
  if [ $snaprc != 0 ]; then
    ng=1
    echo "NG 見張りの記録を読めない（$(tr -d '\r' <"$snaperr" | grep -v '^$' | tail -1 | cut -c1-200)）。運営の SSO にログインしているか（aws sso login --profile techcon）"
  fi
  rm -f "$snaperr"

  # 詳しい確かめをする環境：名指し＋記録が無い・古い・読めない（読めたときだけ。ログイン切れで全部を詳しく読むと遅いだけ）
  local line rec age
  if [ $snaprc = 0 ]; then
    for e in "${envs[@]}"; do
      line=$(awk -F'\t' -v e="$e" '$1 == e' <<<"$snap")
      rec=$(cut -f2 <<<"$line"); age=$(cut -f3 <<<"$line")
      if [ "$rec" != ok ] || ! [[ "$age" =~ ^[0-9]+$ ]] || [ "$age" -gt "$MAXMIN" ]; then
        [[ " ${detail[*]} " == *" $e "* ]] || detail+=("$e")
      fi
    done
  fi

  # 仕掛け・見張りの設定（Terraform の state の出力。読むだけ。詳しい確かめの環境だけ）
  local summ= fexp_err=
  if [ "$notf" = 0 ] && [ ${#detail[@]} -gt 0 ]; then
    summ=$(bash "$TEAMS" summary "${detail[@]}" 2>/dev/null)
    # 障害の決めた値（読めなければ NG。黙って突き合わせを飛ばさない）
    # shellcheck source=lib/faults-expected.sh
    . "$ROOT/ops/lib/faults-expected.sh"
    fexp_err=$(faults_expected_load) && faults_expected_load >/dev/null || { ng=1; echo "NG $fexp_err"; }
  fi

  printf '\n| 環境 | 見張りの記録 | 今の症状 | 届け物 | 凍結 | 負荷配信 | 初期化 | ロック | 動いている版 | 書き込み | 仕掛け |\n|---|---|---|---|---|---|---|---|---|---|---|\n'
  local out rc ver wr fa dl rs lk bad sym dv fz why fwhy last isdetail
  for e in "${envs[@]}"; do
    bad=()
    isdetail=0; [[ " ${detail[*]} " == *" $e "* ]] && isdetail=1
    # 見張りの最新の記録
    if [ $snaprc != 0 ]; then rec=err; age='?'; last='?'; sym='?'; dv='?'; fz='?'
    else
      line=$(awk -F'\t' -v e="$e" '$1 == e' <<<"$snap")
      IFS=$'\t' read -r _ rec age last sym dv fz why <<<"$line"
      [ -n "$rec" ] || { rec=err; why="記録の行が無い"; }
      [ "${why:--}" = - ] || bad+=("$why")
    fi
    # 詳しい確かめ（チームのアカウント）：動いている版・見張りが DB に書くか・仕掛け
    ver='（--detail）'; wr='（--detail）'; fa='（--detail）'
    if [ "$isdetail" = 1 ]; then
      out=$(bash "$EV" running "$e" 2>/dev/null); rc=$?
      if [ $rc = 0 ]; then
        ver=$(awk '{ n=split($3,a,":"); print a[n] }' <<<"$out" | sort -u | paste -sd, -)
        [[ "$ver" == *,* ]] && bad+=("版がそろっていない")
      else ver='?'; bad+=("版を読めない"); fi
      out=$(bash "$EV" watch-writes "$e" 2>/dev/null); rc=$?
      case "$rc:$out" in 0:1) wr=on ;; 0:0) wr=off ;; 3:*) wr='-（見張りなし）' ;; *) wr='?'; bad+=("書き込みの設定を読めない") ;; esac
      if [ "$notf" = 1 ]; then fa='（--no-tf）'
      else
        fa=$(awk -F'\t' -v e="$e" '$1 == e' <<<"$summ" | cut -f2); [ -n "$fa" ] || fa='?'
        [ "$fa" = '?' ] && bad+=("仕掛けの設定を読めない")
        # 大会の環境は決めた値（ops/contest/faults-expected.conf。12/11 決定）と突き合わせる。未設定（-）も NG
        if [ "$fa" != '?' ] && [ -z "$fexp_err" ] && ! fwhy=$(faults_expected_reason "$e" "$fa"); then bad+=("$fwhy"); fi
      fi
    fi
    # 見張りの記録の古さ・無い
    if [ "$rec" = ok ] && [[ "$age" =~ ^[0-9]+$ ]]; then
      [ "$age" -gt "$MAXMIN" ] && bad+=("見張りの記録が ${age} 分前（止まっている？）")
      age="${age}分前（${last}）"
    elif [ "$rec" = none ]; then
      age='なし'
      [[ "$wr" == on || "$wr" == off ]] && bad+=("見張りがあるのに記録が無い")
    else age='?'; fi
    # 中央配信をこの機械の台帳や操作の印から推測しない。
    if [ "$route" = AWS中央 ]; then
      case "$e" in
        team[1-6]) dl='AWS中央（稼働・台帳は未照会）' ;;
        *) dl='対象外' ;;
      esac
    elif [ "$route" != ローカル試験 ]; then dl='配信経路を確認できない'
    elif [ -z "$contest" ]; then dl='（この機械では流していない）'
    else
      local led="$ledgerDir/$contest-$e.jsonl" st info
      st=$(node -e 'try { console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).state ?? "?") } catch { console.log("印なし") }' "$controlDir/$e.json" 2>/dev/null)
      if [ -f "$led" ]; then
        info=$(node -e '
          const t = require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
          let at = "?"; for (let i = t.length - 1; i >= 0; i--) { try { at = JSON.parse(t[i]).at; break; } catch {} }
          console.log(`${t.length}行・最後 ${at}`);' "$led" 2>/dev/null)
      else info='台帳なし'; fi
      if [ -f "$led.lock" ]; then dl="送信中（印 $st・$info）"; else dl="止まっている（印 $st・$info）"; fi
      [ "$inwin" = 1 ] && [ ! -f "$led.lock" ] && bad+=("夜の時間帯なのに負荷配信が動いていない")
    fi
    # 初期化の結果・ロック（ops/.out/<環境>）
    rs=$(cat "$OUTD/$e/reset.status" 2>/dev/null) || rs='-'
    [ "$rs" = INCOMPLETE ] && bad+=("初期化が途中で終わっている（採点に進めない）")
    if [ -d "$OUTD/$e/env.lock" ]; then lk="使用中（$(cut -d' ' -f2,3 "$OUTD/$e/env.lock/owner" 2>/dev/null)）"; else lk='-'; fi
    printf '| %s%s | %s | %s | %s | %s | %s | %s | %s | %s | %s | %s |\n' "$( [ ${#bad[@]} -gt 0 ] && echo 'NG ')" "$e" "$age" "$sym" "$dv" "$fz" "$dl" "$rs" "$lk" "$ver" "$wr" "$fa"
    if [ ${#bad[@]} -gt 0 ]; then ng=1; printf '|   ↳ | %s | | | | | | | | | |\n' "$(IFS=・; echo "${bad[*]}")"; fi
  done
  [ ${#detail[@]} -gt 0 ] && echo "（詳しい確かめ〔チームのアカウント〕をした環境: ${detail[*]}。名指し、または見張りの記録が無い・古い・読めない）"

  # 最後の採点と確定の印。その前に採点の設定の要決定（配点・P3 の決まりの null。決まるまで合計が出ない。GPT ⑭）
  echo
  local lastrun; lastrun=$(ls -1 "$SDIR" 2>/dev/null | grep -E '^[0-9]{8}-[0-9]{4}$' | sort | tail -1)
  if [ -z "$lastrun" ]; then echo "最後の採点: なし"
  else
    node -e '
      let t; try { t = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { process.exit(2); }
      const c = t.cells ?? [];
      const lock = require("fs").existsSync(process.argv[2]);
      console.log(`最後の採点: ${process.argv[3]}（最後に書いた ${t.updatedAt}・ます ${c.length}・判定不能 ${c.filter((x) => x.status === "SKIP").length}・後片付けの残り ${c.filter((x) => x.cleanup?.length).length}${lock ? "・流れている" : ""}${t.interrupted ? "・中断（" + t.interrupted.reason + "）" : ""}）`);
      if (t.interrupted) process.exit(1);' \
      "$SDIR/$lastrun/table.json" "$SDIR/$lastrun/score.lock" "$lastrun" 2>/dev/null; rc=$?
    [ $rc = 1 ] && { ng=1; echo "NG 最後の採点がログイン切れで中断している（ops/score-all.sh <対象> --resume $lastrun）"; }
    [ $rc -gt 1 ] && echo "最後の採点: $lastrun（表を読めない）"
  fi
  if [ -f "$SDIR/FINAL-CONFIRMED" ]; then echo "確定の印: $(cat "$SDIR/FINAL-CONFIRMED")（大会の環境の初期化の止めは外れている）"; else echo "確定の印: なし"; fi
  return $ng
}
main "$@"; exit $?
