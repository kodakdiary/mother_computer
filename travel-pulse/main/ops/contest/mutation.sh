#!/usr/bin/env bash
# 変異試験：contest-lib.ts をわざと壊し、検査（contest.test.ts）がそれぞれ落ちるかを見る。手元で流す（CI では流さない。数分かかる）
#   bash ops/contest/mutation.sh
# 壊した版で検査が全部通ったら「見逃し」。作業中のファイルには触らない（一時フォルダに写して、そこで壊す）
# 「見逃し」も「検出」も、壊した版で検査が全部動いた（COUNTS があり項目の数が壊す前と同じ）ときだけ。全部通れば見逃し。
# 「検出」は、壊した版でも検査が全部動いた（項目の数が壊す前と同じ）うえで、検査の中の失敗（時間切れでない）が1つ以上あったときだけ。
# 読み込めない（構文の誤り等）・時間切れだけで落ちた・落ちた項目が読めないは、判定不能の「??」（見逃しと同じく数える）。
# 4つ目の引数（意図した検査の名前の一部）を書いた変異は、その検査（か、それを含む親の項目）が検査の中の失敗で落ちたときだけ「検出」。
# 落ちた項目の名前と落ち方は、表示の文ではなく node の検査のイベントから読む（mutation-reporter.mjs。12/8 GPT の再レビュー⑥：
# 表示の文から読むと、入れ子の子だけが落ちたときに親の名前が出ない・普通の失敗の文に 'test timed out after' があると時間切れと取り違える）
# 流している間は、この台本を書き換えない（bash は台本を少しずつ読むので、途中で書き換えると壊れる）
set -uo pipefail
export LC_ALL=C.UTF-8 # 名前を文字の数で切る（バイトで切ると日本語の途中で切れる）
src=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
# contest.ts も写す：コマンドの終了コードを見る検査（再レビュー⑧）が、写した先の contest-lib.ts（壊した版）を読むコマンドを動かす
cp "$src"/contest-lib.ts "$src"/contest.ts "$src"/contest.test.ts "$src"/package.json "$src"/mutation-reporter.mjs "$work"/
cd "$work" || exit 2
orig=$work/orig.ts; cp contest-lib.ts "$orig"
missed=0
run_tests() { node --test --test-timeout=30000 --test-reporter=./mutation-reporter.mjs contest.test.ts 2>&1; }
total() { awk -F'	' '$1 == "COUNTS" { n = $2 } END { print n }' <<<"$1"; }
# 壊す前に一度流して、項目の数を覚える（壊す前に落ちるなら、変異試験の意味が無いので止める）
base_out=$(run_tests) || { echo "壊す前の検査が落ちている。先に直す"; exit 2; }
base_tests=$(total "$base_out")
[ -n "$base_tests" ] && [ "$base_tests" -gt 0 ] || { echo "壊す前の検査の項目の数が読めない"; exit 2; }
try() {
  local name=$1 from=$2 to=$3 expect=${4:-}
  cp "$orig" contest-lib.ts
  node -e '
    const fs = require("fs"); const [a, b] = process.argv.slice(1);
    const s = fs.readFileSync("contest-lib.ts", "utf8").split(String.fromCharCode(13)).join("");
    if (!s.includes(a)) { console.error("壊す場所が見つからない: " + a); process.exit(3); }
    fs.writeFileSync("contest-lib.ts", s.replace(a, b));' "$from" "$to" || { echo "?? $name（壊す場所が無い＝台本が古い）"; missed=$((missed+1)); return; }
  local out rc tests names first
  out=$(run_tests); rc=$?
  tests=$(total "$out")
  # 先に「検査を全部動かしたか」を見る（終了コードより前に）。読み込みの途中で正常終了（process.exit(0)）する変異は、COUNTS が無いか
  # 項目の数が足りないまま終了コード 0 になる。終了コードだけで「見逃し」にすると、検査を動かしていないのに見逃しと数える（12/8 GPT の再レビュー⑦）
  # 読み込みの失敗は、報告の行（FAIL・COUNTS）以外の出力で見る（検査の中の JSON.parse の失敗の SyntaxError を取り違えない。12/8 敵対的レビュー）
  if [ "$tests" != "$base_tests" ] || grep -vE "^(FAIL|COUNTS)	" <<<"$out" | grep -qE "SyntaxError|ERR_MODULE|ERR_INVALID_TYPESCRIPT_SYNTAX|ERR_UNSUPPORTED"; then
    echo "?? $name（壊した版で検査が全部は動かない：項目 ${tests:-?}／${base_tests}。終了コード $rc）"; missed=$((missed+1)); return
  fi
  # 全部動かして全部通った＝見逃し
  if [ "$rc" = 0 ]; then echo "見逃し $name"; missed=$((missed+1)); return; fi
  # 検査の中の失敗（testCodeFailure・hookFailure）で落ちた項目の名前。中の項目が本当に落ちた親（subtestsFailed）も、その名前で数える
  # 検査の中で受け取られなかった失敗（unhandledRejection・uncaughtException）も、検査の中の失敗に数える（壊した版のコードが投げたもので、
  # 時間切れではない。送り中の約束の失敗を握らない変異は、これでしか落ちない。12/8 GPT の再レビュー⑧）
  names=$(awk -F'	' '$1 == "FAIL" && ($2 == "testCodeFailure" || $2 == "hookFailure" || $2 == "unhandledRejection" || $2 == "uncaughtException") { real = 1; print $4; next }
    $1 == "FAIL" && $2 == "subtestsFailed" { parents[++n] = $4 }
    END { if (real) for (i = 1; i <= n; i++) print parents[i] }' <<<"$out" | awk '!seen[$0]++')
  if [ -z "$names" ]; then
    if grep -q $'^FAIL	testTimeoutFailure' <<<"$out"; then echo "?? $name（時間切れだけで落ちた＝判定不能）"; else echo "?? $name（落ちた項目が読めない）"; fi
    missed=$((missed+1)); return
  fi
  if [ -n "$expect" ] && ! grep -qF -- "$expect" <<<"$names"; then
    echo "?? $name（意図した検査「$expect」で落ちていない：$(head -1 <<<"$names")）"; missed=$((missed+1)); return
  fi
  first=$(head -1 <<<"$names")
  echo "検出 $name ← ${first:0:30}"
}
try "申し込みキーに乱数を混ぜる" '`${contest}/${team}/${id}`' '`${contest}/${team}/${id}/${Math.random()}`'
try "取り消された予約を売上から引かない" "if (cancelled.has(s.reservation)) {" "if (false) {"
try "再開で送った需要を飛ばさない" "while (idx < stream.length && st.get(stream[idx]!.id)?.sent) idx++;" ""
try "操作の印が無ければ流す" "return s === 'run' || s === 'pause' || s === 'stop' || s === 'abort' ? s : 'pause';
  } catch {
    return 'pause';" "return s === 'run' || s === 'pause' || s === 'stop' || s === 'abort' ? s : 'pause';
  } catch {
    return 'run';"
try "同時の上限を見ない" "if (d.kind === 'book' && bookInflight.size >= cfg.maxInFlight) {" "if (false) {"
try "取り消しも同時の上限に数える" "if (d.kind === 'book' && bookInflight.size >= cfg.maxInFlight) {" "if (inflight.size >= cfg.maxInFlight) {"
try "取り消しの速さを抑えない" "await sleepBeforeSend(last + gap - Date.now(), deadlineMs, signal);" ""
try "照合の取り消しを速さの上限に通さない" "const c = await sendCancel(code, demandEmail(id), cutoff, meta && { demand: meta, operation: 'cancel' });" "const c = await post(cfg, '/api/reservations/cancel', { code, email: demandEmail(id) }, {}, cfg.signal, cutoff, meta && { demand: meta, operation: 'cancel' });"
try "照合の取り消しの需要を速さの上限に通さない" "const r = await sendCancel(code, demandEmail(d.target!), timedDeadline, meta && { demand: meta, operation: 'cancel' });" "const r = await post(cfg, '/api/reservations/cancel', { code, email: demandEmail(d.target!) }, {}, cfg.signal, timedDeadline, meta && { demand: meta, operation: 'cancel' });"
try "照合の 429 を確かめ直さない" "c === 'unknown' || c === 'throttled' ? 'unknown' : 'unresolvable'" "c === 'unknown' ? 'unknown' : 'unresolvable'"
try "残した予約を記録しない" "else w(d.id, 'late_kept', { reservation: code, amount });" ""
try "照合で今できた予約を取り消さない" "if (!opts.keepLate) await cancelLate(d.id, code);" "if (!opts.keepLate) void code;"
try "メンテを見ない" "if (s === 'run' && inMaintenance(new Date(), cfg.maintenance)) s = 'pause';" ""
try "確認用の需要も採点に入れる" "scoring: cfg.scoring && demandId.startsWith('D'), kind, outcome" "scoring: cfg.scoring, kind, outcome"
try "印を排他で作らない" "fd = openSync(lock, 'wx');" "fd = openSync(lock, 'w');"
try "取り消しを予約の返事まで待たない" "await pendingBook.get(d.target!);" ""
try "既に取り消し済み（409）を取り消しにしない" "if (r.status === 409 && r.code === 'already_cancelled') return 'cancelled';" ""
try "照合で取り消しを確かめない" "if (!(last === 'sent' || last === 'unknown' || last === 'throttled') || !code) continue;" "continue;"
try "照合で取り消し済みの予約を隠れ確定にする" "else if (rv.status === 'cancelled') w(d.id, 'found_cancelled', base);" "else if (rv.status === 'cancelled') w(d.id, 'found_existing', base);"
try "今できた予約の取り消しを送り直さない" "if (s.late && s.reservation && !opts.keepLate &&" "if (false &&"
try "429 を送り直さない" "    if (r.status !== 429 || i >= max || signal?.aborted) return reply;
    prior = reply;" "    return reply;
    prior = reply;"
try "書きかけの行を直さない" "if (!strict) repairTail(file);" ""
try "大会を分けずに集計する" "const k = \`\${e.contest}\t\${e.team}\`;" "const k = \`x\t\${e.team}\`;"
try "需要の一覧の取り違えを見ない" "if (e.demandsHash !== hash) throw" "if (false) throw"
try "待ちの間の緊急停止を見ない" "if (windowClosed() || readControl(cfg.controlFile) === 'abort') abort.abort();" "if (windowClosed()) abort.abort();"
try "送り直しても変わらない 4xx を結果不明にする（毎回送り直す）" "c === 'unknown' || c === 'throttled' ? 'unknown' : 'unresolvable'" "'unknown'"
try "照合の送り直しの前に印を書かない" "        w(d.id, 'recheck_sent', {}, true); // ディスクに確定させてから送る" ""
try "前の送り直しより後にできた予約も隠れ確定にする" "madeByEarlierRecheck(s.recheck, rv.createdAt) ? 'found_ambiguous' : 'found_existing'" "'found_existing'"
try "429 で断られた送り直しも「できたかもしれない」に数える" "if (e.outcome === 'unknown' && !(unsent || e.status === 429 || isSuccess(e.status)) && !s.recheck)" "if (e.outcome === 'unknown' && !(unsent || isSuccess(e.status)) && !s.recheck)"
try "途中で落ちた送り直し（印の後に行が無い）を数えない" "    if (!s.recheck) s.recheck = p;" ""
try "見分けられない売上を営業回の列にも入れる" "        t.salesAmbiguous += s.amount; // 営業回ごとの列には入れない（すぐ確定でも隠れ確定でもない）
        continue;" "        t.salesAmbiguous += s.amount;"
try "ホテル一覧もお客様の短い待ち時間で読む" "boundedReadSignal(Math.max(timeoutMs, HOTELS_MIN_TIMEOUT_MS), opts)" "boundedReadSignal(timeoutMs, opts)"
try "落ちた送り直しの印を次の印で上書きする" "      if (prev !== undefined && !s.recheck) s.recheck = prev;" ""
try "成功なのに本文が読めない返事を error にする（照合から外れる）" "  if (r.status >= 200 && r.status < 300) return 'unknown';
" ""
try "照合の 201（本文なし）を今できた予約として扱わない" "if (rv.status === 'confirmed' && s.recheckCreated)" "if (false)"
try "照合の 201（本文なし）を台帳から読まない" "    if (e.kind === 'reconcile' && e.outcome === 'unknown' && e.status === 201) s.recheckCreated = true;" ""
try "本文が読めない 2xx の送り直しも「返事が来なかった」に数える" "if (e.outcome === 'unknown' && !(unsent || e.status === 429 || isSuccess(e.status)) && !s.recheck)" "if (e.outcome === 'unknown' && !(unsent || e.status === 429) && !s.recheck)"
try "予約の行に作成時刻を残さない" "      createdAt: r.body?.reservation?.createdAt,
      ms: Math.round(r.ms)," "      ms: Math.round(r.ms),"
try "止める印を読んだ瞬間にログを書かない" "        log(\`停止の印を読んだ：" "        void (\`停止の印を読んだ："
try "429 の後の取り消しの送り直しを間隔の外で送る" "await sleepBeforeSend(last + gap - Date.now(), deadlineMs, signal);" "if (i === 0) await sleepBeforeSend(last + gap - Date.now(), deadlineMs, signal);"
try "取り消しの速さの申告で、ほかのプロセスの分を足さない" "      sum += e.perMin;" ""
try "取り消しの速さの申告で、抜けるときに消さない" "      unlinkSync(mine);
    } catch {" "      void mine;
    } catch {"
try "取り消しの 429 を送り直さない" "        if (r.status !== 429 || i >= max || signal?.aborted) return reply;
        prior = reply;" "        return reply;
        prior = reply;"
# 12/7 GPT の再レビュー③
try "取り消しの速さの申告で、宛先の API が同じでもチームの名前が違えば数えない" "if (e.team !== team && e.id !== id) continue;" "if (e.team !== team) continue;"
try "取り消しの速さの申告で、形が壊れた申告を止めない" "if (!validDecl(e)) throw new Error(" "if (false) throw new Error("
try "取り消しの 200 で予約番号・状態を見ない" "if (r.status === 200 && rv?.code === code && rv.status === 'cancelled') return 'cancelled';" "if (r.status === 200 && rv) return 'cancelled';"
try "取り消しの 4xx で本文が読めなくても結果不明にしない" "if (r.status >= 400 && r.status < 500 && r.status !== 429 && !(r.body" "if (false && !(r.body"
try "取り消しの速さの申告で、死んだ持ち主の古い形の申告を先に消さない" "if (Number.isInteger(pid) && (pid as number) > 0 && !alive(pid as number)) {" "if (false) {"
# 12/8 GPT の再レビュー④
try "取り消しの 200 で予約番号だけを見ない" "rv?.code === code && rv.status === 'cancelled'" "rv?.code && rv.status === 'cancelled'"
try "取り消しの 200 で状態だけを見ない" "rv?.code === code && rv.status === 'cancelled'" "rv?.code === code"
try "取り消しの速さの申告で、公開した後に数え直さない" "  try {
    after = others();" "  try {
    after = { sum: 0, who: [] };"
try "宛先の API の印でクライアント ID を使わない" "if (b?.mode === 'cognito' && typeof b.clientId === 'string' && /^[0-9a-z]+$/.test(b.clientId)) return \`cognito:\${b.clientId}\`;" "" "宛先の API の印：AWS"
# 12/8 GPT の再レビュー⑤
try "予約の行に送る直前の時刻を残さない" "      sentAt: r.sentAt,
      tries: r.tries," "      tries: r.tries," "送る直前の時刻"
try "宛先の API の印で、離れた宛先の dev も受け取る" "if (b?.mode === 'dev' && isLoopback(base))" "if (b?.mode === 'dev')" "宛先の API の印：AWS"
try "宛先の API の印で、クライアント ID の形を見ない" "/^[0-9a-z]+$/.test(b.clientId)) return" "b.clientId) return" "宛先の API の印：AWS"
# 12/8 GPT の再レビュー⑥：見分けは運営の時計ではなく、台帳に書いた順と DB の作成時刻だけで決める
try "見分け：印の後の 201 でも境目を進める（照合の時点の最後の値を使う）" "      pending.set(e.demandId, { mark });" "      pending.set(e.demandId, { get mark() { return mark; } });" "再レビュー⑥"
try "見分け：後の照合で返事を失ったら境目を引き上げる" "if (e.outcome === 'unknown' && !(unsent || e.status === 429 || isSuccess(e.status)) && !s.recheck) s.recheck = pending.get(e.demandId);" "if (e.outcome === 'unknown' && !(unsent || e.status === 429 || isSuccess(e.status))) s.recheck = pending.get(e.demandId);" "最初に返事を失った送り直し"
try "見分け：境目を作成時刻の最大でなく最後の 201 で決める" "if (!Number.isNaN(c) && (mark === undefined || c > mark)) mark = c;" "if (!Number.isNaN(c)) mark = c;" "境目は作成時刻の最大"
try "見分け：境目と同じ作成時刻を前からあったにする" "  return c >= recheck.mark;" "  return c > recheck.mark;" "見分けられるかの判定"
try "見分け：印の前に 201 が無くても前からあったにする" "  if (recheck.mark === undefined) return true;" "  if (recheck.mark === undefined) return false;" "見分けられるかの判定"
try "見分け：作成時刻が読めなくても前からあったにする" "  if (Number.isNaN(c)) return true;
  return c >= recheck.mark;" "  if (Number.isNaN(c)) return false;
  return c >= recheck.mark;" "見分けられるかの判定"
try "見分け：時差の無い作成時刻も読む" "  if (!m) return NaN;" "  if (!m) return typeof s === 'string' ? Date.parse(s) : NaN;" "見分けられるかの判定"
try "宛先の API の印で、転送（3xx）を追う" "{ redirect: 'manual', signal: boundedReadSignal(HOTELS_MIN_TIMEOUT_MS, bounds) }" "{ signal: boundedReadSignal(HOTELS_MIN_TIMEOUT_MS, bounds) }" "宛先の API の印：AWS"
# 12/8 GPT の再レビュー⑦：同じ台帳で接続先を変えない・台帳の行を書き切る・実在しない作成時刻を読まない
try "宛先：台帳の宛先の API と今の宛先の違いを見ない" "if (e.apiId !== apiId) throw" "if (false) throw" "再レビュー⑦の宛先"
try "宛先：宛先の API の印が無い前の形の台帳でも続ける" "if (!e.apiId) throw" "if (false) throw" "再レビュー⑦の宛先"
try "宛先：台帳の行に宛先の API の印を書かない" "demandsHash: cfg.demandsHash, apiId: cfg.apiId, base: cfg.base, demandId," "demandsHash: cfg.demandsHash, base: cfg.base, demandId," "再レビュー⑦の宛先"
try "書き込み：短い書き込みの残りを書かない（1回で書けたことにする）" "      off += n;" "      off = buf.length;" "再レビュー⑦の書き込み"
try "書き込み：0 バイトでも止めない" "if (!(n > 0)) throw" "if (n < 0) throw" "再レビュー⑦の書き込み"
try "作成時刻：実在しない日時も読む（繰り上げたまま）" "if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || t.getUTCHours() !== h || t.getUTCMinutes() !== mi || t.getUTCSeconds() !== sec) return NaN;" "" "再レビュー⑦の作成時刻"
try "作成時刻：時差の時・分の範囲を見ない" "  if (oh > 23 || om > 59) return NaN;" "" "再レビュー⑦の作成時刻"
try "作成時刻：時差の符号を見ない" "(m[8] === '-' ? -1 : 1)" "1" "再レビュー⑦の作成時刻"
try "作成時刻：秒の小数をミリ秒の桁にそろえない" "Number(m[7].slice(0, 3).padEnd(3, '0'))" "Number(m[7])" "再レビュー⑦の作成時刻"
# 12/8 GPT の再レビュー⑧：配信で台帳の結果の行を書けなくなったら、もう書かず・送らず・失敗で終わる
try "台帳の失敗：書けなくなった後も書く（unknown が書きかけの行につながる）" "      if (ledgerFailed) throw ledgerFailed;
      try {" "      try {" "再レビュー⑧：予約の結果"
try "台帳の失敗：送り中・並んでいる取り消しを打ち切らない" "        abort.abort();
        throw ledgerFailed;" "        throw ledgerFailed;" "再レビュー⑧：取り消しの結果"
try "台帳の失敗：待った後に投げない（done で終わる）" "      if (ledgerFailed) throw ledgerFailed;
    };" "    };" "再レビュー⑧：予約の結果"
try "台帳の失敗：新しい需要を取り込むのを止めない" "      if (ledgerFailed) {
        log(" "      if (false) {
        log(" "再レビュー⑧：予約の結果"
try "台帳の失敗：送り中の unknown を書けなかった例外を握らない（プロセスごと落ちる）" "          try {
            const code = official ? 'runner_error' : \`runner_error:\${(err as Error).message}\`;
            write(d, d.kind, 'unknown', { code });
          } catch {
            /* 台帳に書けない：ledgerFailed に残っている */
          }" "          const code = official ? 'runner_error' : \`runner_error:\${(err as Error).message}\`;
          write(d, d.kind, 'unknown', { code });" "再レビュー⑧：予約の結果"
try "台帳の失敗：照合の行を書けなかった例外を握って続ける" "      appendEntry(cfg.ledgerFile, ledgerRow(cfg, id, 'reconcile', outcome, {
        ...(campaignOf.has(id) ? { campaign: campaignOf.get(id) } : {}), ...officialEntry(cfg, meta), ...sanitized,
      }), { sync: sync || cfg.syncLedger || !!meta });" "      try {
        appendEntry(cfg.ledgerFile, ledgerRow(cfg, id, 'reconcile', outcome, {
          ...(campaignOf.has(id) ? { campaign: campaignOf.get(id) } : {}), ...officialEntry(cfg, meta), ...sanitized,
        }), { sync: sync || cfg.syncLedger || !!meta });
      } catch { /* 続ける */ }" "再レビュー⑧：照合の結果"
# 12/10 タイムセールの需要（GPT の #81 レビュー）：キャンペーンコードを申し込みに入れる・完売は正しい拒否・時刻と期間・うちセール
try "セール：キャンペーンコードを申し込みに入れない" "    ...(d.campaignCode ? { campaignCode: d.campaignCode } : {})," "" "タイムセールの需要：セール価格"
try "セール：完売を正しい拒否にしない" "'sold_out', 'campaign_sold_out'," "'sold_out'," "タイムセールの需要：セール価格"
try "セール：開始の時刻を待たない" "const due = t && parseDbTime(t.notBefore) <= Date.now() ? t : undefined;" "const due = t;" "タイムセールの需要：時刻"
try "セール：期間を過ぎても送る" "if (d.notAfter !== undefined && Date.now() >= parseDbTime(d.notAfter)) {" "if (false) {" "タイムセールの需要：時刻"
try "セール：うちセールを数えない" "if (saleDemand.has(id) && s.kind !== 'late') {" "if (false) {" "タイムセールの需要：セール価格"
try "セール：照合の行にキャンペーンコードを書かない" "...(campaignOf.has(id) ? { campaign: campaignOf.get(id) } : {}), ...officialEntry(cfg, meta), ...sanitized," "...officialEntry(cfg, meta), ...sanitized," "タイムセールの需要：結果不明"
# 外した変異（壊しても動きが変わらない＝意味の同じ変異。12/6 に確かめた）：
#   台帳の行を、宛先に何か送る前（ホテル一覧を読む前）ではなくホテル一覧の後に照らし合わせる → ホテル一覧は読むだけ（GET）で、予約・取り消しは送らない。検査は送った予約・取り消しの数で見る（12/8）
#   照合の送り直しの印をディスクに確定させない（sync を外す）→ OS の停止・電源断のときだけ違いが出るので、検査では起こせない（12/8。コードを読んで確かめる）
#   停止の分岐の drain を消す → 抜ける前の finally が送り中の書き終わりを待つので、台帳は同じ
#   緊急停止の分岐の abort.abort() を消す → 続く drain が操作の印を読んで打ち切るので、同じ
#   一時停止の待ちで打ち切った後の return を continue にする → 次の周回ですぐ印（abort）を読んで抜けるので、印をその一瞬に run へ戻さない限り同じ（検査で決まった結果を出せない）
echo "見逃し $missed 件"
[ "$missed" = 0 ]
