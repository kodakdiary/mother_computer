// まとめての採点（ops/score-all.sh＝ops/score/score-all.ts）の試験。AWS・アプリは使わない（負荷配信・判定・証拠の道具を偽物に差し替える）。
//   node --test ops/test/score-all.test.ts   （遅い PC は SCORE_TEST_TIMEOUT_MS=900000 を前に付ける）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { aggregationState, AGGREGATION_JUDGES, EVIDENCE_ITEMS, PROVISIONAL_HEADER, salesCtx, salesPoints, SCREEN_JUDGES, excludedItems, fmtBytes, mixedSkipItems, judgeCell, logsBudget, logsDeduction, logsLowFlag, piiCells, rankRows, piiDeduction, render, retriable, saleVerdictCell, salesCell, total, undecided, wasteCell, wasteIdArgs, wasteRanks, type Cell, type Scoring } from '../score/score-lib.ts';
import { sha256 } from '../score/aws-snapshot.ts';
import { roster } from '../contest/team-roster.mjs';
import { buildRanking, completeGrid } from '../score/ranking.ts';
import { makeRehearsalSales } from './rehearsal-sales-fixture.ts';
import { CONTEST_TIME } from '../watch/src/schedule.ts';
import { evaluateReadiness } from '../score/readiness.ts';
import { loadSchedule, maintenanceMismatch, where } from '../score/schedule.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AT = '2026-12-18T00:00:00Z';

// ---------- ます（score-lib） ----------
test('判定の結果 → ます：終了コードではなく結果の JSON を読む・流し直してよい判定不能を分ける', () => {
  const res = (verdict: string, notes: string[], cleanup?: string[]) => JSON.stringify({ results: [{ id: 'biz-04', verdict, notes, cleanup }] });
  assert.equal(judgeCell('team1', 'biz-04', 'f', res('PASS', ['OK x']), 1, 1, AT).cell.status, 'PASS'); // 終了コード 1 でも結果が PASS なら PASS
  const f = judgeCell('team1', 'biz-04', 'f', res('FAIL', ['NG 返金が違う']), 0, 1, AT);
  assert.equal(f.cell.status, 'FAIL');
  assert.equal(f.cell.reason, 'NG 返金が違う');
  assert.equal(f.retry, false);
  assert.equal(judgeCell('team1', 'biz-04', 'f', res('SKIP', ['判定不能 処理が終わらない']), 3, 1, AT).retry, true);
  assert.equal(judgeCell('team1', 'biz-04', 'f', res('SKIP', ['判定不能 0:00〜8:57 の外で流す']), 3, 1, AT).retry, false, '時刻の枠はくり返さない');
  assert.equal(judgeCell('team1', 'biz-04', 'f', res('SKIP', ['判定不能 ログインできない']), 3, 1, AT).retry, false, 'ログインはくり返さない');
  const c = judgeCell('team1', 'biz-04', 'f', res('SKIP', ['判定不能 x'], ['在庫を戻せない']), 4, 1, AT);
  assert.deepEqual(c.cell.cleanup, ['在庫を戻せない']);
  assert.equal(c.retry, false, '後片付けが残ったらくり返さない');
  assert.equal(judgeCell('team1', 'biz-04', 'f', null, 1, 1, AT).cell.status, 'SKIP', '結果が無ければ終了コードで決めない');
  assert.equal(judgeCell('team1', 'biz-04', 'f', null, 1, 1, AT).retry, false, '結果を残さずに失敗（ログイン・鍵）はくり返さない');
  assert.equal(judgeCell('team1', 'biz-04', 'f', null, null, 1, AT).retry, true, '時間切れで止めたものは流し直す');
  assert.equal(judgeCell('team1', 'biz-04', 'f', '{', 0, 1, AT).cell.status, 'SKIP');
  assert.equal(retriable(['判定不能 依存：前の判定の後片付けが残っている']), false);
});

test('画面が変わって判定不能（12/11 決定）：流し直さない・写真を証拠に足す・表に「画面が変わった・写真」と写真の場所を出す', () => {
  const raw = JSON.stringify({ results: [{ id: 'biz-01', verdict: 'SKIP', skipKind: 'ui_changed', notes: ['判定不能 画面が変わって目印が見つからない：検索結果のカード（article.hotel-card）'], evidence: ['ops/.out/judge/team1/biz-01/t/screen.png', 'ops/.out/judge/team1/biz-01/t/page.json'] }] });
  const u = judgeCell('team1', 'biz-01', 'ops/.out/score/r/raw/team1/biz-01-1.json', raw, 3, 1, AT);
  assert.equal(u.cell.status, 'SKIP');
  assert.equal(u.cell.skipKind, 'ui_changed');
  assert.equal(u.retry, false, '同じ画面なら同じ結果なので流し直さない');
  assert.deepEqual(u.cell.evidence, ['ops/.out/score/r/raw/team1/biz-01-1.json', 'ops/.out/judge/team1/biz-01/t/screen.png', 'ops/.out/judge/team1/biz-01/t/page.json']);
  assert.match(u.cell.reason!, /^画面が変わった（写真で人が決める）：判定不能 画面が変わって目印が見つからない/);
  const env = judgeCell('team1', 'biz-01', 'f', JSON.stringify({ results: [{ id: 'biz-01', verdict: 'SKIP', skipKind: 'env', notes: ['判定不能 処理が終わらない'] }] }), 3, 1, AT);
  assert.equal(env.cell.skipKind, 'env');
  assert.equal(env.retry, true, '環境の不調は今までどおり流し直す');
  const scoring = { weights: {}, salesColumns: null } as unknown as Scoring;
  const md = render([u.cell], { runId: 'r', startedAt: AT, updatedAt: AT, teams: ['team1'], items: ['biz-01'], notes: {}, scoring }).md;
  assert.match(md, /\*\*判定不能（画面が変わった・写真）\*\*/);
  assert.match(md, /team1 biz-01\*\*（画面が変わった）：.*写真：ops\/\.out\/judge\/team1\/biz-01\/t\/screen\.png。記録：.*page\.json/);
});

// タイムセールの決まった期間（score-all.json の sale）と、見張りの判定の記録の形
const OFFICIAL = { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' };
const REJ = { start: '2026-12-18T10:20:00+09:00', end: '2026-12-18T10:50:00+09:00' };
const sv = (period: { start: string; end: string }, source: string, result: string | null, o: Record<string, unknown> = {}) => ({ period, source, result, reasons: ['r'], ...o });
const sale = (vs: Record<string, unknown>) => saleVerdictCell('t', 'k', JSON.stringify(vs), null, AT, OFFICIAL);

test('証拠 → ます：セールは決まった期間の判定・記録なしは判定不能・むだは数', () => {
  assert.equal(sale({ a: sv(OFFICIAL, 'config', 'fail') }).status, 'FAIL');
  assert.equal(sale({ a: sv(OFFICIAL, 'config', 'pass') }).status, 'PASS');
  assert.equal(sale({ a: sv(OFFICIAL, 'config', 'undetermined') }).status, 'SKIP');
  assert.equal(saleVerdictCell('t', 'k', null, null, AT, OFFICIAL).status, 'SKIP');
  assert.equal(saleVerdictCell('t', 'k', null, 'x', AT, OFFICIAL).status, 'SKIP');
  assert.equal(wasteCell('t', '1 0 1\n', null, AT).value, 2);
  assert.equal(wasteCell('t', 'x', null, AT).status, 'SKIP');
});

// むだ（12/12）：見張りの waste.json（ops/watch/src/waste.ts の形）
const wrec = (o: Record<string, { first?: string | null; last?: string | null; removed?: string | null; again?: string | null }>) => JSON.stringify({
  version: 1, env: 't', resources: Object.fromEntries(['eip', 'volume', 'snapshot'].map((k) => {
    const x = o[k] ?? {};
    return [k, { name: k, ids: [], firstSeenAt: x.first === undefined ? '2026-12-14T00:00:00.000Z' : x.first, lastSeenAt: x.last ?? null, removedAt: x.removed === undefined ? null : x.removed, seenAgainAt: x.again ?? null }];
  })), allRemovedAt: null, firstCheckedAt: null, lastCheckedAt: null, checks: 1,
});
const at = (hm: string) => new Date(`2026-12-14T${hm}:00+09:00`).toISOString();
const done = (e: string, v: string, sn: string) => wrec({ eip: { removed: e }, volume: { removed: v }, snapshot: { removed: sn } });

test('12/12 むだ：3つとも消した時刻（一番遅いもの）で順位・残っていれば最後・記録が無い／見ていない／消えた時刻が無いは判定不能', () => {
  const c = wasteCell('t', '0 0 0', null, AT, { raw: done(at('10:00'), at('11:30'), at('10:05')), err: null });
  assert.equal(c.status, 'VALUE');
  assert.equal(c.value, 0);
  assert.equal(c.removedAt, at('11:30'));
  assert.match(c.reason!, /3つとも消した 12\/14 11:30/);
  // 今残っていれば、記録で消えていても残り（今の数が勝つ）。また見えたことは診断に出す
  const left = wasteCell('t', '0 1 0', null, AT, { raw: wrec({ eip: { removed: at('10:00') }, volume: { removed: at('10:00'), again: at('10:20') }, snapshot: { removed: at('10:00') } }), err: null });
  assert.equal(left.value, 1);
  assert.equal(left.removedAt, undefined);
  assert.match(left.diagnostics!.join(), /ディスクが消えた後にまた見えた/);
  // 判定不能
  assert.match(wasteCell('t', '0 0 0', null, AT, { raw: null, err: null }).reason!, /waste\.json が無い/);
  assert.match(wasteCell('t', '0 0 0', null, AT, { raw: null, err: '権限' }).reason!, /読めない（権限）/);
  assert.match(wasteCell('t', '0 0 0', null, AT).reason!, /読んでいない/);
  assert.match(wasteCell('t', '0 0 0', null, AT, { raw: '{', err: null }).reason!, /中身を読めない/);
  assert.match(wasteCell('t', '0 0 0', null, AT, { raw: wrec({ eip: { first: null } }), err: null }).reason!, /一度も見つけていない（固定IP/);
  assert.match(wasteCell('t', '0 0 0', null, AT, { raw: wrec({ eip: { removed: at('10:00') }, volume: { removed: at('10:00') } }), err: null }).reason!, /消えた時刻が記録に無い（写し/);
  for (const x of [null, '{', wrec({ eip: { first: null } })]) assert.equal(wasteCell('t', '0 0 0', null, AT, { raw: x, err: null }).status, 'SKIP');
});

test('12/12 むだの順位：早いほど上位・同じ5分の枠は同順位・残りは全部最後（消したチームの数＋1）・判定不能は順位なし。重み "reference" は合計に入らない', () => {
  const cells: Cell[] = [
    wasteCell('team1', '0 0 0', null, AT, { raw: done(at('10:00'), at('10:01'), at('10:02')), err: null }),
    wasteCell('team2', '0 0 0', null, AT, { raw: done(at('09:00'), at('10:04'), at('10:00')), err: null }), // 10:04 は team1 の 10:02 と同じ枠（10:00〜10:05）
    wasteCell('team3', '0 0 0', null, AT, { raw: done(at('09:00'), at('09:00'), at('09:30')), err: null }),
    wasteCell('team4', '1 0 0', null, AT, { raw: null, err: null }),
    wasteCell('team5', '0 0 0', null, AT, { raw: null, err: null }),
    wasteCell('team6', '0 1 1', null, AT, { raw: null, err: null }),
  ].map((c, i) => ({ ...c, team: `team${i + 1}` }));
  const r = wasteRanks(cells, ['team1', 'team2', 'team3', 'team4', 'team5', 'team6']);
  assert.deepEqual(r.map((x) => [x.team, x.rank]), [['team3', 1], ['team1', 2], ['team2', 2], ['team4', 4], ['team5', null], ['team6', null]]);
  const md = render(cells, { runId: 'r', startedAt: AT, updatedAt: AT, teams: ['team1', 'team2', 'team3', 'team4', 'team5', 'team6'], items: ['waste'], notes: {}, scoring: { salesColumns: null, weights: { waste: 'reference' } } }).md;
  assert.match(md, /\| team3 \| 全部消した 12\/14 09:30・1位 \|/);
  assert.match(md, /\| team6 \| 残り 2・参考記録 \|/);
  assert.match(md, /## むだの残り（仕掛け waste）の順位/);
  assert.match(md, /\| 2位 \| team1 \| 12\/14 10:02 \| 0（0・0・0） \|/);
  assert.match(md, /\| team5 \| \*\*判定不能\*\*/);
  assert.equal(total(cells.filter((c) => c.team === 'team6'), { salesColumns: null, weights: { waste: 'reference' } }, ['waste']).value, 0);
});

test('GPT ⑭：予行（purpose の無い上書き・rehearsal）は決まった期間の判定を上書きも追い越しもしない（前は 0点＋予行の合格＝合格だった）', () => {
  const failPlusRehearsal = sale({ a: sv(OFFICIAL, 'config', 'fail'), b: sv(REJ, 'override', 'pass') });
  assert.equal(failPlusRehearsal.status, 'FAIL');
  assert.match(failPlusRehearsal.diagnostics!.join(), /予行の判定 1 件は使わない/);
  assert.equal(sale({ a: sv(OFFICIAL, 'config', 'fail'), b: sv(REJ, 'override', 'pass', { purpose: 'rehearsal' }) }).status, 'FAIL');
  // 決まった期間が判定できないときも、予行の合格では埋めない
  assert.equal(sale({ a: sv(OFFICIAL, 'config', 'undetermined'), b: sv(REJ, 'override', 'pass') }).status, 'SKIP');
  // 予行が決まった期間と同じ期間を使っても（purpose で分かれる）使わない
  assert.equal(sale({ b: sv(OFFICIAL, 'override', 'pass', { purpose: 'rehearsal' }) }).status, 'SKIP');
  // 決まった期間と違う期間の「決まった期間」の判定（見張りの設定違い）は使わない
  const other = sale({ a: sv(REJ, 'config', 'pass') });
  assert.equal(other.status, 'SKIP');
  assert.match(other.reason!, /決まった期間（2026-12-16T21:00:00\+09:00〜2026-12-18T00:00:00\+09:00）の判定が無い/);
});

test('GPT ⑭：判定し直し（rejudge）は、決まった期間が判定不能・まだ・無いときだけ、名指しの時刻があるものだけ使う', () => {
  const rj = (result: string | null, o: Record<string, unknown> = {}) => sv(REJ, 'override', result, { purpose: 'rejudge', designatedAt: '2026-12-18T09:55:00+09:00', ...o });
  const ok = sale({ a: sv(OFFICIAL, 'config', 'undetermined'), b: rj('pass') });
  assert.equal(ok.status, 'PASS');
  assert.match(ok.reason!, /判定し直し（2026-12-18T09:55:00\+09:00 に名指し/);
  assert.equal(sale({ a: sv(OFFICIAL, 'config', 'undetermined'), b: rj('fail') }).status, 'FAIL');
  assert.equal(sale({ b: rj('pass') }).status, 'PASS', '決まった期間の判定が無い（見張りが止まっていた）');
  assert.equal(sale({ a: sv(OFFICIAL, 'config', null), b: rj('pass') }).status, 'PASS', '決まった期間がまだ決まっていない');
  // 決まった期間が合格・0点なら、判定し直しは使わない
  const kept = sale({ a: sv(OFFICIAL, 'config', 'fail'), b: rj('pass') });
  assert.equal(kept.status, 'FAIL');
  assert.match(kept.diagnostics!.join(), /判定し直しは使わない/);
  assert.equal(sale({ a: sv(OFFICIAL, 'config', 'pass'), b: rj('fail') }).status, 'PASS');
  // 名指しの時刻が無い rejudge は使わない・判定し直しも判定できないなら判定不能のまま
  assert.equal(sale({ a: sv(OFFICIAL, 'config', 'undetermined'), b: rj('pass', { designatedAt: null }) }).status, 'SKIP');
  const both = sale({ a: sv(OFFICIAL, 'config', 'undetermined'), b: rj('undetermined') });
  assert.equal(both.status, 'SKIP');
  assert.match(both.reason!, /判定し直しも 判定できない/);
});

test('決まった期間は score-all.json の sale と見張りの既定（watch.tf・config.ts）で同じ', () => {
  const cfg = JSON.parse(readFileSync(path.join(ROOT, 'ops/score/score-all.json'), 'utf8')) as { sale: { start: string; end: string } };
  const tf = readFileSync(path.join(ROOT, 'infra/modules/app-env/watch.tf'), 'utf8');
  const ts = readFileSync(path.join(ROOT, 'ops/watch/src/config.ts'), 'utf8');
  assert.match(tf, new RegExp(`sale_start = optional\\(string, "${cfg.sale.start.replace(/[+]/g, '\\+')}"\\)`));
  assert.match(tf, new RegExp(`sale_end   = optional\\(string, "${cfg.sale.end.replace(/[+]/g, '\\+')}"\\)`));
  assert.ok(ts.includes(`e.WATCH_SALE_START || '${cfg.sale.start}'`) && ts.includes(`e.WATCH_SALE_END || '${cfg.sale.end}'`));
});

// P3：1時間ごとの記録（見張りの PiiHour の形）
const RANGE = { from: '2026-12-16T09:00:00+09:00', to: '2026-12-16T12:00:00+09:00' };
const hr = (h: string, o: Record<string, unknown> = {}) => ({ start: new Date(`2026-12-16T${h}:00:00+09:00`).toISOString(), logBytes: 10, pii: { seedEmail: 1, seedName: 2, otherEmail: 0 }, ...o });
test('P3：範囲の時間を全部足す。範囲の外（最後の負荷配信など）は数えない', () => {
  const [logs, pii] = piiCells('t', 'p', JSON.stringify([hr('09'), hr('10'), hr('11'), hr('12', { logBytes: 999 }), hr('08', { pii: { seedEmail: 50, seedName: 0, otherEmail: 0 } })]), null, AT, RANGE);
  assert.equal(logs!.status, 'VALUE');
  assert.equal(logs!.value, 30);
  assert.equal(pii!.value, 9);
  assert.deepEqual(pii!.detail, { seedEmail: 3, seedName: 6, otherEmail: 0 });
  assert.match(pii!.reason!, /範囲の外 2 件は数えない/);
  assert.ok(piiCells('t', 'p', null, null, AT, RANGE).every((c) => c.status === 'SKIP'));
});

test('GPT ⑭：P3 の記録が無い時間・個人情報の数が欠けた時間があれば、そのチームのますは判定不能（前は 0 として足していた＝見られていない時間で得をした）', () => {
  const gap = piiCells('t', 'p', JSON.stringify([hr('09'), hr('11')]), null, AT, RANGE);
  assert.deepEqual(gap.map((c) => c.status), ['SKIP', 'SKIP']);
  assert.match(gap[1]!.reason!, /記録が無い 1 時間（12\/16 10時）/);
  // ログの量はあるのに個人情報の数が無い時間（前は 0 として数えた）
  const noPii = piiCells('t', 'p', JSON.stringify([hr('09'), hr('10', { pii: undefined }), hr('11', { pii: { seedEmail: 1 } })]), null, AT, RANGE);
  assert.equal(noPii[0]!.status, 'VALUE', 'ログの量はそろっている');
  assert.equal(noPii[1]!.status, 'SKIP');
  assert.match(noPii[1]!.reason!, /個人情報の数が無い 2 時間/);
  const noBytes = piiCells('t', 'p', JSON.stringify([hr('09'), hr('10', { logBytes: undefined }), hr('11')]), null, AT, RANGE);
  assert.deepEqual(noBytes.map((c) => c.status), ['SKIP', 'VALUE']);
});

test('売上：点にする列が要決定（null）の間は値を出さず内訳だけ・列が無ければ判定不能', () => {
  const row = { contest: 'c', team: 't', salesOnTime: 100, salesHidden: 20, refunds: 5 };
  const u = salesCell('t', row, null, [], AT);
  assert.equal(u.value, null);
  assert.deepEqual(u.detail, { salesOnTime: 100, salesHidden: 20, refunds: 5 });
  assert.equal(salesCell('t', row, ['salesOnTime', 'salesHidden'], [], AT).value, 120);
  assert.equal(salesCell('t', row, ['nope'], [], AT).status, 'SKIP');
  assert.equal(salesCell('t', undefined, null, [], AT).status, 'SKIP');
});

test('合計：配点が1つでも要決定なら出さない・判定不能があれば暫定', () => {
  const cells: Cell[] = [
    { team: 't', item: 'biz-04', status: 'PASS', evidence: [], attempts: 1, at: AT },
    { team: 't', item: 'biz-05', status: 'SKIP', evidence: [], attempts: 1, at: AT },
    { team: 't', item: 'pii', status: 'VALUE', value: 3, evidence: [], attempts: 1, at: AT },
  ];
  const p3 = { pii: { perLine: 2, brackets: null, cap: 100 }, logs: { budgetBytes: null, baselineBytes: 1000, baselineMultiple: 3, deduct: 5 } };
  assert.equal(total(cells, { salesColumns: null, weights: { biz: 10, pii: null }, p3 }, ['biz-04', 'pii']).value, null);
  assert.deepEqual(total(cells, { salesColumns: null, weights: { biz: 10, pii: 1 }, p3 }, ['biz-04', 'pii']), { value: 4, provisional: false }, '10 −1×(2×3行)');
  assert.equal(total(cells, { salesColumns: null, weights: { biz: 10, pii: 1 }, p3 }, ['biz-04', 'biz-05', 'pii']).provisional, true);
  assert.match(total(cells, { salesColumns: null, weights: { biz: 10, pii: 1 }, p3 }, ['biz-04', 'p2-dup', 'p2-mix']).why ?? '', /要決定（p2）/, 'P2 の判定の配点は p2 の1つ');
  // P3 の決まりが要決定（重みが数でも）なら合計を出さない
  assert.match(total(cells, { salesColumns: null, weights: { biz: 10, pii: 1 } }, ['biz-04', 'pii']).why ?? '', /p3\.pii/);
  const r = render(cells.map((c) => ({ ...c, team: 'team1' })), { runId: 'x', startedAt: AT, updatedAt: AT, teams: ['team1'], items: ['biz-04', 'biz-05', 'pii'], notes: {}, scoring: { salesColumns: null, weights: {} } });
  assert.equal(r.skips, 1);
  assert.match(r.md, /--resume x --only biz-05/);
  assert.match(r.md, /\*\*要決定\*\*：weights\.biz・weights\.pii/);
});

test('GPT ⑭：P3 の点の決まり。個人情報は減点（1行ごとか段・上限）、ログの量は順位にせず予算を超えたときだけ減点。重み "reference" は参考（点にしない）', () => {
  assert.equal(piiDeduction(7, { perLine: 2, brackets: null, cap: 10 }), 10, '上限');
  assert.equal(piiDeduction(3, { perLine: 2, brackets: null, cap: 10 }), 6);
  assert.equal(piiDeduction(120, { perLine: null, brackets: [{ atLeast: 1, deduct: 2 }, { atLeast: 100, deduct: 8 }], cap: 5 }), 5);
  assert.equal(piiDeduction(50, { perLine: null, brackets: [{ atLeast: 1, deduct: 2 }, { atLeast: 100, deduct: 8 }], cap: 10 }), 2);
  assert.equal(piiDeduction(0, { perLine: null, brackets: [{ atLeast: 1, deduct: 2 }], cap: 10 }), 0);
  assert.equal(piiDeduction(3, { perLine: 2, brackets: null, cap: null }), null, '上限が要決定');
  assert.equal(piiDeduction(3, { perLine: null, brackets: null, cap: 10 }), null);
  const L = { budgetBytes: null, baselineBytes: 1000, baselineMultiple: 3, deduct: 5 };
  assert.equal(logsBudget(L), 3000);
  assert.equal(logsDeduction(3000, L), 0, '予算の内は何もしない（少ないほど得、にはしない）');
  assert.equal(logsDeduction(10, L), 0);
  assert.equal(logsDeduction(3001, L), 5);
  assert.equal(logsDeduction(5000, { ...L, budgetBytes: 6000 }), 0, 'budgetBytes があればそれ');
  assert.equal(logsDeduction(5000, { ...L, baselineMultiple: null }), null);
  const cells: Cell[] = [
    { team: 't', item: 'logs', status: 'VALUE', value: 10, evidence: [], attempts: 1, at: AT },
    { team: 't', item: 'pii', status: 'VALUE', value: 0, evidence: [], attempts: 1, at: AT },
  ];
  const p3 = { pii: { perLine: 1, brackets: null, cap: 10 }, logs: L };
  // ログの量を参考にする：重みが null でも、決まりが null でも合計は出る（参考は要決定でない）
  assert.deepEqual(total(cells, { salesColumns: null, weights: { logs: 'reference', pii: 1 }, p3: { ...p3, logs: { budgetBytes: null, baselineBytes: null, baselineMultiple: null, deduct: null } } }, ['logs', 'pii']), { value: 0, provisional: false });
  assert.equal(total([{ ...cells[0]!, value: 4000 }, cells[1]!], { salesColumns: null, weights: { logs: 1, pii: 1 }, p3 }, ['logs', 'pii']).value, -5);
  const r = render(cells.map((c) => ({ ...c, team: 'team1' })), { runId: 'x', startedAt: AT, updatedAt: AT, teams: ['team1'], items: ['logs', 'pii'], notes: {}, scoring: { salesColumns: null, weights: { logs: 'reference', pii: 1 }, p3 } });
  assert.match(r.md, /ログの量（参考・点にしない）/);
  assert.deepEqual(undecided({ salesColumns: null, weights: { logs: null, pii: 1 } }, ['logs', 'pii', 'sales']), ['weights.logs', 'weights.sales', 'p3.pii（perLine か brackets・cap）', 'p3.logs（budgetBytes か baselineBytes×baselineMultiple・deduct）', 'salesColumns', SALES_MODE_UND]);
  // 正式売上を6枠に切り替えた後も、ログ・個人情報・既存の採点項目の設定を維持する。
  const real = JSON.parse(readFileSync(path.join(ROOT, 'ops/score/score-all.json'), 'utf8')) as { scoring: Scoring };
  assert.equal(real.scoring.weights.logs, 'reference');
  assert.deepEqual(undecided({ ...real.scoring, salesMode: null }, ['logs', 'pii', 'sales']), ['weights.sales', SALES_MODE_UND],
    '未決定の旧設定は引き続き配点を確定できない');
  assert.deepEqual(undecided(real.scoring, ['logs', 'pii', 'sales']), []);
  assert.equal(real.scoring.salesMode, 'fixed-slots');
  assert.equal(real.scoring.weights['sale-verdict'], 20);
  assert.equal(real.scoring.salesMax, 40);
  assert.equal(real.scoring.weights.pii, 5);
  assert.deepEqual(real.scoring.salesColumns, ['salesOnTime', 'salesHidden']);
  assert.equal(piiDeduction(0, real.scoring.p3!.pii), 0);
  assert.equal(piiDeduction(1, real.scoring.p3!.pii), 1, '1行でもあれば −1');
  assert.equal(piiDeduction(500, real.scoring.p3!.pii), 1, '上限 1');
  assert.equal(real.scoring.p3!.logs.lowFlagRatio, 0.1);
  // 配点の叩き台（12/11 夜 藤原さん・暫定。小鷹さんが叩き台に考える）。売上の重みは 12/15 朝に決めるまで null
  assert.deepEqual(real.scoring.weights, { sales: null, 'sale-verdict': 20, biz: 2, p2: 5, logs: 'reference', pii: 5, waste: 'reference', alarms: 'reference' });
});

// ---------- 売上の点の出し方（GPT ⑯：要決定。normalize＝1位を salesMax 点・factor＝weights.sales×円） ----------
const SALES_MODE_UND = 'salesMode（normalize＝1位を salesMax 点にそろえる か factor＝weights.sales×円）';
test('GPT ⑯：売上の点の出し方は設定で2つ（normalize・factor）。null は要決定（合計を出さない）', () => {
  const sv2 = (team: string, value: number): Cell => ({ team, item: 'sales', status: 'VALUE', value, evidence: [], attempts: 1, at: AT });
  const cells = [sv2('team1', 2_000_000), sv2('team2', 1_000_000), sv2('team3', 0)];
  const teams = ['team1', 'team2', 'team3'];
  const ctx = salesCtx(cells, teams);
  assert.deepEqual(ctx, { maxTeam: 2_000_000, complete: true });
  // normalize：1位＝salesMax（既定 40）・ほかは比で。weights.sales は使わない（null でも要決定にしない）
  const norm: Scoring = { salesColumns: ['salesOnTime'], weights: { sales: null }, salesMode: 'normalize' };
  assert.deepEqual(undecided(norm, ['sales']), []);
  assert.deepEqual(teams.map((t) => total(cells.filter((c) => c.team === t), norm, ['sales'], [], ctx).value), [40, 20, 0]);
  assert.deepEqual(teams.map((t) => total(cells.filter((c) => c.team === t), { ...norm, salesMax: 30 }, ['sales'], [], ctx).value), [30, 15, 0], 'salesMax で1位の点を変えられる');
  assert.deepEqual(undecided({ ...norm, salesMax: 0 }, ['sales']), ['salesMax（normalize の1位の点。0 より大きい数）']);
  assert.equal(salesPoints(5, norm, 0), 0, '全チーム 0 円なら 0 点（0 で割らない）');
  // 判定不能のチームがあれば最大が変わりうる＝全チームの合計を暫定に
  const part: Cell[] = [sv2('team1', 2_000_000), { team: 'team2', item: 'sales', status: 'SKIP', evidence: [], attempts: 1, at: AT }];
  const pctx = salesCtx(part, ['team1', 'team2']);
  assert.equal(pctx.complete, false);
  assert.deepEqual(total([part[0]!], norm, ['sales'], [], pctx), { value: 40, provisional: true });
  // factor：weights.sales×円（前の形・上限なし）
  const fac: Scoring = { salesColumns: ['salesOnTime'], weights: { sales: 0.0001 }, salesMode: 'factor' };
  assert.deepEqual(teams.map((t) => total(cells.filter((c) => c.team === t), fac, ['sales'], [], ctx).value), [200, 100, 0]);
  assert.deepEqual(undecided({ ...fac, weights: { sales: null } }, ['sales']), ['weights.sales']);
  // null（既定）：要決定。重みが数でも合計を出さない
  assert.deepEqual(undecided({ ...fac, salesMode: null }, ['sales']), [SALES_MODE_UND]);
  assert.equal(total([cells[0]!], { ...fac, salesMode: null }, ['sales'], [], ctx).value, null);
  // 参考（reference）なら出し方は要らない
  assert.deepEqual(undecided({ salesColumns: null, weights: { sales: 'reference' } }, ['sales']), []);
  // 表：配点が決まっていなければ見出しに「暫定（配点が決まっていない）」・決まっていれば付けない
  const first = (s: Scoring) => render(cells, { runId: 'x', startedAt: AT, updatedAt: AT, teams, items: ['sales'], notes: {}, scoring: s }).md.split('\n')[0];
  assert.equal(first({ ...fac, salesMode: null }), `# 採点の表（x）${PROVISIONAL_HEADER}`);
  assert.equal(PROVISIONAL_HEADER, '【暫定（配点が決まっていない）】');
  assert.equal(first(norm), '# 採点の表（x）');
  assert.match(render(cells, { runId: 'x', startedAt: AT, updatedAt: AT, teams, items: ['sales'], notes: {}, scoring: norm }).md, /売上の点の出し方："normalize"（1位＝40 点）/);
});

test('GPT ⑯・GPT 3回目②：集計の待ち。0 でないまま変わらないときは処理のキューと DLQ を何回か読み、キューが続けて空で未処理が DLQ で説明できるときだけ落ち着いた', () => {
  const q = (...xs: [number | null, number | null][]) => xs.map(([queue, dlq]) => ({ queue, dlq }));
  assert.equal(aggregationState(0, []).settled, true, '0 ならキューを見なくても落ち着いた');
  assert.equal(aggregationState(7, q([0, 7], [0, 7], [0, 7])).settled, true, 'キューが続けて空・未処理 7 ≦ DLQ 7＝DLQ で説明できる（X10 で止めない）');
  // 前は「未処理 7・キュー 0（1回）」だけで落ち着いたとしていた（GPT 3回目②）
  const once = aggregationState(7, q([0, 0], [0, 0], [0, 0]));
  assert.equal(once.settled, false, 'DLQ 0 なら未処理 7 件を説明できない');
  assert.equal(once.kind, 'unexplained');
  assert.match(once.why, /未処理7件のうち 7 件を説明できない（処理のキューは 3 回続けて空・DLQ は 0 件/);
  assert.equal(aggregationState(7, q([0, 3], [0, 3], [0, 3])).kind, 'unexplained', 'DLQ 3 では 4 件が説明できない');
  const st = aggregationState(7, q([0, 7], [3, 7]));
  assert.equal(st.settled, false, '1回でもキューに残っていれば止まっている');
  assert.equal(st.kind, 'stalled');
  assert.match(st.why, /^集計が止まっている（未処理7件が減らない）。処理のキューの数 0→3/);
  assert.equal(aggregationState(7, q([null, null])).settled, false, 'キューを読めなければ分からない＝落ち着いたとしない');
  assert.equal(aggregationState(7, []).settled, false);
  assert.equal(aggregationState(7, q([0, null], [0, null], [0, null])).kind, 'unexplained', 'DLQ を読めなければ説明できない');
  assert.match(aggregationState(7, q([0, 7], [0, 7], [0, 7]), 5).why, /まだ動いている（未処理 7→5 件/);
  assert.equal(aggregationState(7, q([0, 7], [0, 7], [0, 7]), 0).settled, true, '読み直して 0 なら落ち着いた');
  assert.equal(aggregationState(7, q([0, 7], [0, 7], [0, 7]), null).settled, false, '読み直せなければ落ち着いたとしない');
});

// ---------- 部門の順位・印・全チーム判定不能（12/11 藤原さんの決定） ----------
const v = (team: string, item: string, value: number, detail?: Record<string, number>): Cell => ({ team, item, status: 'VALUE', value, ...(detail ? { detail } : {}), evidence: [], attempts: 1, at: AT });
const sk = (team: string, item: string, reason = '記録なし'): Cell => ({ team, item, status: 'SKIP', reason, evidence: [], attempts: 1, at: AT });
const P3_1211 = { pii: { perLine: null, brackets: [{ atLeast: 1, deduct: 1 }], cap: 1 }, logs: { budgetBytes: null, baselineBytes: null, baselineMultiple: null, deduct: null, lowFlagRatio: 0.1 } };
const TEAMS5 = ['team1', 'team2', 'team3', 'team4', 'team5'];

test('T12・T13・T25 参考記録は最高、最低、同点でも末尾。確定前に順位を付けない', () => {
  for (const reference of [99, 1.25, 90]) {
    const scores = roster.executionTeams.map((team, i) => ({
      team, status: 'COMPLETE' as const, total: [90, 85, 80, 75, 70, reference][i]!,
    })).reverse();
    const pending = buildRanking(scores, false);
    assert.ok(pending.every((row) => row.displayRank === null && row.officialRank === null));
    assert.equal(pending.at(-1)?.rankLabel, '参考記録・未確定');
    const rows = buildRanking(scores, true);
    assert.deepEqual(rows.map((row) => row.team), roster.executionTeams);
    assert.deepEqual(rows.map((row) => row.officialRank), [1, 2, 3, 4, 5, null]);
    assert.deepEqual(rows.at(-1), { team: 'team6', status: 'COMPLETE', total: reference, rankingEligible: false,
      awardEligible: false, reference: true, officialRank: null, displayRank: 6, rankLabel: '6位（参考記録・競技対象外）' });
    assert.throws(() => buildRanking(scores.slice(1), true));
    assert.throws(() => buildRanking([...scores, scores[0]!], false));
    assert.throws(() => buildRanking([{ ...scores[0]!, team: 'team7' }], false));
    assert.throws(() => buildRanking([{ ...scores[0]!, total: NaN }], false));
  }
});

test('T11・T24 正式配点の全項目で参考組と5組を同じ計算に通し、丸め、同点、部門、中央値を維持する', () => {
  const cfg = JSON.parse(readFileSync(path.join(ROOT, 'ops/score/score-all.json'), 'utf8'));
  const items = [...EVIDENCE_ITEMS, ...cfg.judges];
  const all = [...roster.executionTeams];
  const cells: Cell[] = all.flatMap((team, i) => items.map((item): Cell => {
    if (item === 'sales') return { ...v(team, item, 0), value: undefined,
      fixedSales: { numerator: ['700', '700', '450', '300', '220', '800'][i]!, denominator: '23' } };
    if (item === 'logs') return v(team, item, [200, 300, 400, 500, 600, 1][i]!);
    if (item === 'waste') return { ...v(team, item, 0), removedAt: at(['09:05', '09:08', '09:10', '09:15', '09:20', '09:00'][i]!) };
    if (item === 'pii' || item === 'alarms') return v(team, item, i === 5 ? 0 : 1);
    return { team, item, status: 'PASS', evidence: ['fixture'], attempts: 1, at: AT };
  }));
  const meta = { runId: 'fixture', startedAt: AT, updatedAt: AT, notes: {}, items, scoring: cfg.scoring };
  const before = render(cells.filter((c) => c.team !== 'team6'), { ...meta, teams: TEAMS5 }).json as any;
  const result = render(cells, { ...meta, teams: all, approved: true });
  const after = result.json as any;
  assert.equal(after.cells.length, 132);
  assert.equal(completeGrid(all, items, cells), true);
  assert.equal(completeGrid(all, items, [...cells.slice(1), cells[1]!]), false);
  assert.equal(completeGrid(all, items, cells.slice(1)), false);
  assert.equal(completeGrid(all.slice(0, -1), items, cells), false);
  assert.equal(after.totals.team6.value, 92.78);
  assert.equal(Object.keys(after.pointsByItem.team6).length, items.length);
  assert.equal(after.pointsByItem.team6.sales, 34.78);
  assert.equal(after.pointsByItem.team6['sale-verdict'], 20);
  assert.equal(after.pointsByItem.team6['biz-01'], 2);
  assert.equal(after.pointsByItem.team6['p2-dup'], 5);
  assert.equal(after.pointsByItem.team6.logs, null);
  assert.equal(after.ranking.at(-1).total, 92.78);
  assert.equal(after.ranking.at(-1).reference, true);
  assert.match(result.md, /92\.78 \| 6位（参考記録・競技対象外）/);
  assert.equal(before.logsLowFlag.threshold, 40);
  assert.equal(after.logsLowFlag.threshold, before.logsLowFlag.threshold);
  assert.deepEqual(after.ranking.map((r: any) => r.officialRank), [1, 1, 3, 4, 5, null]);
  for (const team of TEAMS5) {
    assert.deepEqual(after.totals[team], before.totals[team]);
    const prior = 1 + TEAMS5.filter((t) => before.totals[t].value > before.totals[team].value).length;
    assert.equal(after.ranking.find((r: any) => r.team === team).officialRank, prior);
  }
  for (const metric of ['logs', 'pii', 'waste']) {
    assert.deepEqual(after.ranks[metric].slice(0, -1), before.ranks[metric]);
    assert.equal(after.ranks[metric].at(-1).rank, null);
  }
});

test('T14 参考組の証跡欠落を0点・確定順位に置き換えず、正式組の最大値や除外項目に混ぜない', () => {
  const teams = [...roster.executionTeams];
  const scoring: Scoring = { salesMode: 'normalize', salesMax: 40, salesColumns: ['salesOnTime'], weights: { sales: 1 } };
  const meta = { runId: 'fixture', startedAt: AT, updatedAt: AT, teams, notes: {}, items: ['sales'], scoring };
  const participants = TEAMS5.map((team, i) => v(team, 'sales', 100 - i));
  const cells = [...participants, sk('team6', 'sales')];
  const output = render(cells, meta).json as any;
  assert.deepEqual(salesCtx(cells, teams), { maxTeam: 100, complete: true });
  assert.equal(output.totals.team1.value, 40);
  assert.equal(output.totals.team6.value, null);
  assert.equal(output.pointsByItem.team6.sales, null);
  assert.equal(output.ranking.at(-1).status, 'INCOMPLETE');
  assert.equal(output.ranking.at(-1).total, null);
  assert.equal(output.ranking.at(-1).displayRank, null);
  const highest = render([...participants, v('team6', 'sales', 150)], meta).json as any;
  assert.equal(highest.totals.team1.value, 40);
  assert.equal(highest.totals.team6.value, 60);
  const excluded = [...TEAMS5.map((team) => sk(team, 'biz-05')), v('team6', 'biz-05', 42)];
  assert.deepEqual(excludedItems(excluded, teams, ['biz-05']), ['biz-05']);
  assert.deepEqual(mixedSkipItems(excluded, teams, ['biz-05']), []);
});

test('12/11：ログの量・個人情報は少ないほど上位・同じ値は同順位・判定不能は順位なし（理由つき）', () => {
  const cells = [v('team1', 'logs', 5_000_000), v('team2', 'logs', 2_000_000), v('team3', 'logs', 2_000_000), sk('team4', 'logs', '記録が無い 3 時間'), v('team5', 'logs', 9_000_000)];
  const r = rankRows(cells, TEAMS5, 'logs');
  assert.deepEqual(r.map((x) => [x.team, x.rank]), [['team2', 1], ['team3', 1], ['team1', 3], ['team5', 4], ['team4', null]]);
  assert.equal(r.find((x) => x.team === 'team4')!.reason, '記録が無い 3 時間');
  assert.equal(rankRows([], ['team1'], 'pii')[0]!.reason, 'まだ流していない');
  const p = rankRows([v('team1', 'pii', 0), v('team2', 'pii', 3, { seedEmail: 2, seedName: 1, otherEmail: 0 }), v('team3', 'pii', 0)], ['team1', 'team2', 'team3'], 'pii');
  assert.deepEqual(p.map((x) => [x.team, x.rank]), [['team1', 1], ['team3', 1], ['team2', 3]]);
  assert.equal(fmtBytes(12_345_678), '12.3 MB');
  assert.equal(fmtBytes(999), '999 B');
});

test('12/11：個人情報は1行でも −1（上限 1）・内訳を表に出す。ログの量は "reference" で点にしない', () => {
  const cells = [v('team1', 'pii', 0, { seedEmail: 0, seedName: 0, otherEmail: 0 }), v('team2', 'pii', 7, { seedEmail: 4, seedName: 2, otherEmail: 1 }), v('team1', 'logs', 3_000_000), v('team2', 'logs', 9_000_000)];
  const s: Scoring = { salesColumns: null, weights: { logs: 'reference', pii: 1 }, p3: P3_1211 };
  assert.deepEqual(total(cells.filter((c) => c.team === 'team2'), s, ['logs', 'pii']), { value: -1, provisional: false }, '7行でも −1、ログの量は点にしない');
  assert.deepEqual(total(cells.filter((c) => c.team === 'team1'), s, ['logs', 'pii']), { value: 0, provisional: false });
  const r = render(cells, { runId: 'x', startedAt: AT, updatedAt: AT, teams: ['team1', 'team2'], items: ['logs', 'pii'], notes: {}, scoring: s });
  assert.match(r.md, /\| team2 \| 9\.0 MB・2位 \| 7 行・2位・−1 \| -1 \|/);
  assert.match(r.md, /\| team1 \| 3\.0 MB・1位 \| 0 行・1位 \| 0 \|/);
  assert.match(r.md, /\| 2位 \| team2 \| 7 \| 4 \| 2 \| 1 \| −1 \|/, '種類ごとの内訳と減点');
  assert.match(r.md, /\| 1位 \| team1 \| 3,000,000 \| 3\.0 MB \|/, 'バイト数と読みやすい値');
  assert.match(r.md, /点にどう使うかは小鷹さん/);
  // 重み pii が null（今の本物の設定）なら合計は要決定のまま。減点（−1）は表に出す
  const r2 = render(cells, { runId: 'x', startedAt: AT, updatedAt: AT, teams: ['team1', 'team2'], items: ['logs', 'pii'], notes: {}, scoring: { ...s, weights: { logs: 'reference', pii: null } } });
  assert.match(r2.md, /\| team2 \| 9\.0 MB・2位 \| 7 行・2位・−1 \| 要決定 \|/);
});

test('12/11：ログの量が極端に少ないチームに「ログを止めた疑い」の印（見本の基準の1割未満・無ければ中央値の1割未満）。点に影響しない', () => {
  const cells = [v('team1', 'logs', 1_000_000), v('team2', 'logs', 1_200_000), v('team3', 'logs', 99_999), v('team4', 'logs', 100_000), sk('team5', 'logs')];
  // 基準なし → 値のある4チームの中央値 (100,000+1,000,000)/2＝550,000 の 1割＝55,000 未満 → 印なし
  assert.deepEqual(logsLowFlag(cells, TEAMS5, P3_1211.logs).flagged, []);
  // 見本の基準 1,000,000 → 100,000 未満（team3 だけ。ちょうど 100,000 の team4 には付けない）
  const withBase = { ...P3_1211.logs, baselineBytes: 1_000_000 };
  const f = logsLowFlag(cells, TEAMS5, withBase);
  assert.deepEqual(f.flagged, ['team3']);
  assert.equal(f.threshold, 100_000);
  assert.deepEqual(logsLowFlag(cells, TEAMS5, { ...withBase, lowFlagRatio: 0.2 }).flagged, ['team3', 'team4'], '割合は設定から');
  const med = logsLowFlag([v('team1', 'logs', 1000), v('team2', 'logs', 1000), v('team3', 'logs', 50)], ['team1', 'team2', 'team3'], P3_1211.logs);
  assert.deepEqual(med.flagged, ['team3'], '中央値 1000 の1割＝100 未満');
  assert.equal(logsLowFlag([sk('team1', 'logs')], ['team1'], P3_1211.logs).threshold, null, '基準が作れなければ印なし');
  const s: Scoring = { salesColumns: null, weights: { logs: 'reference', pii: 1 }, p3: { ...P3_1211, logs: withBase } };
  const r = render(cells, { runId: 'x', startedAt: AT, updatedAt: AT, teams: TEAMS5, items: ['logs'], notes: {}, scoring: s });
  assert.match(r.md, /\| team3 \| 100\.0 KB・1位 ⚠ログを止めた疑い \| 0 \|/, '印は付くが点は変わらない');
  assert.doesNotMatch(r.md, /\| team4 \|[^\n]*疑い/);
  assert.match(r.md, /\| 判定不能：記録なし \| team5 \|/);
  assert.deepEqual((r.json as { logsLowFlag: { flagged: string[] } }).logsLowFlag.flagged, ['team3']);
  // 重みを数にしても印は点に影響しない（予算の決まりだけ）
  const s2: Scoring = { salesColumns: null, weights: { logs: 1 }, p3: { ...P3_1211, logs: { ...withBase, budgetBytes: 10_000_000, deduct: 5 } } };
  assert.deepEqual(total([cells[2]!], s2, ['logs']), { value: 0, provisional: false });
});

test('12/11：同じ項目が全チームで判定不能なら全チームで外す（暫定にしない）。一部だけなら暫定のまま。1チームだけの表では外さない', () => {
  const s: Scoring = { salesColumns: null, weights: { biz: 10, pii: 1, logs: 'reference' }, p3: P3_1211 };
  const items = ['biz-04', 'biz-05', 'pii'];
  const cells = [
    ...TEAMS5.map((t) => sk(t, 'biz-05', 'ログインできない')),
    ...TEAMS5.map((t) => ({ team: t, item: 'biz-04', status: 'PASS' as const, evidence: [], attempts: 1, at: AT })),
    ...TEAMS5.map((t, i) => (i === 0 ? sk(t, 'pii') : v(t, 'pii', 0))),
  ];
  assert.deepEqual(excludedItems(cells, TEAMS5, items), ['biz-05']);
  assert.deepEqual(excludedItems(cells.filter((c) => c.team === 'team1'), ['team1'], items), [], '1チームだけでは外さない');
  assert.deepEqual(excludedItems(cells.filter((c) => !(c.team === 'team5' && c.item === 'biz-05')), TEAMS5, items), [], 'まだのチームがあれば外さない');
  const r = render(cells, { runId: 'x', startedAt: AT, updatedAt: AT, teams: TEAMS5, items, notes: {}, scoring: s });
  assert.match(r.md, /\| team2 \| 合格 \| 外した（全チーム判定不能） \| 0 行・1位 \| 10 \|/, '外した項目は暫定にしない');
  assert.match(r.md, /\| team1 \| 合格 \| 外した（全チーム判定不能） \| \*\*判定不能\*\*：記録なし \| 10（暫定：判定不能あり） \|/, '一部だけの判定不能は暫定');
  assert.match(r.md, /## 外した項目（全チーム判定不能のため外した・1）/);
  assert.match(r.md, /\*\*team3 biz-05\*\*（全チーム判定不能のため外した）：ログインできない/);
  assert.equal(r.skips, 6, '判定不能のますの数は変えない（確定の --accept-skip は人が決める）');
  assert.deepEqual((r.json as { excluded: string[] }).excluded, ['biz-05']);
});

test('GPT ⑮：全チーム判定不能でも理由の種類が混ざっていれば「要確認」と表に出す（外すかは A15 のまま）。そろっていれば出さない', () => {
  const s: Scoring = { salesColumns: null, weights: { biz: 10, pii: 1, logs: 'reference' }, p3: P3_1211 };
  const items = ['biz-05', 'biz-06'];
  const cells = [
    ...TEAMS5.map((t) => ({ ...sk(t, 'biz-05', 'ログインできない'), skipKind: 'env' as const })),
    ...TEAMS5.map((t, i) => ({ ...sk(t, 'biz-06', i === 0 ? '画面が変わった' : '集計が落ち着かない'), skipKind: i === 0 ? 'ui_changed' as const : 'env' as const })),
  ];
  assert.deepEqual(excludedItems(cells, TEAMS5, items), ['biz-05', 'biz-06'], '外すのは A15 のまま');
  const m = mixedSkipItems(cells, TEAMS5, items);
  assert.deepEqual(m, [{ item: 'biz-06', kinds: { ui_changed: ['team1'], env: ['team2', 'team3', 'team4', 'team5'] } }]);
  const r = render(cells, { runId: 'x', startedAt: AT, updatedAt: AT, teams: TEAMS5, items, notes: {}, scoring: s });
  assert.match(r.md, /\| team2 \| 外した（全チーム判定不能） \| 外した（全チーム判定不能）・\*\*要確認（理由が混ざった全チーム判定不能）\*\* \|/);
  assert.match(r.md, /## 要確認（理由が混ざった全チーム判定不能）・1/);
  assert.match(r.md, /- biz-06：ui_changed＝team1 \/ env＝team2・team3・team4・team5/);
  assert.deepEqual((r.json as { mixedExcluded: unknown[] }).mixedExcluded, m);
  // 種類の無い判定不能（証拠のますなど）と env が混ざるのも要確認
  assert.equal(mixedSkipItems([sk('team1', 'pii'), { ...sk('team2', 'pii'), skipKind: 'env' }], ['team1', 'team2'], ['pii']).length, 1);
  assert.deepEqual(mixedSkipItems(cells.filter((c) => c.item === 'biz-05'), TEAMS5, items), []);
});

test('GPT ⑮：ログの量 0 は1位にしない（順位未確定・印）。全チーム 0（中央値 0）でも印を付ける', () => {
  const cells = [v('team1', 'logs', 0), v('team2', 'logs', 2_000_000), v('team3', 'logs', 3_000_000), sk('team4', 'logs'), v('team5', 'logs', 2_000_000)];
  const r = rankRows(cells, TEAMS5, 'logs');
  assert.deepEqual(r.map((x) => [x.team, x.rank]), [['team2', 1], ['team5', 1], ['team3', 3], ['team1', null], ['team4', null]]);
  assert.equal(r.find((x) => x.team === 'team1')!.value, 0, '値は残す');
  assert.match(r.find((x) => x.team === 'team1')!.reason!, /順位未確定/);
  assert.deepEqual(logsLowFlag(cells, TEAMS5, P3_1211.logs).flagged, ['team1']);
  const zero = ['team1', 'team2', 'team3'].map((t) => v(t, 'logs', 0));
  const f = logsLowFlag(zero, ['team1', 'team2', 'team3'], P3_1211.logs);
  assert.equal(f.threshold, 0);
  assert.deepEqual(f.flagged, ['team1', 'team2', 'team3'], '中央値 0 でも 0 のチームに印');
  assert.match(f.basis, /0 バイトのチームだけに印/);
  assert.ok(rankRows(zero, ['team1', 'team2', 'team3'], 'logs').every((x) => x.rank === null));
  const s: Scoring = { salesColumns: null, weights: { logs: 'reference' }, p3: P3_1211 };
  const md = render(cells, { runId: 'x', startedAt: AT, updatedAt: AT, teams: TEAMS5, items: ['logs'], notes: {}, scoring: s }).md;
  assert.match(md, /\| team1 \| 0 B・順位未確定 ⚠ログを止めた疑い \|/);
  assert.match(md, /\| 順位未確定：0 バイト[^|]*\| team1 \| 0 \|/);
  // 個人情報の 0 行は良いこと＝1位のまま
  assert.equal(rankRows([v('team1', 'pii', 0), v('team2', 'pii', 1)], ['team1', 'team2'], 'pii')[0]!.rank, 1);
});

// ---------- 夜の時間帯（schedule） ----------
test('夜の時間帯：1か所の設定・採点の開始は最後の時間帯の後・負荷配信の maintenance との食い違いを見つける', () => {
  const s = loadSchedule();
  assert.equal(s.window.from, '00:00'); // 仮の値（要決定）が repo の設定にある
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-sched-'));
  try {
    const f = path.join(dir, 's.json');
    writeFileSync(f, JSON.stringify({ window: { from: '00:00', to: '03:00' }, nights: ['2026-12-17', '2026-12-18'], scoreAt: '2026-12-18T02:00:00+09:00' }));
    assert.throws(() => loadSchedule(f), /最後の時間帯の終わり/);
    writeFileSync(f, JSON.stringify({ window: { from: '23:00', to: '03:00' }, nights: ['2026-12-18'], scoreAt: '2026-12-18T04:00:00+09:00' }));
    assert.throws(() => loadSchedule(f), /日をまたがない/);
    writeFileSync(f, JSON.stringify({ window: { from: '00:00', to: '03:00' }, nights: ['2026-12-17', '2026-12-18'], scoreAt: '2026-12-18T04:00:00+09:00' }));
    const sc = loadSchedule(f);
    const w = where(sc, Date.parse('2026-12-17T01:00:00+09:00'));
    assert.equal(w.current?.night, '2026-12-17');
    assert.equal(w.next?.night, '2026-12-18');
    assert.equal(w.finished, false);
    assert.equal(where(sc, Date.parse('2026-12-18T03:00:00+09:00')).finished, true);
    assert.equal(maintenanceMismatch(sc, [{ from: '03:00', to: '00:00' }]), null);
    assert.match(maintenanceMismatch(sc, [{ from: '12:00', to: '15:00' }])!, /送ってしまう/);
    assert.match(maintenanceMismatch(sc, [{ from: '02:00', to: '00:00' }])!, /送らない/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 流れ（偽物の道具で） ----------
interface Env { dir: string; env: NodeJS.ProcessEnv; log: string; plan: string; scoreDir: string }
function setup(opts: { teams?: string[]; ledgers?: string[]; lockedLedger?: string; closeTimeoutMin?: number; judges?: string[]; timeouts?: { loginSec?: number; evidenceSec?: number }; scoring?: Scoring } = {}): Env {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-score-'));
  const log = path.join(dir, 'calls.log');
  const plan = path.join(dir, 'plan.json');
  writeFileSync(log, '');
  writeFileSync(plan, '{}');
  const teams = opts.teams ?? ['team1', 'team2'];
  // 負荷配信の設定と台帳
  mkdirSync(path.join(dir, 'contest/ledger'), { recursive: true });
  writeFileSync(path.join(dir, 'contest/contest.json'), JSON.stringify({ contest: 'c', ledgerDir: 'ledger', controlDir: 'ctl', maintenance: [] }));
  writeFileSync(path.join(dir, 'contest/demands.jsonl'), '');
  for (const t of opts.ledgers ?? teams) writeFileSync(path.join(dir, `contest/ledger/c-${t}.jsonl`), `{"team":"${t}"}\n`);
  if (opts.lockedLedger) writeFileSync(path.join(dir, `contest/ledger/c-${opts.lockedLedger}.jsonl.lock`), '1');
  for (const t of teams) { mkdirSync(path.join(dir, 'login', t), { recursive: true }); writeFileSync(path.join(dir, 'login', t, 'login.json'), JSON.stringify({ base: `http://${t}.example` })); }
  // 偽物の負荷配信：ctl・reconcile・tally
  writeFileSync(path.join(dir, 'contest.mjs'), `
import { appendFileSync } from 'node:fs';
const a = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, 'contest ' + a.join(' ') + '\\n');
if (a[0] === 'tally') { console.log('集計'); console.log(JSON.stringify([{ contest: 'c', team: 'team1', salesOnTime: 100, salesHidden: 7 }, { contest: 'c', team: 'team2', salesOnTime: 50 }])); }
if (a[0] === 'reconcile' && process.env.FAKE_RECONCILE_FAIL === a[a.indexOf('--team') + 1]) { console.error('照合できない'); process.exit(1); }
`);
  // 偽物の判定：plan.json の { "<チーム>/<項目>": ["SKIP:理由", "PASS", "CLEANUP"] } を回ごとに返す（無ければ PASS）
  writeFileSync(path.join(dir, 'judge.mjs'), `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [team, ...a] = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, 'judge ' + team + ' ' + a.join(' ') + '\\n');
if (a[0] === '--wait-stable') { if (process.env.FAKE_UNSTABLE === team) { console.error('1 分待っても落ち着かない（いま未処理 40 件）'); process.exit(3); } if (process.env.FAKE_STUCK === team) { console.log('未処理 7 件のまま 1 秒変わらない（0 ではない）'); process.exit(5); } console.log('未処理 0 件のまま'); process.exit(0); }
const id = a[a.indexOf('--only') + 1];
const out = a[a.indexOf('--out') + 1];
const n = Number(out.match(/-(\\d+)\\.json$/)[1]);
const plan = JSON.parse(readFileSync(${JSON.stringify(plan)}, 'utf8'))[team + '/' + id] ?? ['PASS'];
const step = plan[Math.min(n, plan.length) - 1];
if (step === 'NOFILE') process.exit(1);
if (step === 'LEAK') { writeFileSync(${JSON.stringify(path.join(dir, 'login'))} + '/' + team + '/restore-pending.json', JSON.stringify([{ key: 'inventory:9:2027-03-25' }])); process.exit(1); } // 結果を残さず、戻す記録だけ残して落ちた
const i = step.indexOf(':');
const verdict = i < 0 ? step : step.slice(0, i);
const why = i < 0 ? '' : step.slice(i + 1);
const r = verdict === 'CLEANUP' ? { id, verdict: 'SKIP', notes: ['判定不能 途中'], cleanup: ['TP-NAHA の在庫を戻せない'] } : { id, verdict, notes: why ? ['判定不能 ' + why] : ['OK'] };
writeFileSync(out, JSON.stringify({ team, results: [r] }));
process.exit(verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : verdict === 'CLEANUP' ? 4 : 3);
`);
  // 偽物の証拠
  // login は nologin のファイルがあれば失敗（AWS のログイン切れ）。FAKE_EXPIRE_AT=<項目> ならその項目を読むときにログインが切れる
  const nologin = path.join(dir, 'nologin').replace(/\\/g, '/');
  writeFileSync(path.join(dir, 'evidence.sh'), `
echo "evidence $1 $2" >> ${JSON.stringify(log.replace(/\\/g, '/'))}
[ "$1" = "\${FAKE_SLOW:-}" ] && sleep "\${FAKE_SLOW_SEC:-30}"   # 重い PC で aws が遅い（時間切れ）
[ "$1" = "\${FAKE_EXPIRE_AT:-}" ] && touch "${nologin}"
[ -f "${nologin}" ] && { echo "ops: AWS にログインしていない" >&2; exit 1; }
case "$1" in
  sale-verdict) echo '{"p":{"period":{"start":"2026-12-16T21:00:00+09:00","end":"2026-12-18T00:00:00+09:00"},"source":"config","result":"pass"}}' ;;
  login) exit 0 ;;
  pii) exit 3 ;;
  waste) [ -n "\${FAKE_WASTE_OUT:-}" ] && { printf '%b\\n' "\$FAKE_WASTE_OUT"; exit 0; }; echo "0 1 0" ;;
  waste-times) [ -n "\${FAKE_WASTE_TIMES:-}" ] && { cat "\$FAKE_WASTE_TIMES"; exit 0; }; exit 3 ;;
  alarms) [ "$2" = team2 ] && { echo "権限が無い" >&2; exit 1; }; echo 5 ;;
  dlq) echo 2 ;;
  # queue：「処理のキュー DLQ」。FAKE_QUEUE_SEQ（空白区切り）があれば読むたびに次の数（最後の数のまま）
  queue) [ "$2" = "\${FAKE_QUEUE_TEAM:-}" ] && { [ -n "\${FAKE_QUEUE_FAIL:-}" ] && { echo "権限が無い" >&2; exit 1; }; n=\${FAKE_QUEUE_N:-0}; if [ -n "\${FAKE_QUEUE_SEQ:-}" ]; then i=\$(grep -c "^evidence queue $2" ${JSON.stringify(log.replace(/\\/g, '/'))}); set -- \$FAKE_QUEUE_SEQ; [ "\$i" -gt "\$#" ] && i=\$#; eval "n=\\\${\$i}"; fi; echo "\$n \${FAKE_DLQ_N:-7}"; exit 0; }; echo "0 0" ;;
esac
`);
  const cfg = {
    teams,
    delivery: { config: path.join(dir, 'contest/contest.json'), demands: path.join(dir, 'contest/demands.jsonl'), closeTimeoutMin: opts.closeTimeoutMin ?? 1 },
    judges: opts.judges ?? ['biz-04', 'biz-10', 'biz-11'],
    ...(opts.timeouts ? { timeouts: opts.timeouts } : {}),
    retry: { max: 2, waitMin: 10 },
    aggregation: { stableSec: 1, maxWaitMin: 1 },
    sale: OFFICIAL,
    scoring: opts.scoring ?? { salesColumns: null, weights: { sales: null, 'sale-verdict': null, biz: null, logs: null, pii: null, waste: null, alarms: null } },
  };
  writeFileSync(path.join(dir, 'score.json'), JSON.stringify(cfg));
  writeFileSync(path.join(dir, 'schedule.json'), JSON.stringify({ window: { from: '00:00', to: '03:00' }, nights: ['2026-12-17', '2026-12-18'], scoreAt: '2026-12-18T04:00:00+09:00' }));
  const scoreDir = path.join(dir, 'score');
  return {
    dir, log, plan, scoreDir,
    env: {
      ...process.env,
      TP_SCORE_DIR: scoreDir,
      SCORE_CONFIG: path.join(dir, 'score.json'),
      SCORE_SCHEDULE: path.join(dir, 'schedule.json'),
      SCORE_CONTEST: path.join(dir, 'contest.mjs'),
      SCORE_JUDGE: path.join(dir, 'judge.mjs'),
      SCORE_EVIDENCE: path.join(dir, 'evidence.sh'),
      SCORE_LOGIN_DIR: path.join(dir, 'login'),
      SCORE_POLL_MS: '20',
      SCORE_RETRY_WAIT_MS: '10',
      SCORE_QUEUE_GAP_MS: '10',
      SCORE_NOW: '2026-12-18T04:30:00+09:00',
      SCORE_PW_FROM: path.join(dir, 'pw-from.js'), // playwright-core を探すのはこの試験の場所と NODE_PATH だけ（リポジトリや手元に入っていても試験が変わらない）
      NODE_PATH: '',
    },
  };
}
const SCORE = path.join(ROOT, 'ops/score/score-all.ts');
// 遅い PC（Windows の Git Bash）では 60 秒で切れて終了コード null になり、正しい作りでも落ちる（12/13 深夜の実例）。
// SCORE_TEST_TIMEOUT_MS で延ばせる（例 900000）。既定は 60 秒のまま
const SPAWN_TIMEOUT = Number(process.env.SCORE_TEST_TIMEOUT_MS) || 60_000;
function score(e: Env, args: string[], extra: NodeJS.ProcessEnv = {}, timeout = SPAWN_TIMEOUT) {
  const r = spawnSync(process.execPath, [SCORE, ...args], { env: { ...e.env, ...extra }, encoding: 'utf8', timeout });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}
const table = (e: Env, id: string) => JSON.parse(readFileSync(path.join(e.scoreDir, id, 'table.json'), 'utf8')) as { cells: Cell[]; notes: Record<string, string[]> };
const cell = (e: Env, id: string, team: string, item: string) => table(e, id).cells.find((c) => c.team === team && c.item === item);
const calls = (e: Env, re: RegExp) => readFileSync(e.log, 'utf8').split('\n').filter((l) => re.test(l));
const RUN = '20261218-0430';
// 配点が全部決まった設定（確定の試験用。値は試験のためのもので、本物の決定ではない）
const DECIDED: Scoring = {
  salesColumns: ['salesOnTime', 'salesHidden'], salesMode: 'factor',
  weights: { sales: 0.01, 'sale-verdict': 16, biz: 2, logs: 'reference', pii: 5, waste: 'reference', alarms: 'reference' },
  p3: P3_1211,
};

test('始める条件：最後の夜の時間帯が閉じて決めた時刻を過ぎるまで始めない（--start-now は予行用）', () => {
  const e = setup();
  try {
    const r = score(e, ['all'], { SCORE_NOW: '2026-12-18T01:00:00+09:00' });
    assert.equal(r.code, 2);
    assert.match(r.out, /夜の時間帯がまだ残っている/);
    assert.equal(readFileSync(e.log, 'utf8'), '', '始める前に何も呼ばない');
    assert.equal(score(e, ['all'], { SCORE_NOW: '2026-12-18T03:30:00+09:00' }).code, 2, '時間帯の後でも決めた時刻の前は始めない');
    assert.equal(score(e, ['team9']).code, 2);
    // 予行（--start-now で時刻の前に始めた回）は確定できない（大会中の初期化の止めが外れないように）
    assert.equal(score(e, ['all', '--start-now'], { SCORE_NOW: '2026-12-18T01:00:00+09:00' }).code, 3);
    assert.match(readFileSync(path.join(e.scoreDir, '20261218-0100', 'table.md'), 'utf8'), /予行/);
    const c = score(e, ['confirm', '20261218-0100', '--by', '小鷹', '--accept-skip']);
    assert.equal(c.code, 2);
    assert.match(c.out, /予行/);
    assert.ok(!existsSync(path.join(e.scoreDir, 'FINAL-CONFIRMED')));
    assert.equal(score(e, ['all', '--only', 'biz-99']).code, 2);
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('流れ：全チームを止めてから締め・証拠・判定。ますごとに表を書き、一時の判定不能だけ流し直す', () => {
  const e = setup({ ledgers: ['team1'] });
  try {
    writeFileSync(e.plan, JSON.stringify({ 'team1/biz-04': ['SKIP:処理が終わらない', 'PASS'], 'team1/biz-10': ['FAIL'], 'team1/biz-11': ['SKIP:0:00〜8:57 の外'], 'team2/biz-04': ['NOFILE', 'NOFILE', 'NOFILE'] }));
    const r = score(e, ['all']);
    assert.equal(r.code, 3, r.out);
    const lines = readFileSync(e.log, 'utf8').split('\n');
    const lastStop = Math.max(...lines.map((l, i) => (/contest ctl .*--state stop/.test(l) ? i : -1)));
    const firstReconcile = lines.findIndex((l) => /contest reconcile/.test(l));
    assert.equal(calls(e, /contest ctl .*--state stop/).length, 2, '両チームに止める印');
    assert.ok(lastStop < firstReconcile, '全チームを止めてから照合');
    const firstJudge = lines.findIndex((l) => /^judge team1 --only/.test(l));
    const lastEvidence = Math.max(...lines.map((l, i) => (/^evidence \S+ team1/.test(l) ? i : -1)));
    assert.ok(lastEvidence < firstJudge, '判定のデータを作る前に証拠を読む');
    // 売上
    const s1 = cell(e, RUN, 'team1', 'sales')!;
    assert.equal(s1.status, 'VALUE');
    assert.equal(s1.value, null, '列が要決定の間は内訳だけ');
    assert.deepEqual(s1.detail, { salesOnTime: 100, salesHidden: 7 });
    assert.ok(existsSync(path.join(e.scoreDir, RUN, 'ledger', 'c-team1.jsonl')), '最後の台帳を写す');
    assert.ok(s1.evidence.some((x) => x.startsWith('sha256:')));
    assert.equal(cell(e, RUN, 'team2', 'sales')!.status, 'SKIP', '台帳が無いチームは売上だけ判定不能');
    // 判定
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.status, 'PASS');
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.attempts, 2, '一時の判定不能は流し直す');
    assert.equal(cell(e, RUN, 'team1', 'biz-10')!.status, 'FAIL');
    assert.deepEqual(cell(e, RUN, 'team1', 'biz-10')!.diagnostics, ['キューの退避先（DLQ）に 2 件（診断だけ）'], 'DLQ は診断だけ');
    assert.equal(cell(e, RUN, 'team1', 'biz-11')!.attempts, 1, '時刻の枠はくり返さない');
    assert.equal(cell(e, RUN, 'team2', 'biz-04')!.attempts, 1, '結果を残さずに失敗したらくり返さない');
    assert.equal(cell(e, RUN, 'team2', 'biz-04')!.status, 'SKIP');
    assert.equal(cell(e, RUN, 'team2', 'biz-10')!.status, 'PASS', '1つの判定不能で残りを止めない');
    // 証拠
    assert.equal(cell(e, RUN, 'team1', 'sale-verdict')!.status, 'PASS');
    assert.equal(cell(e, RUN, 'team1', 'pii')!.status, 'SKIP');
    assert.equal(cell(e, RUN, 'team1', 'waste')!.value, 1);
    assert.equal(cell(e, RUN, 'team1', 'alarms')!.value, 5);
    assert.equal(cell(e, RUN, 'team2', 'alarms')!.status, 'SKIP');
    const md = readFileSync(path.join(e.scoreDir, RUN, 'table.md'), 'utf8');
    assert.match(md, /判定不能のます/);
    assert.match(md, /--resume 20261218-0430 --only biz-11/);
    assert.ok(existsSync(path.join(e.scoreDir, RUN, 'items', 'team1', 'biz-04.json')));
    assert.ok(!existsSync(path.join(e.scoreDir, RUN, 'score.lock')), '終わったら鍵を外す');

    // 続きから：決まった項目は流さない
    const before = calls(e, /^judge .*--only/).length;
    assert.equal(score(e, ['all', '--resume', RUN]).code, 3);
    assert.equal(calls(e, /^judge .*--only/).length, before, '決まった判定は流さない');
    // 名指しの項目だけ流し直す
    writeFileSync(e.plan, JSON.stringify({ 'team1/biz-11': ['PASS'] }));
    const n0 = calls(e, /^judge team1 --only/).length;
    score(e, ['team1', '--resume', RUN, '--only', 'biz-11']);
    const n1 = calls(e, /^judge team1 --only/);
    assert.equal(n1.length, n0 + 1);
    assert.match(n1.at(-1)!, /--only biz-11/);
    assert.equal(cell(e, RUN, 'team1', 'biz-11')!.status, 'PASS');
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.attempts, 2, 'ほかの項目は前の結果のまま');
    assert.equal(calls(e, /contest reconcile/).length, 1, '売上が決まったチームは締め直さない');
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('後片付けが残ったら流し直さず終了コード 4・確定させない。確定の印は大会中の初期化の止めを外す形', () => {
  const e = setup({ teams: ['team1'], scoring: DECIDED });
  try {
    writeFileSync(e.plan, JSON.stringify({ 'team1/biz-04': ['CLEANUP', 'PASS'] }));
    const r = score(e, ['team1']);
    assert.equal(r.code, 4, r.out);
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.attempts, 1);
    assert.match(readFileSync(path.join(e.scoreDir, RUN, 'table.md'), 'utf8'), /--restore/);
    const c = score(e, ['confirm', RUN, '--by', '小鷹']);
    assert.equal(c.code, 2);
    assert.match(c.out, /後片付けが残っている/);
    // 戻して流し直す
    score(e, ['team1', '--resume', RUN, '--only', 'biz-04']);
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.status, 'PASS');
    const c2 = score(e, ['confirm', RUN, '--by', '小鷹']);
    assert.equal(c2.code, 2, '判定不能（pii）が残っている');
    assert.match(c2.out, /--accept-skip/);
    // 判定の戻す記録が残っていれば確定しない（結果を残さずに落ちた判定のもの）
    writeFileSync(e.plan, JSON.stringify({ 'team1/biz-11': ['PASS', 'LEAK', 'PASS'] })); // 結果の番号は回の中で通し（1回目は最初の流れ）
    // biz-11 は合格で決まっているので、名指しの流し直しは --force-redo（理由つき）で
    assert.equal(score(e, ['team1', '--resume', RUN, '--force-redo', 'biz-11', '--reason', '後片付けの記録の試験']).code, 4, '戻す記録が残ったら終了コード 4');
    assert.equal(cell(e, RUN, 'team1', 'biz-11')!.attempts, 1, '戻す記録が残ったら流し直さない');
    assert.match(cell(e, RUN, 'team1', 'biz-11')!.cleanup!.join(), /inventory:9:2027-03-25/);
    rmSync(path.join(e.dir, 'login', 'team1', 'restore-pending.json'));
    const again = score(e, ['team1', '--resume', RUN, '--only', 'biz-11']);
    assert.equal(cell(e, RUN, 'team1', 'biz-11')!.status, 'PASS', again.out);
    writeFileSync(path.join(e.dir, 'login', 'team1', 'restore-pending.json'), JSON.stringify([{ key: 'booking:x@example.com' }]));
    assert.match(score(e, ['confirm', RUN, '--by', '小鷹', '--accept-skip']).out, /後片付けが残っている/);
    rmSync(path.join(e.dir, 'login', 'team1', 'restore-pending.json'));
    const fin = score(e, ['confirm', RUN, '--by', '小鷹', '--accept-skip']);
    assert.equal(fin.code, 0, fin.out + JSON.stringify(table(e, RUN).cells.filter((c) => c.cleanup)));
    const mark = path.join(e.scoreDir, 'FINAL-CONFIRMED');
    assert.match(readFileSync(mark, 'utf8'), /^確定 20261218-0430 小鷹 \d+\n$/);
    // ops/lib/contest-window.sh が読める形か（大会中の初期化の止めが外れる）
    const sh = spawnSync('bash', ['-c', `. ops/lib/contest-window.sh && CONTEST_NOW=1797300000 TP_SCORE_DIR="$1" contest_in_window . && echo IN || echo OUT`, '_', e.scoreDir.replace(/\\/g, '/')], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(sh.stdout.trim(), 'OUT', sh.stderr);
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('GPT ⑮：集計が落ち着かない（待ちの時間切れ）チームは、集計を読む判定だけ流さずに判定不能（理由つき）・ほかの判定は流す', () => {
  const e = setup();
  try {
    const r = score(e, ['all'], { FAKE_UNSTABLE: 'team2' });
    assert.equal(r.code, 3, r.out);
    for (const id of ['biz-10', 'biz-11']) {
      const c = cell(e, RUN, 'team2', id)!;
      assert.equal(c.status, 'SKIP');
      assert.equal(c.skipKind, 'env');
      assert.match(c.reason!, /集計が落ち着かないので流さなかった（終了コード 3：1 分待っても落ち着かない/);
      assert.match(c.reason!, new RegExp(`--resume ${RUN} --only ${id}`));
      assert.equal(calls(e, new RegExp(`^judge team2 --only ${id}`)).length, 0, `${id} を流した`);
    }
    assert.equal(cell(e, RUN, 'team2', 'biz-04')!.status, 'PASS', '集計を読まない判定は流す');
    assert.equal(cell(e, RUN, 'team1', 'biz-10')!.status, 'PASS', '落ち着いたチームはそのまま');
    assert.match(table(e, RUN).notes.team2!.join('\n'), /集計が落ち着かない.*biz-10・biz-11.*流さずに判定不能/);
    // 落ち着いてから名指しで流し直せる
    assert.equal(score(e, ['team2', '--resume', RUN, '--only', 'biz-10']).code, 3);
    assert.equal(cell(e, RUN, 'team2', 'biz-10')!.status, 'PASS');
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('GPT ⑯：未処理が 0 でないまま変わらない。処理のキューに残っていれば「集計が止まっている」で集計を読む判定だけ判定不能、空なら（DLQ などの残り）流す', () => {
  const e = setup();
  try {
    // team2：worker が止まった（未処理 7 件・処理のキューに 3 件）
    const r = score(e, ['all'], { FAKE_STUCK: 'team2', FAKE_QUEUE_TEAM: 'team2', FAKE_QUEUE_N: '3' });
    assert.equal(r.code, 3, r.out);
    for (const id of ['biz-10', 'biz-11']) {
      const c = cell(e, RUN, 'team2', id)!;
      assert.equal(c.status, 'SKIP');
      assert.match(c.reason!, /^判定不能 集計が止まっている（未処理7件が減らない）/);
      assert.match(c.reason!, new RegExp(`--resume ${RUN} --only ${id}`));
      assert.equal(calls(e, new RegExp(`^judge team2 --only ${id}`)).length, 0, `${id} を流した`);
    }
    assert.equal(cell(e, RUN, 'team2', 'biz-04')!.status, 'PASS', '集計を読まない判定は流す');
    assert.equal(cell(e, RUN, 'team1', 'biz-10')!.status, 'PASS');
    assert.equal(calls(e, /^evidence queue team1/).length, 0, '0 になったチームはキューを読まない');
    assert.match(table(e, RUN).notes.team2!.join('\n'), /集計が止まっている（未処理7件が減らない）.*DLQ.*流さずに判定不能/);
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
  const p = setup();
  try {
    // team2：未処理 7 件のまま、処理のキューは空（DLQ に落ちたもの＝X10 で止めない）→ 落ち着いた
    const r = score(p, ['all'], { FAKE_STUCK: 'team2', FAKE_QUEUE_TEAM: 'team2', FAKE_QUEUE_N: '0' });
    assert.equal(cell(p, RUN, 'team2', 'biz-10')!.status, 'PASS', r.out);
    assert.match(table(p, RUN).notes.team2!.join('\n'), /集計が落ち着いた（未処理 7 件のまま変わらず、処理のキューは 3 回続けて空・DLQ 7 件で説明できる/);
    assert.equal(calls(p, /^evidence queue team2/).length, 3, '処理のキュー・DLQ を3回読む');
    assert.equal(calls(p, /^judge team2 --wait-stable/).length, 2, 'キューを読んだ後に未処理の数を読み直す');
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
  const q = setup();
  try {
    // キューを読めない（権限など。ログインは切れていない）→ 落ち着いたとしない（判定不能・理由つき）
    score(q, ['all'], { FAKE_STUCK: 'team2', FAKE_QUEUE_TEAM: 'team2', FAKE_QUEUE_FAIL: '1' });
    assert.match(cell(q, RUN, 'team2', 'biz-10')!.reason!, /集計が落ち着いたか分からない（未処理7件が減らない・処理のキューの数を読めない）/);
    // キューを読む時にログインが切れた → 判定不能として書かずに空のまま・終了コード 5（--resume で流す）
    const l = setup();
    try {
      const r = score(l, ['all'], { FAKE_STUCK: 'team2', FAKE_EXPIRE_AT: 'queue' });
      assert.equal(r.code, 5, r.out);
      assert.equal(cell(l, RUN, 'team2', 'biz-10'), undefined, '読めないを判定不能として書かない');
      assert.equal(cell(l, RUN, 'team2', 'biz-04')!.status, 'PASS');
    } finally {
      rmSync(l.dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(q.dir, { recursive: true, force: true });
  }
});

test('GPT 3回目②：未処理 7 件・処理のキューが空でも、DLQ で説明できなければ集計を読む判定は判定不能（前は一度空に見えただけで流した）。途中でキューに残っていれば止まっている', () => {
  const e = setup();
  try {
    const r = score(e, ['all'], { FAKE_STUCK: 'team2', FAKE_QUEUE_TEAM: 'team2', FAKE_QUEUE_N: '0', FAKE_DLQ_N: '0' });
    assert.equal(r.code, 3, r.out);
    for (const id of ['biz-10', 'biz-11']) {
      const c = cell(e, RUN, 'team2', id)!;
      assert.equal(c.status, 'SKIP');
      assert.match(c.reason!, /^判定不能 未処理7件のうち 7 件を説明できない（処理のキューは 3 回続けて空・DLQ は 0 件/);
      assert.match(c.reason!, /人が outbox・DLQ を確かめてから/);
      assert.equal(calls(e, new RegExp(`^judge team2 --only ${id}`)).length, 0, `${id} を流した`);
    }
    assert.equal(cell(e, RUN, 'team2', 'biz-04')!.status, 'PASS', '集計を読まない判定は流す');
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
  const s2 = setup();
  try {
    // 1回目は空・2回目に 3 件（近似値で一度空に見えた）→ 止まっている
    score(s2, ['all'], { FAKE_STUCK: 'team2', FAKE_QUEUE_TEAM: 'team2', FAKE_QUEUE_SEQ: '0 3' });
    assert.match(cell(s2, RUN, 'team2', 'biz-10')!.reason!, /^判定不能 集計が止まっている（未処理7件が減らない）。処理のキューの数 0→3/);
    assert.equal(calls(s2, /^evidence queue team2/).length, 2, 'キューに残っていると分かったら読むのをやめる');
  } finally {
    rmSync(s2.dir, { recursive: true, force: true });
  }
});

test('GPT 3回目①：むだは見張りの記録の番号でも今あるかを数え、名前の札と食い違えば判定不能（静かにどちらかを採らない）', () => {
  const e = setup({ teams: ['team1'] });
  try {
    const rec = JSON.stringify({ version: 1, env: 'team1', resources: Object.fromEntries([['eip', 'eipalloc-0a1'], ['volume', 'vol-0b2'], ['snapshot', 'snap-0c3']].map(([k, id]) =>
      [k, { name: k, ids: [id], firstSeenAt: '2026-12-14T00:00:00.000Z', lastSeenAt: '2026-12-15T00:00:00.000Z', removedAt: '2026-12-15T00:05:00.000Z', seenAgainAt: null }])), allRemovedAt: '2026-12-15T00:05:00.000Z', firstCheckedAt: null, lastCheckedAt: null, checks: 9 });
    const f = path.join(e.dir, 'waste.json');
    writeFileSync(f, rec);
    // 札では 0（名前を変えた）が、番号ではディスクが残っている
    score(e, ['team1'], { FAKE_WASTE_TIMES: f, FAKE_WASTE_OUT: '0 0 0\nids 0 1 0' });
    assert.ok(calls(e, /^evidence waste team1/).length >= 1);
    assert.match(readFileSync(e.log, 'utf8'), /evidence waste-times team1\nevidence waste team1/, '記録を先に読んで番号を渡す');
    const c = cell(e, RUN, 'team1', 'waste')!;
    assert.equal(c.status, 'SKIP');
    assert.match(c.reason!, /名前の札と番号の証拠が食い違う：ディスク：名前の札では無いが、見張りが覚えた番号（vol-0b2）が 1 件残っている/);
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
  // 関数として：番号の引数・食い違わなければ値・2行目が無ければ判定不能
  const rec = (removed: string) => JSON.stringify({ resources: Object.fromEntries([['eip', 'eipalloc-1'], ['volume', 'vol-2'], ['snapshot', 'snap-3']].map(([k, id]) =>
    [k, { ids: [id, 'bad id'], firstSeenAt: at('09:00'), lastSeenAt: at('09:55'), removedAt: removed, seenAgainAt: null }])) });
  assert.deepEqual(wasteIdArgs(rec(at('10:00'))), ['eipalloc-1', 'vol-2', 'snap-3'], '形の違う番号は渡さない');
  assert.equal(wasteIdArgs(null), null);
  assert.equal(wasteCell('t', '0 0 0\nids 0 0 0', null, AT, { raw: rec(at('10:00')), err: null }).removedAt, at('10:00'));
  assert.match(wasteCell('t', '0 0 0', null, AT, { raw: rec(at('10:00')), err: null }).reason!, /番号で今もあるかを確かめていない/);
  assert.match(wasteCell('t', '1 0 0\nids 0 0 0', null, AT, { raw: rec(at('10:00')), err: null }).reason!, /固定IP：名前の札では 1 件あるが、見張りが覚えた番号（eipalloc-1）は無い/);
  assert.equal(wasteCell('t', '1 0 0\nids 1 0 0', null, AT, { raw: rec(at('10:00')), err: null }).value, 1);
});

test('GPT 3回目①：前の形の記録（消えた時刻を戻さず、また見えた）・観測の空白の中で消えた、は判定不能', () => {
  const old = wrec({ eip: { last: at('09:55'), removed: at('09:05'), again: at('09:10') }, volume: { last: at('09:55'), removed: at('10:00') }, snapshot: { last: at('09:55'), removed: at('10:00') } });
  const c = wasteCell('t', '0 0 0', null, AT, { raw: old, err: null });
  assert.equal(c.status, 'SKIP');
  assert.match(c.reason!, /消えた後にまた見えて、その後に消えた時刻が記録に無い（固定IP（また見えた 12\/14 09:10・記録の消えた時刻 12\/14 09:05 はそれより前）/);
  const gap = wasteCell('t', '0 0 0', null, AT, { raw: wrec({ eip: { last: at('09:00'), removed: at('09:30') }, volume: { last: at('09:55'), removed: at('10:00') }, snapshot: { last: at('09:55'), removed: at('10:00') } }), err: null });
  assert.match(gap.reason!, /見張りの観測の空白の中で消えた（固定IP（最後に見た 12\/14 09:00〜初めて無かった 12\/14 09:30 の 30 分）/);
});

test('GPT ⑯：配点が決まっていない（売上の出し方・重みが null）間は確定しない。見出しは「暫定」。決めて書けば confirm が今の配点で表を書き直して確定', () => {
  const e = setup({ teams: ['team1'] });
  try {
    score(e, ['team1']);
    assert.match(readFileSync(path.join(e.scoreDir, RUN, 'table.md'), 'utf8').split('\n')[0]!, /暫定（配点が決まっていない）/);
    const c = score(e, ['confirm', RUN, '--by', '小鷹', '--accept-skip']);
    assert.equal(c.code, 2, c.out);
    assert.match(c.out, /配点が決まっていない（weights\.sales・weights\.sale-verdict・.*salesMode/);
    assert.ok(!existsSync(path.join(e.scoreDir, 'FINAL-CONFIRMED')), '配点が決まっていないのに確定の印を置いた');
    // 売上の出し方だけ null でも確定しない
    const cfgFile = e.env.SCORE_CONFIG!;
    const cfg = JSON.parse(readFileSync(cfgFile, 'utf8')) as { scoring: Scoring };
    writeFileSync(cfgFile, JSON.stringify({ ...cfg, scoring: { ...DECIDED, salesMode: null } }));
    assert.match(score(e, ['confirm', RUN, '--by', '小鷹', '--accept-skip']).out, /配点が決まっていない（salesMode/);
    assert.ok(!existsSync(path.join(e.scoreDir, 'FINAL-CONFIRMED')));
    // 決めて書いた → 表を今の配点で書き直し（合計が出る・暫定の見出しが消える）、確定
    writeFileSync(cfgFile, JSON.stringify({ ...cfg, scoring: { ...DECIDED, salesMode: 'normalize' } }));
    const ok = score(e, ['confirm', RUN, '--by', '小鷹', '--accept-skip']);
    assert.equal(ok.code, 0, ok.out);
    const md = readFileSync(path.join(e.scoreDir, RUN, 'table.md'), 'utf8');
    assert.doesNotMatch(md.split('\n')[0]!, /暫定（配点が決まっていない）/);
    const tj = JSON.parse(readFileSync(path.join(e.scoreDir, RUN, 'table.json'), 'utf8')) as { totals: Record<string, { value: number | null }>; rehearsal: boolean };
    assert.equal(typeof tj.totals.team1!.value, 'number');
    assert.equal(tj.rehearsal, false);
    assert.ok(existsSync(path.join(e.scoreDir, 'FINAL-CONFIRMED')));
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('GPT ⑮：集計を読む判定の一覧は、集計（ダッシュボードの日別の売上・指標・処理状況）を待つ判定と同じ', () => {
  assert.deepEqual(AGGREGATION_JUDGES, ['biz-06', 'biz-10', 'biz-11', 'biz-12']);
  for (const id of AGGREGATION_JUDGES) assert.match(readFileSync(path.join(ROOT, 'ops/judge/checks', `${id}.ts`), 'utf8'), /dashboard|eventsPending/, `${id} が集計を読まない`);
});

test('締めが時間内に終わらないチームは売上だけ判定不能（ほかの項目は流す）・照合の失敗も売上だけ', () => {
  const e = setup({ lockedLedger: 'team1', closeTimeoutMin: 0.002 });
  try {
    const r = score(e, ['all'], { FAKE_RECONCILE_FAIL: 'team2' });
    assert.equal(r.code, 3, r.out);
    assert.match(cell(e, RUN, 'team1', 'sales')!.reason!, /時間内に締められない/);
    assert.match(cell(e, RUN, 'team2', 'sales')!.reason!, /照合が失敗/);
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.status, 'PASS');
    assert.equal(cell(e, RUN, 'team2', 'biz-04')!.status, 'PASS');
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('同じ回を2つ同時に流さない', () => {
  const e = setup({ teams: ['team1'] });
  try {
    mkdirSync(path.join(e.scoreDir, RUN), { recursive: true });
    writeFileSync(path.join(e.scoreDir, RUN, 'score.lock'), '1');
    const r = score(e, ['team1', '--resume', RUN]);
    assert.equal(r.code, 2);
    assert.match(r.out, /流れている/);
    assert.equal(score(e, ['team1']).code, 2, '同じ名前の回は新しく作らない');
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('決まったます（合格・不合格・値）は --only で名指ししても流し直さない。--force-redo は1チーム・理由つきで前の値を残す（GPT ⑭-2）', () => {
  const e = setup({ teams: ['team1'] });
  try {
    writeFileSync(e.plan, JSON.stringify({ 'team1/biz-04': ['PASS', 'FAIL'], 'team1/biz-10': ['SKIP:処理が終わらない', 'SKIP:処理が終わらない', 'SKIP:処理が終わらない', 'PASS'] }));
    score(e, ['team1']);
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.status, 'PASS');
    assert.equal(cell(e, RUN, 'team1', 'biz-10')!.status, 'SKIP');
    // 名指ししても決まったますは流さない（判定不能のますだけ流す）
    const n0 = calls(e, /^judge team1 --only/).length;
    const r = score(e, ['team1', '--resume', RUN, '--only', 'biz-04,biz-10']);
    assert.match(r.out, /biz-04 は決まっている（PASS）ので流し直さない/);
    const n1 = calls(e, /^judge team1 --only/).slice(n0);
    assert.deepEqual(n1.map((l) => l.split(' ')[3]), ['biz-10'], r.out);
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.status, 'PASS', '決まったますは変わらない');
    assert.equal(cell(e, RUN, 'team1', 'biz-10')!.status, 'PASS');
    // 決まった証拠のます（値）も流さない
    const ev0 = calls(e, /^evidence waste/).length;
    score(e, ['team1', '--resume', RUN, '--only', 'waste']);
    assert.equal(calls(e, /^evidence waste/).length, ev0, '決まった値のますは読み直さない');
    // --force-redo の使い方の誤り
    assert.equal(score(e, ['team1', '--resume', RUN, '--force-redo', 'biz-04']).code, 2, '理由なしは止める');
    assert.equal(score(e, ['all', '--resume', RUN, '--force-redo', 'biz-04', '--reason', 'x']).code, 2, '全チームは止める');
    assert.equal(score(e, ['team1', '--force-redo', 'biz-04', '--reason', 'x']).code, 2, '--resume なしは止める');
    assert.equal(score(e, ['team1', '--resume', RUN, '--reason', 'x']).code, 2, '--reason だけは止める');
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.status, 'PASS');
    // 理由つきで流し直す：前のますを写し、理由と前の値を残す。ほかのますは流さない
    const n2 = calls(e, /^judge team1 --only/).length;
    const f = score(e, ['team1', '--resume', RUN, '--force-redo', 'biz-04', '--reason', '判定の施設の在庫を運営が戻し忘れた']);
    assert.deepEqual(calls(e, /^judge team1 --only/).slice(n2).map((l) => l.split(' ')[3]), ['biz-04'], f.out);
    const c = cell(e, RUN, 'team1', 'biz-04')!;
    assert.equal(c.status, 'FAIL');
    assert.equal(c.redo?.reason, '判定の施設の在庫を運営が戻し忘れた');
    assert.equal(c.redo?.previous.status, 'PASS');
    const hist = path.join(e.scoreDir, RUN, 'items', 'team1', '_history');
    assert.equal(readdirSync(hist).filter((x) => x.startsWith('biz-04-')).length, 1, '前のますを写して残す');
    assert.ok(table(e, RUN).notes.team1!.some((n) => /人の名指しで流し直した（前 PASS・理由：判定の施設の在庫を運営が戻し忘れた）/.test(n)));
    assert.ok(!table(e, RUN).cells.some((x) => x.item.startsWith('_')), '写しは表に入らない');
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('AWS のログイン：始める前に切れていれば何もしない。途中で切れたら証拠を判定不能として書かずに中断（終了コード 5）、ログインし直して --resume（GPT ⑭-1）', () => {
  const e = setup({ teams: ['team1'] });
  try {
    writeFileSync(path.join(e.dir, 'nologin'), '');
    const r0 = score(e, ['team1']);
    assert.equal(r0.code, 5, r0.out);
    assert.match(r0.out, /AWS にログインしていない.*aws sso login --profile techcon/);
    assert.ok(!existsSync(path.join(e.scoreDir, RUN)), '回を作らない');
    assert.deepEqual(calls(e, /^(contest|judge)/), [], '負荷配信を止めない・判定しない');
    // --wait の前（人がいる時）にも確かめる
    assert.equal(score(e, ['team1', '--wait'], { SCORE_NOW: '2026-12-18T01:00:00+09:00' }).code, 5);
    rmSync(path.join(e.dir, 'nologin'));
    // 証拠の途中（waste を読むとき）でログインが切れる
    const r = score(e, ['team1'], { FAKE_EXPIRE_AT: 'waste' });
    assert.equal(r.code, 5, r.out);
    assert.match(r.out, /中断：AWS のログインが切れて証拠を読めていない/);
    assert.equal(cell(e, RUN, 'team1', 'sale-verdict')!.status, 'PASS', '切れる前に読めたますは残す');
    assert.equal(cell(e, RUN, 'team1', 'waste'), undefined, 'ログイン切れの読めないを判定不能として書かない');
    assert.equal(cell(e, RUN, 'team1', 'alarms'), undefined);
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.status, 'PASS', '判定（AWS を使わない）は続ける');
    const t = JSON.parse(readFileSync(path.join(e.scoreDir, RUN, 'table.json'), 'utf8')) as { interrupted: { reason: string; resume: string } | null };
    assert.match(t.interrupted!.reason, /ログインが切れた/);
    assert.match(t.interrupted!.resume, /--resume 20261218-0430/);
    assert.match(readFileSync(path.join(e.scoreDir, RUN, 'table.md'), 'utf8'), /\*\*中断：/);
    assert.equal(score(e, ['confirm', RUN, '--by', '小鷹', '--accept-skip']).code, 2, '中断した回は確定できない（ますが足りない）');
    // ログインし直して続きから
    rmSync(path.join(e.dir, 'nologin'));
    const r2 = score(e, ['team1', '--resume', RUN]);
    assert.equal(r2.code, 3, r2.out); // pii は記録なし＝判定不能
    assert.equal(cell(e, RUN, 'team1', 'waste')!.value, 1);
    assert.equal(cell(e, RUN, 'team1', 'alarms')!.value, 5);
    assert.equal(JSON.parse(readFileSync(path.join(e.scoreDir, RUN, 'table.json'), 'utf8')).interrupted, null, '続きが済めば中断の印は消える');
    assert.equal(calls(e, /^judge team1 --only/).length, 3, '決まった判定は流し直さない');
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('T11・T18・T19 予行の固定台帳から全項目を採点、制御・帳票の分離と正式確定の拒否', async () => {
  const cfg = JSON.parse(readFileSync(path.join(ROOT, 'ops/score/score-all.json'), 'utf8'));
  const e = setup({ teams: ['team6'] });
  const minute = process.pid % (20 * 60);
  const hhmm = [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join('');
  const base = path.join(ROOT, 'ops/.out/rehearsal');
  const root = path.join(base, 'rehearsal-20260110-' + hhmm);
  mkdirSync(base, { recursive: true });
  mkdirSync(root); // 既存のディレクトリには書き込まない
  try {
    const snap = await makeRehearsalSales(root);
    cfg.delivery = { source: 'aws-snapshot', config: snap.config, ...snap.files, closeTimeoutMin: 1 };
    e.env.SCORE_CONFIG = path.join(root, 'inputs', 'score-all.json');
    writeFileSync(e.env.SCORE_CONFIG, JSON.stringify(cfg));
    e.scoreDir = path.join(root, 'reports', 'score');
    const args = ['team6', '--rehearsal', snap.schedule];
    assert.equal(score(e, args).code, 2, 'TP_SCORE_DIR で予行先を上書きできない');
    delete e.env.TP_SCORE_DIR;
    assert.equal(score(e, ['team6']).code, 2, '予行指定の省略で正式採点を開始できない');
    assert.equal(score(e, ['sales-report']).code, 2, '予行用設定から正式帳票を公開できない');
    assert.equal(score(e, ['team1', '--rehearsal', snap.schedule]).code, 2);
    assert.equal(score(e, ['team6', '--rehearsal', e.env.SCORE_SCHEDULE!]).code, 2, '別の領域の入力を拒否');
    const factors = score(e, ['freeze-sales-factor', '--rehearsal', snap.schedule]);
    assert.equal(factors.code, 0, factors.out);
    assert.deepEqual(JSON.parse(factors.out), JSON.parse(readFileSync(snap.files.factor, 'utf8')));
    const verify = score(e, ['verify-snapshots', '--rehearsal', snap.schedule]);
    assert.equal(verify.code, 0, verify.out);
    assert.deepEqual(JSON.parse(verify.out).teams, ['team6']);
    assert.deepEqual(calls(e, /./), []);
    // 外部の画面・ログだけを模擬し、売上の台帳・日程・係数は通常の検証を通す。
    const pw = path.join(e.dir, 'node_modules/playwright-core');
    mkdirSync(pw, { recursive: true });
    writeFileSync(path.join(pw, 'index.js'), '');
    const hours = [];
    for (let t = Date.parse(CONTEST_TIME.p3.from); t < Date.parse(CONTEST_TIME.p3.to); t += 3600000) {
      hours.push(hr('09', { start: new Date(t).toISOString() }));
    }
    const evidence = e.env.SCORE_EVIDENCE!;
    writeFileSync(evidence, readFileSync(evidence, 'utf8').replace('pii) exit 3', "pii) echo '" + JSON.stringify(hours) + "'"));
    const result = score(e, args);
    assert.equal(result.code, 0, result.out);
    const output = JSON.parse(readFileSync(path.join(e.scoreDir, RUN, 'table.json'), 'utf8'));
    assert.equal(output.rehearsal, true);
    assert.deepEqual(output.teams, ['team6']);
    assert.equal(output.cells.length, 22);
    assert.equal(cell(e, RUN, 'team6', 'sales')?.status, 'VALUE');
    assert.ok(cell(e, RUN, 'team6', 'sales')?.fixedSales);
    assert.equal(output.ranking[0].rankLabel, '参考記録・未確定');
    assert.ok(!existsSync(path.join(e.scoreDir, 'sales-report')));
    assert.deepEqual(calls(e, /^contest /), [], '正式配信の停止・締め・ロック操作なし');
    assert.match(score(e, ['confirm', RUN, '--by', '運営'], { TP_SCORE_DIR: e.scoreDir }).out, /予行/);
    assert.ok(!existsSync(path.join(e.scoreDir, 'FINAL-CONFIRMED')));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('予行（--rehearsal）：team6 だけ・短い夜の時間帯・確定できない', () => {
  const e = setup({ teams: ['team6'] });
  try {
    const sched = path.join(e.dir, 'rehearsal.json');
    writeFileSync(sched, JSON.stringify({ window: { from: '01:00', to: '01:10' }, nights: ['2026-12-18'], scoreAt: '2026-12-18T01:15:00+09:00' }));
    assert.equal(score(e, ['team1', '--rehearsal', sched]).code, 2, 'team1〜5 は止める（大会の負荷配信を止めない）');
    assert.equal(score(e, ['all', '--rehearsal', sched]).code, 2);
    assert.equal(score(e, ['team6', '--rehearsal', sched], { SCORE_NOW: '2026-12-18T01:05:00+09:00' }).code, 2, '予行も短い時間帯が閉じるまで始めない');
    const r = score(e, ['team6', '--rehearsal', sched], { SCORE_NOW: '2026-12-18T01:20:00+09:00' });
    assert.equal(r.code, 3, r.out);
    const id = '20261218-0120';
    assert.equal(JSON.parse(readFileSync(path.join(e.scoreDir, id, 'table.json'), 'utf8')).rehearsal, true, '時刻の後でも予行の印');
    assert.match(score(e, ['confirm', id, '--by', '藤原', '--accept-skip']).out, /予行/);
    assert.ok(!existsSync(path.join(e.scoreDir, 'FINAL-CONFIRMED')));
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('12/11 予行：AWS の確かめの時間切れは「ログインしていない」と分けて出す（始める前は何もせずに止める・証拠の途中は判定不能として書かずに中断）', () => {
  // 待ち時間は bash の起動の速さに合わせる（遅い Windows でも、ふつうの読み取りは時間切れにならず、遅らせたものだけ時間切れになる）
  const t0 = Date.now();
  spawnSync('bash', ['-c', 'true']);
  const unit = Math.max(2, Math.ceil(((Date.now() - t0) / 1000) * 3));
  const e = setup({ teams: ['team1'], timeouts: { loginSec: unit, evidenceSec: unit * 2 } });
  const slow = { FAKE_SLOW_SEC: String(unit * 6) };
  const long = unit * 40_000 + 60_000;
  try {
    const r0 = score(e, ['team1'], { FAKE_SLOW: 'login', ...slow }, long);
    assert.equal(r0.code, 5, r0.out);
    assert.match(r0.out, /AWS の確かめが時間切れ（team1: AWS の確かめが \d+ 秒で終わらない（時間切れ。ログインしていないとは限らない））/);
    assert.match(r0.out, /PC の負荷を下げる.*timeouts を上げる/);
    assert.doesNotMatch(r0.out, /AWS にログインしていない/, '時間切れをログインしていないと言わない');
    assert.ok(!existsSync(path.join(e.scoreDir, RUN)), '回を作らない');
    assert.deepEqual(calls(e, /^(contest|judge)/), [], '負荷配信を止めない・判定しない');
    // 本当にログインしていないときは今までどおり
    writeFileSync(path.join(e.dir, 'nologin'), '');
    assert.match(score(e, ['team1'], {}, long).out, /AWS にログインしていない/);
    rmSync(path.join(e.dir, 'nologin'));
    // 証拠の途中（waste）の時間切れ：判定不能として書かず中断（終了コード 5）、表に時間切れと書く
    const r = score(e, ['team1'], { FAKE_SLOW: 'waste', ...slow }, long);
    assert.equal(r.code, 5, r.out);
    assert.match(r.out, /中断：AWS の読み取りが時間切れで証拠を読めていない（team1: 証拠 waste の読み取りが \d+ 秒で終わらない（時間切れ）。ログインは切れていないかもしれない）/);
    assert.doesNotMatch(r.out, /ログインが切れて/);
    assert.equal(cell(e, RUN, 'team1', 'sale-verdict')!.status, 'PASS', '時間切れの前に読めたますは残す');
    assert.equal(cell(e, RUN, 'team1', 'waste'), undefined, '時間切れを判定不能として書かない');
    assert.equal(cell(e, RUN, 'team1', 'biz-04')!.status, 'PASS', '判定（AWS を使わない）は続ける');
    const t = JSON.parse(readFileSync(path.join(e.scoreDir, RUN, 'table.json'), 'utf8')) as { interrupted: { reason: string; resume: string } | null };
    assert.match(t.interrupted!.reason, /AWS の読み取りが時間切れ.*ログインは切れていないかもしれない/);
    assert.doesNotMatch(t.interrupted!.reason, /ログインが切れた/);
    assert.match(t.interrupted!.resume, /timeouts を上げる.*--resume 20261218-0430/);
    // 速くなったら続きから
    const r2 = score(e, ['team1', '--resume', RUN], {}, long);
    assert.equal(r2.code, 3, r2.out); // pii は記録なし＝判定不能
    assert.equal(cell(e, RUN, 'team1', 'waste')!.value, 1);
    assert.equal(JSON.parse(readFileSync(path.join(e.scoreDir, RUN, 'table.json'), 'utf8')).interrupted, null);
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('待ち時間は score-all.json の timeouts（重い PC：aws 1回 24〜65 秒・login 5分49秒＝前の 120 秒では足りない）', () => {
  const real = JSON.parse(readFileSync(path.join(ROOT, 'ops/score/score-all.json'), 'utf8')) as { timeouts: { loginSec: number; evidenceSec: number } };
  assert.ok(real.timeouts.loginSec >= 600, `loginSec ${real.timeouts.loginSec}`);
  assert.ok(real.timeouts.evidenceSec >= real.timeouts.loginSec, `evidenceSec ${real.timeouts.evidenceSec}`);
  assert.doesNotMatch(readFileSync(path.join(ROOT, 'ops/score/score-all.ts'), 'utf8'), /timeoutMs: 120_000/, '決め打ちの 120 秒に戻さない');
});

test('12/11 予行：画面の判定を流すのに playwright-core が無ければ、始める前に入れ方を出して止める', () => {
  const e = setup({ teams: ['team1'], judges: ['biz-01', 'biz-04', 'biz-14'] });
  try {
    const r = score(e, ['team1']);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /画面の判定（biz-01・biz-14）に要る playwright-core が見つからない/);
    assert.match(r.out, /npm install --prefix "\$HOME\/tp-judge" playwright-core/);
    assert.match(r.out, /export NODE_PATH=/);
    assert.equal(readFileSync(e.log, 'utf8'), '', '何も呼ばない（AWS の確かめも負荷配信を止めるのも）');
    assert.ok(!existsSync(path.join(e.scoreDir, RUN)), '回を作らない');
    // 画面の判定を名指ししない流しは止めない
    assert.equal(score(e, ['team1', '--only', 'biz-04']).code, 0);
    // NODE_PATH で渡せば流れる（ops/judge/ui.ts と同じ探し方）
    const nm = path.join(e.dir, 'pw', 'node_modules', 'playwright-core');
    mkdirSync(nm, { recursive: true });
    writeFileSync(path.join(nm, 'package.json'), JSON.stringify({ name: 'playwright-core', main: 'index.js' }));
    writeFileSync(path.join(nm, 'index.js'), 'module.exports = {};');
    const ok = score(e, ['team1', '--resume', RUN], { NODE_PATH: path.join(e.dir, 'pw', 'node_modules') });
    assert.equal(ok.code, 3, ok.out);
    assert.equal(cell(e, RUN, 'team1', 'biz-01')!.status, 'PASS');
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('画面の判定の一覧（SCREEN_JUDGES）は、ブラウザを使う判定（needUi）と同じ', () => {
  const uses = readdirSync(path.join(ROOT, 'ops/judge/checks')).filter((f) => /^[a-z0-9-]+\.ts$/.test(f) && /needUi\(/.test(readFileSync(path.join(ROOT, 'ops/judge/checks', f), 'utf8'))).map((f) => f.replace(/\.ts$/, '')).sort();
  assert.deepEqual([...SCREEN_JUDGES].sort(), uses);
});


function fixedScoreFixture(e: Env) {
  const cfg = JSON.parse(readFileSync(e.env.SCORE_CONFIG!, 'utf8'));
  cfg.delivery.source = 'aws-snapshot';
  writeFileSync(e.env.SCORE_CONFIG!, JSON.stringify(cfg));
  const indexFile = path.join(e.dir, 'contest/ledger/production-snapshot-index.json');
  const proofFile = path.join(e.dir, 'contest/ledger/production-import.json');
  const days = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'];
  writeFileSync(e.env.SCORE_SCHEDULE!, JSON.stringify({
    window: { from: '00:00', to: '03:00' }, nights: days, scoreAt: '2026-12-18T04:00:00+09:00',
  }));
  const index = {
    schemaVersion: 1, contest: 'c', bucket: 'test-fixed-bucket', owner: '481116707014',
    demandSha256: sha256(readFileSync(cfg.delivery.demands)), manifests: [] as unknown[],
  };
  const ledgers = (cfg.teams as string[]).map((team) => {
    const raw = path.join(e.dir, 'contest/ledger/c-' + team + '.jsonl');
    const digest = sha256(readFileSync(raw));
    const apiId = 'cognito:target' + team;
    const nights = days.map((date) => {
      const runId = 'prod-' + date.replaceAll('-', '') + '-' + team;
      const manifest = {
        key: 'production/c/runs/' + runId + '/manifest.json', versionId: 'manifest-' + runId,
        sha256: sha256(Buffer.from(runId)),
      };
      index.manifests.push({ ...manifest, team, apiId, ...(date === days.at(-1) && {
        ledger: { key: 'production/c/runs/' + runId + '/ledger.jsonl', versionId: 'ledger-' + runId, sha256: digest },
      }) });
      return { date, runId, manifest };
    });
    return { team, apiId, sha256: digest, nights, manifest: nights.at(-1)!.manifest,
      ledger: { key: 'production/c/runs/' + nights.at(-1)!.runId + '/ledger.jsonl',
        versionId: 'ledger-' + nights.at(-1)!.runId, sha256: digest } };
  });
  const indexBytes = Buffer.from(JSON.stringify(index));
  const snapshotIndexSha256 = sha256(indexBytes);
  writeFileSync(indexFile, indexBytes);
  writeFileSync(proofFile, JSON.stringify({ schemaVersion: 1, source: 'aws-snapshot', contest: 'c',
    bucket: index.bucket, owner: index.owner, demandSha256: index.demandSha256,
    snapshotIndexSha256, finalNight: days.at(-1), finalCutoffAt: '2026-12-17T18:00:00Z', ledgers }));
  return { cfg, ledgers, snapshotIndexSha256, proofFile, indexFile };
}

test('AWS の最終固定台帳は PC 停止・ロック待ちを飛ばし、同じ作業台帳と冪等キーを再開で使う', () => {
  const e = setup({ teams: [...roster.executionTeams], lockedLedger: 'team1' });
  try {
    const { ledgers } = fixedScoreFixture(e);
    const original = path.join(e.dir, 'contest/ledger/c-team1.jsonl');
    const immutable = readFileSync(original);
    const verified = score(e, ['verify-snapshots']);
    assert.equal(verified.code, 0, verified.out);
    assert.deepEqual(calls(e, /^contest /), []);
    const r = score(e, ['team1', '--only', 'sales']);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(calls(e, /^contest ctl /), []);
    const command = calls(e, /^contest reconcile /)[0]!;
    assert.match(command, /\.production-close/);
    assert.match(command, /--respect-timed-windows/);
    assert.equal(calls(e, /^contest tally /).length, 1);
    assert.deepEqual(readFileSync(original), immutable);
    assert.ok(cell(e, RUN, 'team1', 'sales')!.evidence.some((record) => record.includes('VersionId ledger-')));
    const marker = path.join(e.dir, '.never-used');
    const work = path.join(e.dir, 'contest/.production-close/c/team1-' + ledgers[0]!.sha256);
    writeFileSync(path.join(work, 'extra-lock-key'), marker);
    const second = score(e, ['team1', '--only', 'sales'], { SCORE_NOW: '2026-12-18T05:00:00+09:00' });
    assert.equal(second.code, 0, second.out);
    assert.equal(readFileSync(path.join(work, 'extra-lock-key'), 'utf8'), marker);
    writeFileSync(path.join(work, 'c-team1.jsonl'), 'work-tampered\n');
    const invalidWork = score(e, ['team1', '--only', 'sales'], { SCORE_NOW: '2026-12-18T05:15:00+09:00' });
    assert.equal(invalidWork.code, 3, invalidWork.out);
    assert.match(cell(e, '20261218-0515', 'team1', 'sales')!.reason!, /照合作業の元台帳/);
    writeFileSync(original, 'tampered\n');
    const invalid = score(e, ['team1', '--only', 'sales'], { SCORE_NOW: '2026-12-18T05:30:00+09:00' });
    assert.equal(invalid.code, 3, invalid.out);
    assert.match(cell(e, '20261218-0530', 'team1', 'sales')!.reason!, /SHA-256/);
    assert.equal(calls(e, /^contest reconcile /).length, 2);
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('正式確定は暫定配点、承認欠落、設定違い、固定台帳欠落を拒み、既存の初期化止めを維持する', () => {
  const teams = [...roster.executionTeams];
  const e = setup({ teams, ledgers: teams, judges: ['biz-04'] });
  try {
    const { cfg, snapshotIndexSha256, ledgers, indexFile } = fixedScoreFixture(e);
    const configFile = e.env.SCORE_CONFIG!;
    const scoreRun = path.join(e.scoreDir, RUN);
    mkdirSync(scoreRun, { recursive: true });
    const items = [...EVIDENCE_ITEMS, 'biz-04'];
    const cells = teams.flatMap((team) => items.map((item) => ({
      team, item, status: ['sale-verdict', 'biz-04'].includes(item) ? 'PASS' : 'VALUE',
      value: item === 'sales' ? 100 : 0,
      ...(item === 'sales' && { detail: { salesOnTime: 50, salesHidden: 25 } }),
      attempts: 1, at: AT, evidence: item === 'sales' ? [
        'snapshot-index-sha256:' + snapshotIndexSha256,
        'source-ledger-sha256:' + ledgers.find((row) => row.team === team)!.sha256,
      ] : [],
    })));
    const tablePath = path.join(scoreRun, 'table.json');
    const writeTable = () => writeFileSync(tablePath, JSON.stringify({ teams, cells, rehearsal: false }));
    writeTable();
    const args = ['confirm', RUN, '--by', '試験運営'];
    const mark = path.join(e.scoreDir, 'FINAL-CONFIRMED');
    const approvalPath = path.join(e.dir, 'score-approval.json');
    const approvalArgs = [...args, '--approval', approvalPath];
    assert.match(score(e, args).out, /配点が決まっていない/);
    cfg.scoring = DECIDED;
    writeFileSync(configFile, JSON.stringify(cfg));
    assert.match(score(e, args).out, /正式採点条件が未承認/);
    writeFileSync(approvalPath, JSON.stringify({ approved: true, approvalId: 'test-evidence',
      configSha256: '0'.repeat(64), snapshotIndexSha256 }));
    assert.match(score(e, approvalArgs).out, /採点設定 SHA-256/);
    const approval = { approved: true, approvalId: 'test-evidence',
      scheduleSourceSha256: sha256(readFileSync(e.env.SCORE_SCHEDULE!)),
      configSha256: sha256(readFileSync(configFile)), snapshotIndexSha256, scoreAt: '2026-12-18T04:00:00+09:00' };
    writeFileSync(approvalPath, JSON.stringify({ ...approval, scoreAt: '2026-12-18T03:30:00+09:00' }));
    assert.match(score(e, approvalArgs).out, /承認された最終採点開始時刻/);
    writeFileSync(approvalPath, JSON.stringify(approval));
    const original = readFileSync(indexFile);
    writeFileSync(indexFile, 'bad');
    assert.match(score(e, approvalArgs).out, /固定台帳を検証できない/);
    writeFileSync(indexFile, original);
    assert.match(score(e, approvalArgs, { SCORE_NOW: '2026-12-18T02:59:59+09:00' }).out, /最終配信/);
    const sale = cells.find((entry) => entry.item === 'sales')!;
    const sourceEvidence = sale.evidence;
    sale.evidence = [];
    writeTable();
    assert.match(score(e, approvalArgs).out, /売上証拠/);
    sale.evidence = sourceEvidence;
    const verdict = cells.find((entry) => entry.item === 'biz-04')!;
    verdict.status = 'SKIP';
    writeTable();
    assert.match(score(e, [...approvalArgs, '--accept-skip']).out, /要判断項目/);
    assert.ok(!existsSync(mark));
    const final = { ...approval, acceptedSkips: [{ team: verdict.team, item: verdict.item }] };
    writeFileSync(approvalPath, JSON.stringify(final));
    const confirmed = score(e, [...approvalArgs, '--accept-skip']);
    assert.equal(confirmed.code, 0, confirmed.out);
    assert.match(readFileSync(mark, 'utf8'), /確定 20261218-0430 試験運営/);
    const written = JSON.parse(readFileSync(tablePath, 'utf8'));
    assert.equal(written.ranking.at(-1).rankLabel, '6位（参考記録・競技対象外）');
    assert.equal(written.ranking.at(-1).officialRank, null);
    assert.equal(written.ranking.at(-1).awardEligible, false);
    assert.equal(written.approval.snapshotIndexSha256, snapshotIndexSha256);
    assert.equal(written.cells.find((entry: Cell) => entry.item === 'sales').value, 75);
  } finally {
    rmSync(e.dir, { recursive: true, force: true });
  }
});

test('採点未確定でもコード統合の判定は独立する', () => {
  const result = evaluateReadiness({
    sourceIntegrated: true, requiredTestsPassed: true, noRequiredFeatureLost: true,
    securityChecksPassed: true, repositoryMergeRequirementsMet: true, scoreRulesApproved: false,
  });
  assert.equal(result.merge.ready, true);
  assert.equal(result.productionLoad.ready, false);
  assert.equal(result.scoreConfirmation.ready, false);
});

test('人の許可だけで実機証跡のない配信を可にしない', () => {
  const result = evaluateReadiness({ productionActivationApproved: true });
  assert.equal(result.productionLoad.ready, false);
  assert.ok(result.productionLoad.missing.includes('productionPreflightPassed'));
  assert.ok(result.productionLoad.missing.includes('duplicateRunTestPassed'));
});

test('台帳を確認できても正式な採点承認なしに確定しない', () => {
  const result = evaluateReadiness({ finalDeliveryCompleted: true, fixedLedgersVerified: true, scoreRulesApproved: false });
  assert.equal(result.scoreConfirmation.ready, false);
  assert.ok(result.scoreConfirmation.missing.includes('scoreRulesApproved'));
});
