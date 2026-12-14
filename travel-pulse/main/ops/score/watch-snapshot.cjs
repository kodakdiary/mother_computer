// ops/score/evidence.sh watch-snapshot が読んだ見張りの記録（運営の S3 の <環境>/state.json・delivery.json・freeze-logins/）を
// 1環境1行（タブ区切り）にまとめる。運営専用・読むだけ。ops/contest-status.sh の既定の速い表示が使う（GPT ⑭-4）。
//   node ops/score/watch-snapshot.cjs <読んだものの置き場> <環境…>
// 出力の列：環境 記録（ok|none|err） 何分前 最後の記録（日本時間） 今の症状 届け物 凍結 NG の理由（・区切り。無ければ -）
// 今の時刻は WATCH_SNAPSHOT_NOW（ISO。試験用）で差し替えられる
'use strict';
const fs = require('fs');
const path = require('path');

const [dir, ...envs] = process.argv.slice(2);
const now = process.env.WATCH_SNAPSHOT_NOW ? Date.parse(process.env.WATCH_SNAPSHOT_NOW) : Date.now();
const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return null; } };
const rc = (f) => Number((read(f) ?? '1').trim());
const notFound = (t) => /NoSuchKey|Not Found|404|does not exist/.test(t ?? '');
const short = (t) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
const clean = (t) => String(t).replace(/[\t\r\n]/g, ' ');
const jst = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(5, 16).replace('-', '/').replace('T', ' ');
// 見張りの失敗のうち、運営が動くもの（届け物・書き込み・セールの判定の記録）。症状（slow など）はチームの様子なので NG にしない
const OPS_FAIL = /^failed:(delivery|write|verdict)/;

for (const e of envs) {
  const ng = [];
  let rec = 'ok', age = '-', last = '-', symptoms = '-', delivery = '-', freeze = '-';
  // 1. 記録（state.json。更新の時刻＝見張りが最後に動いた時刻）
  if (rc(`${e}.meta.rc`) !== 0) {
    if (notFound(read(`${e}.meta.err`))) rec = 'none';
    else { rec = 'err'; ng.push(`見張りの記録を読めない（${short(read(`${e}.meta.err`))}）`); }
  } else {
    let lm = NaN;
    try { lm = Date.parse(JSON.parse(read(`${e}.meta`)).LastModified); } catch { /* 下で */ }
    if (!Number.isFinite(lm)) { rec = 'err'; ng.push('見張りの記録の時刻を読めない'); }
    else { age = String(Math.max(0, Math.floor((now - lm) / 60000))); last = jst(lm); }
    try {
      const st = JSON.parse(read(`${e}.state`));
      const keys = Object.keys(st.active ?? {});
      symptoms = keys.length ? keys.join(',') : 'なし';
      for (const k of keys.filter((x) => OPS_FAIL.test(x))) ng.push(`見張りの失敗 ${k}（${short(st.active[k].label)}）`);
    } catch { symptoms = '?'; ng.push('見張りの記録（state.json）の中身を読めない'); }
  }
  // 2. 届け物（delivery.json。台本の行・送り手のお問い合わせの届け方）
  if (rc(`${e}.delivery.rc`) !== 0) {
    if (notFound(read(`${e}.delivery.err`))) delivery = '記録なし';
    else { delivery = '?'; ng.push(`届け物の記録を読めない（${short(read(`${e}.delivery.err`))}）`); }
  } else {
    try {
      const d = JSON.parse(read(`${e}.delivery`));
      // 台本の行（苦情・P2 のお問い合わせ・開始の便 B0 など）は全チームに届いたかを見る＝期限切れは NG。
      // 送り手のお問い合わせ（BG-。1晩の上限 約360件）・昼の口コミ（REV-・REVC-）・インフラの苦情（INF-。症状を測れた夜だけ）は
      // 数の圧力・雰囲気で、チームごとに届く数が回数制限・API の状態で変わりうる＝採点の根拠にしない（GPT ⑭-5）ので NG にせず数だけ出す
      const n = { sent: 0, wait: 0, expired: 0, skipped: 0, retry: 0 };
      const bg = { sent: 0, expired: 0 };
      const expired = [];
      for (const [id, it] of Object.entries(d.items ?? {})) {
        const done = it.s === 'sent' || it.s === 'seeded';
        if (id.startsWith('BG-')) { if (done) bg.sent++; else if (it.s === 'expired') bg.expired++; continue; }
        if (/^(REVC?|INF)-/.test(id)) continue;
        if (done) n.sent++;
        else if (it.s === 'expired') { n.expired++; expired.push(id); }
        else if (it.s === 'skipped') n.skipped++;
        else { n.wait++; if (it.err) n.retry++; }
      }
      delivery = `台本 届いた ${n.sent}・待ち ${n.wait}${n.retry ? `（うち失敗の後 ${n.retry}）` : ''}・期限切れ ${n.expired}・付けられない ${n.skipped}／送り手 届いた ${bg.sent}・送れず ${bg.expired}（上限・採点に使わない）`;
      if (n.expired) ng.push(`台本の届け物の期限切れ ${n.expired}（${expired.slice(0, 3).join('・')}${expired.length > 3 ? '…' : ''}）`);
    } catch { delivery = '?'; ng.push('届け物の記録（delivery.json）の中身を読めない'); }
  }
  // 3. 締め切り後のログインの凍結（freeze-logins/<始まり>.json。始まりの時刻の名前で並べて最後）
  if (rc(`${e}.freeze.rc`) !== 0) { freeze = '?'; ng.push(`凍結の記録を読めない（${short(read(`${e}.freeze.err`))}）`); }
  else {
    let files = [];
    try { files = fs.readdirSync(path.join(dir, `${e}-freeze`)).filter((f) => f.endsWith('.json')).sort(); } catch { /* 無い */ }
    if (!files.length) freeze = 'まだ';
    else {
      try {
        const f = JSON.parse(fs.readFileSync(path.join(dir, `${e}-freeze`, files.at(-1)), 'utf8'));
        const users = new Set((f.actions ?? []).map((a) => a.user));
        freeze = `止めた ${users.size} 人（${files.at(-1).replace(/\.json$/, '')}）${f.lastError ? '・失敗あり' : ''}`;
        if (f.lastError) ng.push(`凍結の失敗（${short(f.lastError)}）`);
      } catch { freeze = '?'; ng.push('凍結の記録の中身を読めない'); }
    }
  }
  console.log([e, rec, age, last, symptoms, delivery, freeze, ng.length ? ng.join('・') : '-'].map(clean).join('\t'));
}
