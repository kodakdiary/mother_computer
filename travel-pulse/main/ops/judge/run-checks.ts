// 判定を流す（仮の入口。組4の judge.ts ができたら、そちらが ops/judge/checks/*.ts を同じ形で読む）。運営専用・運営の PC で動かす。
//   node ops/judge/run-checks.ts <チーム> [--only biz-04,biz-05] [--out <結果の JSON>]
//   node ops/judge/run-checks.ts <チーム> --restore      後片付けが残った記録（restore-pending.json）を戻す（在庫は変える直前の値へ・判定の予約は取り消す）
//   node ops/judge/run-checks.ts <チーム> --wait-stable <秒> <最大の分>   集計（worker）の未処理の数が <秒> 変わらなくなるまで待つ（ops/score-all.sh が判定の前に使う）。
//     0 になったら 0、0 でないまま <秒> 変わらないなら 5（「未処理 N 件のまま」と出す）、最大の分を過ぎた・読めないなら 3（判定はしない・何も変えない）。
//     数は HQ のダッシュボードの pipeline.pendingEvents（本部は施設を選んでも全施設の数。outbox のうち処理済みの印が無いもの）。
//     この数には DLQ に落ちたもの・処理しない種類（ignored）も入るので、変わらないだけでは「worker が止まっている」と分けられない（GPT ⑯）。
//     5 のときは呼んだ側（ops/score-all.sh）が処理のキュー（tp-<環境>-events。ops/score/evidence.sh queue）を読んで決める
// 入口とログインは ops/.out/judge/<チーム>/login.json（lib.ts の先頭の説明。git に入らない）。運営の IP から ALB 直。
// 結果は画面と ops/.out/judge/<チーム>/result-<日時>.json（--out で場所を決められる。採点の道具 ops/score-all.sh が使う）。
// SKIP には理由の種類（skipKind：ui_changed＝画面が変わった・写真は evidence／env＝環境・前提）が付く。
// 後片付けに失敗したら終了コード 4（判定の予約・在庫が残っている＝--restore で戻す）、そうでなく1つでも FAIL なら 1、SKIP（判定不能）だけなら 3。
// 同じチームの判定は1つずつ（ops/.out/judge/<チーム>/judge.lock。重ねると止まる）
// 後片付けが残っている（restore-pending.json に記録がある・この回の前の判定が戻せなかった）間は、同じものを触る判定（Check.touches が重なるもの）だけを
// 流さずに判定不能にする（X9＝12/10 決定。ほかの判定は流す）。記録は --restore で戻すと消える
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireLock, addDays, blockedBy, type Check, describeEntry, liveCtx, outDir, restoreOf, restorePending, ROOT, runCheck, type Result, SKIP_KIND_LABEL, sleep, todayJst } from './lib.ts';
import { uiAccess } from './ui.ts';

const [team, ...rest] = process.argv.slice(2);
const usage = '使い方: node ops/judge/run-checks.ts <チーム> [--only biz-04,biz-05] [--out <結果の JSON>] | <チーム> --restore | <チーム> --wait-stable <秒> <最大の分>';
if (!team || team.startsWith('--')) { console.error(usage); process.exit(2); }
const arg = (k: string) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
for (let i = 0; i < rest.length; i++) {
  const a = rest[i]!;
  if (a === '--only' || a === '--out') { i++; continue; }
  if (a === '--wait-stable') { i += 2; continue; }
  if (a !== '--restore') { console.error(`知らない引数: ${a}\n${usage}`); process.exit(2); }
}
const onlyArg = arg('--only');
const only = onlyArg !== undefined ? new Set(onlyArg.split(',').filter(Boolean)) : null;
const outArg = arg('--out');

acquireLock(outDir(team));
// 止める合図：1回目は今の判定の後片付けまで終えてから止める（すぐ抜けると在庫・判定の予約が残る。12/10 レビュー）。2回目はすぐ抜ける
// （戻す記録は restore-pending.json に残るので --restore で戻せる）。'exit' で鍵を外す
let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.error('止める合図を受けた：今の判定の後片付けを終えてから止める（すぐ止めるならもう一度）');
  });
}
const ctx = await liveCtx(team);

if (rest.includes('--wait-stable')) {
  const sec = Number(arg('--wait-stable'));
  const maxMin = Number(rest[rest.indexOf('--wait-stable') + 2]);
  if (!(sec > 0) || !(maxMin > 0)) { console.error(usage); process.exit(2); }
  const end = Date.now() + maxMin * 60_000;
  const step = Math.min(5000, sec * 1000);
  let prev: number | null = null;
  let since = Date.now();
  for (;;) {
    if (stopping) process.exit(130); // 待つだけ（何も変えていない）なのですぐ抜ける
    const t = todayJst();
    const r = await ctx.api('HQ')('GET', `/api/admin/dashboard?${new URLSearchParams({ hotel: 'TP-SHINJUKU', from: t, to: addDays(t, 1) })}`);
    const n = Number(r.body?.pipeline?.pendingEvents);
    if (r.status !== 200 || !Number.isInteger(n) || n < 0) { console.error(`集計の未処理の数を読めない（${r.status}）`); process.exit(3); }
    if (n !== prev) { prev = n; since = Date.now(); }
    if (n === 0 && Date.now() - since >= sec * 1000) { console.log(`未処理 0 件のまま ${sec} 秒変わらない`); process.exit(0); }
    // 0 でないまま変わらない：落ち着いたか（残りが DLQ など）止まっているか（worker が止まった）は、この数だけでは分けられない
    if (Date.now() - since >= sec * 1000) { console.log(`未処理 ${n} 件のまま ${sec} 秒変わらない（0 ではない）`); process.exit(5); }
    if (Date.now() > end) { console.error(`${maxMin} 分待っても落ち着かない（いま未処理 ${n} 件）`); process.exit(3); }
    await sleep(step);
  }
}

if (rest.includes('--restore')) {
  const left = restoreOf(ctx).list();
  if (left.length === 0) { console.log('戻すものは無い（restore-pending.json は空）'); process.exit(0); }
  const r = await restorePending(ctx);
  for (const d of r.done) console.log(`戻した: ${d}`);
  for (const f of r.failed) console.error(`!!! 戻せない: ${f}`);
  process.exit(r.failed.length > 0 ? 4 : 0);
}

const dir = path.join(ROOT, 'ops/judge/checks');
const checks: Check[] = [];
for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts')).sort()) {
  const m = await import(pathToFileURL(path.join(dir, f)).href) as { check?: Check };
  if (m.check && (!only || only.has(m.check.id))) checks.push(m.check);
}
if (only) for (const id of only) if (!checks.some((c) => c.id === id)) { console.error(`判定が無い: ${id}`); process.exit(2); }

// 画面の判定（組3：biz-06・07・09・12・14）が使うブラウザの入口（ui.ts。login.json の edge があれば CloudFront を通す）
// edge の形が違っても API の判定は流す（画面の判定だけ判定不能。理由は needUi が出す）
// 画面が変わって判定不能のときの写真・記録は ops/.out/judge/<チーム>/<判定>/<時刻>/（git に入らない。12/11 決定）
ctx.evidenceDir = outDir(team);
try { Object.assign(ctx, { ui: uiAccess(team) }); } catch (e) { Object.assign(ctx, { uiError: `画面の判定の入口を作れない: ${(e as Error).message}` }); console.log(`画面の判定は流さない（${(e as Error).message}）`); }
const results: Result[] = [];
for (const c of checks) {
  if (stopping) { results.push({ id: c.id, verdict: 'SKIP', skipKind: 'env', notes: ['判定不能 止める合図で流さなかった'] }); continue; }
  console.log(`--- ${c.id} ${c.title}`);
  // 前の判定の後片付けが残っていれば、同じものを触る判定は流さない（X9）
  const blocked = blockedBy(restoreOf(ctx).list(), c.touches);
  const r: Result = blocked.length > 0
    ? { id: c.id, verdict: 'SKIP', skipKind: 'env', notes: [`判定不能 依存：前の判定の後片付けが残っている（${blocked.length} 件。例 ${describeEntry(blocked[0]!)}）。node ops/judge/run-checks.ts ${team} --restore で戻してから流し直す`] }
    : await runCheck(c, ctx);
  for (const n of r.notes) console.log('    ' + n);
  console.log(`${r.verdict} ${c.id}${r.verdict === 'SKIP' && r.skipKind ? `（${SKIP_KIND_LABEL[r.skipKind]}）` : ''}`);
  results.push(r);
}
const out = path.join(ROOT, 'ops/.out/judge', team);
mkdirSync(out, { recursive: true });
const file = outArg ? path.resolve(outArg) : path.join(out, `result-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
mkdirSync(path.dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify({ team, at: new Date().toISOString(), results }, null, 2));
console.log(`記録: ${path.relative(ROOT, file)}`);
const left = results.flatMap((r) => (r.cleanup ?? []).map((c) => `${r.id}: ${c}`));
if (left.length > 0) {
  console.error(`!!! 後片付けに失敗したものが ${left.length} 件（判定の予約・在庫が残っている。node ops/judge/run-checks.ts ${team} --restore で戻す）`);
  for (const l of left) console.error('    ' + l);
}
process.exit(left.length > 0 ? 4 : results.some((r) => r.verdict === 'FAIL') ? 1 : results.some((r) => r.verdict === 'SKIP') ? 3 : 0);
