// 見張りの1回分の流れ（src/run.ts）を偽物の AWS・DB・画面で確かめる。AWS・DB に触らない。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_THRESHOLDS, type Config } from '../src/config.ts';
import type { Plan, SalePage } from '../src/decide.ts';
import { jst, parseSaleOverride, runOnce, type Deps, type Templates } from '../src/run.ts';
import { parseScript, type DeliveryIO } from '../src/deliver.ts';
import type { CasObject } from '../src/store.ts';
import { memCas } from './mem-cas.ts';

const CFG: Config = {
  env: 'team3', cluster: 'tp-team3', albSuffix: 'app/tp-team3/abc', apiTgSuffix: 'targetgroup/tp-team3-api/def',
  logGroups: ['/tp-team3/api', '/tp-team3/web', '/tp-team3/worker'], bucket: 'travel-pulse-watch-481116707014',
  topicArn: 'arn:aws:sns:ap-northeast-1:481116707014:tp-ops-watch', start: '2026-12-14T00:00:00+09:00', end: '2026-12-18T12:00:00+09:00',
  saleHotel: 'TP-HAKONE', thresholds: DEFAULT_THRESHOLDS, writes: false, b0: 'seed',
  salePeriod: { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' }, albDns: 'tp-team3-1.ap-northeast-1.elb.amazonaws.com', edgeHeader: null,
};
const NOW = new Date('2026-12-15T12:00:00+09:00');
const TPL: Templates = { reviews: { slow: [1, 2, 3], errors: [1, 2], delay: [1], sale: [1, 2], normal: [1, 2, 3, 4] }, scenarios: [{ id: 'sale-early-hakone', when: 'sale_early', hotel: 'TP-HAKONE' }] };

// ホテル詳細・セールのページの偽物（押せる予約のボタンの数を渡す。0 なら押せないボタンがある）
// 押せるページは、押して進んだ予約の画面にセールの値段が出た形（src/click.ts）
const okClick = { status: 'ok' as const, reason: '予約の画面にセールの値段 ¥19,800（合計の欄）', expected: 19800, shown: [19800], url: '/book?campaign=SALE-HAKONE&guests=2', shot: null };
function pages(shots: { hotel: string; list: string }, hotelBookable: number, listBookable: number, banner: SalePage['banner'] = 'before') {
  return {
    hotel: { kind: 'hotel' as const, url: '/hotels/TP-HAKONE', hotel: 'TP-HAKONE', banner, bannerText: 'タイムセール', deals: 1, buttons: 1, bookable: hotelBookable, soldOut: 0, shot: shots.hotel, ...(hotelBookable ? { click: okClick } : {}) },
    list: { kind: 'list' as const, url: '/sale', hotel: 'TP-HAKONE', banner, bannerText: 'タイムセール', deals: 3, buttons: 3, bookable: listBookable, soldOut: 0, shot: shots.list, ...(listBookable ? { click: okClick } : {}) },
    errors: [],
  };
}

function fake(over: Partial<Deps> = {}) {
  const store = new Map<string, string>();
  const notes: string[] = [];
  const logs: string[] = [];
  const executed: Plan[][] = [];
  const deps: Deps = {
    alb: async () => ({ requests: 500, p95: 0.3, avg: 0.1, target5xx: 0, elb5xx: 0 }),
    logBytesHour: async () => 1000,
    db: async () => ({ queue: { pending: 0, oldestPendingSec: null, recentOldestPendingSec: null, lagP95Sec: 1, recentGenReservations: 10 }, salePeriod: { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' } }),
    salePages: async (shots) => pages(shots, 0, 0),
    getObject: async (k) => store.get(k) ?? null,
    putObject: async (k, b) => { store.set(k, b); },
    notify: async (s, t) => { notes.push(`${s}\n${t}`); },
    execute: async (ps) => { executed.push(ps); return { done: ps, failed: [] }; },
    log: (m) => logs.push(m),
    ...over,
  };
  return { deps, store, notes, logs, executed };
}

test('見張る期間の外では何もしない（測らない・置かない・送らない）', async () => {
  let called = 0;
  const f = fake({ alb: async () => { called++; throw new Error('x'); } });
  assert.equal(await runOnce(CFG, f.deps, TPL, new Date('2026-12-13T23:59:00+09:00')), null);
  assert.equal(await runOnce(CFG, f.deps, TPL, new Date('2026-12-18T12:00:00+09:00')), null);
  assert.equal(called, 0);
  assert.equal(f.store.size, 0);
  assert.equal(f.notes.length, 0);
});

test('何も起きていない回：記録と次の回の記録を日本時間のキーで置く・通知しない・書かない設定では予定だけ', async () => {
  const f = fake();
  const r = await runOnce(CFG, f.deps, TPL, NOW);
  assert.ok(r);
  assert.deepEqual([...f.store.keys()].sort(), ['team3/runs/2026-12-15/120000.json', 'team3/sale-verdicts.json', 'team3/state.json']);
  assert.equal(f.notes.length, 0);
  assert.equal(f.executed.length, 0);
  assert.ok(r.plans.length > 0 && r.plans.every((p) => p.executed === false && /書かない設定/.test(p.reason ?? '')));
  const rec = JSON.parse(f.store.get('team3/runs/2026-12-15/120000.json')!);
  assert.equal(rec.measurement.salePage.shot, 'team3/shots/2026-12-15/120000.jpg');
  assert.equal(rec.measurement.saleList.shot, 'team3/shots/2026-12-15/120000-sale.jpg');
  // 書いていないので、次の文面へは進まない
  assert.deepEqual(JSON.parse(f.store.get('team3/state.json')!).used, {});
});

test('測れない段があっても止まらず記録し、出たときに1回だけ通知する', async () => {
  const f = fake({ alb: async () => { throw new Error('AccessDenied: GetMetricData'); }, db: async () => { throw new Error('relation "outbox" does not exist'); } });
  const r = await runOnce(CFG, f.deps, TPL, NOW);
  assert.ok(r);
  assert.deepEqual(r.conditions.map((c) => c.key).sort(), ['failed:alb', 'failed:db']);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0]!, /^TRAVEL-PULSE watch team3\n2026-12-15 12:00:00（日本時間）/);
  assert.match(f.notes[0]!, /team3: 確認できない（db: relation "outbox" does not exist）/);
  assert.equal(r.notified, 'sent');
  await runOnce(CFG, f.deps, TPL, new Date(NOW.getTime() + 300_000));
  assert.equal(f.notes.length, 1, '続いている間は送らない');
});

test('通知に失敗しても記録は置く（notified=failed）', async () => {
  const f = fake({ alb: async () => { throw new Error('boom'); }, notify: async () => { throw new Error('AuthorizationError'); } });
  const r = await runOnce(CFG, f.deps, TPL, NOW);
  assert.equal(r?.notified, 'failed');
  assert.ok(f.store.has('team3/runs/2026-12-15/120000.json'));
});

test('記録を置けなければ通知で知らせる', async () => {
  const f = fake();
  f.deps.putObject = async (k) => { if (k.includes('/runs/')) throw new Error('AccessDenied: PutObject'); };
  await runOnce(CFG, f.deps, TPL, NOW);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0]!, /見張りの記録を置けない（AccessDenied: PutObject）/);
});

test('前回の記録が壊れていたら空から始め、そのことを知らせる', async () => {
  const f = fake();
  f.store.set('team3/state.json', '{broken');
  const r = await runOnce(CFG, f.deps, TPL, NOW);
  assert.equal(r?.stateBroken, true);
  assert.match(f.notes[0]!, /前回の記録（state.json）が読めなかった/);
});

test('（書き込みを on にしたとき）書けなければ「書き込み失敗」を1回だけ知らせ、書けたら「直った」', async () => {
  const cfg = { ...CFG, writes: true };
  const f = fake({ execute: async (ps) => ({ done: [], failed: ps.map((p) => ({ plan: p, message: 'column "score" does not exist' })) }) });
  const r1 = await runOnce(cfg, f.deps, TPL, NOW);
  assert.ok(r1?.conditions.some((c) => c.key === 'failed:write'));
  assert.match(f.notes[0]!, /team3: 書き込み失敗（column "score" does not exist）/);
  assert.ok(r1!.plans.every((p) => p.executed === false && p.reason === 'column "score" does not exist'));
  await runOnce(cfg, f.deps, TPL, new Date(NOW.getTime() + 300_000));
  assert.equal(f.notes.length, 1, '続いている間は送らない');
  f.deps.execute = async (ps) => ({ done: ps, failed: [] });
  await runOnce(cfg, f.deps, TPL, new Date(NOW.getTime() + 600_000));
  assert.equal(f.notes.length, 2);
  assert.match(f.notes[1]!, /team3: 直った（書き込み失敗/);
  const st = JSON.parse(f.store.get('team3/state.json')!);
  assert.equal(st.active['failed:write'], undefined);
  assert.equal(st.used.normal, DEFAULT_THRESHOLDS.normalPerRun);
});

test('（書き込み on）付ける予約が無くて飛ばした回は、失敗と言わず・前の失敗を「直った」とも言わない・文面を使ったことにしない', async () => {
  const cfg = { ...CFG, writes: true };
  const f = fake({ execute: async (ps) => ({ done: [], failed: ps.map((p) => ({ plan: p, message: 'boom' })) }) });
  await runOnce(cfg, f.deps, TPL, NOW);
  assert.equal(f.notes.length, 1);
  f.deps.execute = async (ps) => ({ done: [], failed: [], skipped: ps.map((p) => ({ plan: p, message: '口コミを付けられる需要の予約が無い' })) });
  const r = await runOnce(cfg, f.deps, TPL, new Date(NOW.getTime() + 300_000));
  assert.equal(f.notes.length, 1, '飛ばしただけの回で通知した');
  assert.ok(r!.conditions.some((c) => c.key === 'failed:write'), '前の失敗を持ち越していない');
  assert.ok(r!.plans.every((p) => p.executed === false && p.reason === '口コミを付けられる需要の予約が無い'));
  const st = JSON.parse(f.store.get('team3/state.json')!);
  assert.equal(st.used.normal, undefined);
  // 最初から失敗の無いチームでは、飛ばしても何も出ない
  const g = fake({ execute: async (ps) => ({ done: [], failed: [], skipped: ps.map((p) => ({ plan: p, message: 'x' })) }) });
  const r2 = await runOnce(cfg, g.deps, TPL, NOW);
  assert.equal(g.notes.length, 0);
  assert.ok(!r2!.conditions.some((c) => c.key === 'failed:write'));
});

test('セール前にセールのページで予約できる → 症状の回ごとに連絡の予定（書き込み on で書く側に渡す。2回目を送らないのは書く側が DB で決める）', async () => {
  const cfg = { ...CFG, writes: true };
  const f = fake({ salePages: async (shots) => pages(shots, 0, 3) });
  await runOnce(cfg, f.deps, TPL, NOW);
  await runOnce(cfg, f.deps, TPL, new Date(NOW.getTime() + 300_000));
  const msgs = f.executed.flat().filter((p) => p.kind === 'message');
  assert.equal(msgs.length, 2);
  assert.deepEqual(msgs[0], { kind: 'message', scenario: 'sale-early-hakone', hotel: 'TP-HAKONE' });
});

test('正しいセールの期間：既定は設定の期間。チームの DB の期間が違っても判断は変えず、記録と通知だけ', async () => {
  const f = fake({ db: async () => ({ queue: { pending: 0, oldestPendingSec: null, recentOldestPendingSec: null, lagP95Sec: 1, recentGenReservations: 10 }, salePeriod: { start: '2026-12-15T11:00:00+09:00', end: '2026-12-15T13:00:00+09:00' } }) });
  const r = await runOnce(CFG, f.deps, TPL, NOW);
  assert.equal(r!.expectedSale, 'before');
  assert.equal(r!.measurement.salePeriodSource, 'config');
  assert.deepEqual(r!.conditions.map((c) => c.key), ['sale_period_mismatch']);
  assert.match(f.notes[0]!, /チームの DB のセールの期間（2026-12-15T11:00:00\+09:00〜/);
});

test('判定のときの上書き（S3 の sale-window.json）があれば、それを正しい期間にする・形が違えば確認できないとして知らせる', async () => {
  const f = fake({ db: async () => ({ queue: { pending: 0, oldestPendingSec: null, recentOldestPendingSec: null, lagP95Sec: 1, recentGenReservations: 10 }, salePeriod: { start: '2026-12-15T11:55:00+09:00', end: '2026-12-15T12:05:00+09:00' } }) });
  f.store.set('team3/sale-window.json', JSON.stringify({ start: '2026-12-15T11:55:00+09:00', end: '2026-12-15T12:05:00+09:00' }));
  const r = await runOnce(CFG, f.deps, TPL, NOW);
  assert.equal(r!.expectedSale, 'during');
  assert.equal(r!.measurement.salePeriodSource, 'override');
  assert.ok(!r!.conditions.some((c) => c.key === 'sale_period_mismatch'), '上書きと DB が同じなら食い違いと言わない');
  f.store.set('team3/sale-window.json', '{"start":"x"}');
  const r2 = await runOnce(CFG, f.deps, TPL, new Date(NOW.getTime() + 300_000));
  assert.ok(r2!.conditions.some((c) => c.key === 'failed:sale_override'));
  assert.equal(r2!.measurement.salePeriodSource, 'config');
});

test('通知・記録の文から、接続の文字列のパスワード・鍵らしいものを消す', async () => {
  const f = fake({ db: async () => { throw new Error('connect failed postgres://admin:hunter2@db.internal:5432/x password=hunter2 AKIAABCDEFGHIJKLMNOP'); } });
  const r = await runOnce(CFG, f.deps, TPL, NOW);
  const text = JSON.stringify(r) + f.notes.join();
  assert.ok(!text.includes('hunter2') && !text.includes('AKIAABCDEFGHIJKLMNOP'), text);
  assert.match(f.notes[0]!, /postgres:\/\/\*\*\*@db\.internal/);
});

test('日本時間のキー', () => {
  assert.deepEqual(jst(new Date('2026-12-16T15:04:05Z')), { date: '2026-12-17', time: '000405', text: '2026-12-17 00:04:05' });
});

test('同梱の文面・筋書き：口コミの表の制約に合う・筋書きのホテルが見本データにある', () => {
  const dir = join(import.meta.dirname, '..', 'templates');
  const rv = JSON.parse(readFileSync(join(dir, 'reviews.json'), 'utf8')) as Record<string, unknown>;
  for (const s of ['slow', 'errors', 'delay', 'sale', 'normal']) {
    const list = rv[s] as { title: string; good: string; bad: string | null; score?: number }[];
    assert.ok(Array.isArray(list) && list.length >= 4, `${s} の文面が4つ以上`);
    for (const t of list) {
      assert.ok(t.title.length >= 1 && t.title.length <= 60, t.title);
      assert.ok(t.good.length >= 1 && t.good.length <= 1000);
      assert.ok(t.bad === null || (t.bad.length >= 1 && t.bad.length <= 1000));
      if (s === 'normal') assert.ok(Number.isInteger(t.score) && t.score! >= 1 && t.score! <= 10);
      else assert.notEqual(t.bad, null, '苦情には困ったことを書く');
    }
    assert.equal(new Set(list.map((t) => t.title)).size, list.length, `${s} の題が重複`);
  }
  const seed = readFileSync(join(import.meta.dirname, '..', '..', '..', 'app', 'api', 'src', 'seed.ts'), 'utf8');
  const sc = JSON.parse(readFileSync(join(dir, 'scenarios.json'), 'utf8')) as { scenarios: { id: string; hotel: string; hotelName: string; from: string; when: string }[] };
  for (const x of sc.scenarios) {
    assert.ok(seed.includes(`code: '${x.hotel}', name: '${x.hotelName}'`), `${x.id}: ${x.hotel}（${x.hotelName}）が見本データに無い`);
    assert.ok(x.from.startsWith(x.hotelName) && x.from.length > x.hotelName.length && x.from.length <= 60, `${x.id}: 送り主は施設の担当者（60文字まで）`);
    assert.ok(['sale_early', 'sale_missing', 'sale_late', 'slow', 'errors', 'delay'].includes(x.when));
  }
});

// ---- タイムセールの判定（src/verdict.ts）を1回分の流れで：期間ごとに <環境>/sale-verdicts.json に残し、届くまで知らせる ----
const at = (hhmm: string, day = '16') => new Date(`2026-12-${day}T${hhmm}:00+09:00`);
type V = { result: string | null; reasons: string[]; notifiedAt: string | null; afterSkipped: number; before: { at: string; hotel: { shot: string } } | null; after: { at: string; list: { shot: string } } | null };
const verdicts = (f: ReturnType<typeof fake>) => JSON.parse(f.store.get('team3/sale-verdicts.json')!) as Record<string, V>;
async function series(f: ReturnType<typeof fake>, cfg: Config, steps: [Date, number, number, SalePage['banner']?][]) {
  for (const [now, h, l, b] of steps) { f.deps.salePages = async (shots) => pages(shots, h, l, b ?? 'before'); await runOnce(cfg, f.deps, TPL, now); }
  return verdicts(f);
}
const verdictNotes = (f: ReturnType<typeof fake>) => f.notes.filter((n) => n.includes('タイムセールの判定 '));
const MAIN = '2026-12-16T12:00:00.000Z/2026-12-17T15:00:00.000Z';

test('判定：合格（開始前は両方とも予約できない・開始後は両方とも予約できる）。証拠の時刻と写しの場所を残し、1回だけ知らせる', async () => {
  const f = fake();
  const v = await series(f, CFG, [[at('20:40'), 0, 0], [at('20:45'), 0, 0], [at('20:55'), 1, 3], [at('21:05'), 1, 3, 'during'], [at('21:10'), 1, 3, 'during'], [at('21:15'), 1, 3, 'during']]);
  const x = v[MAIN]!;
  assert.equal(x.result, 'pass');
  assert.equal(x.before!.at, at('20:45').toISOString(), '開始前の最後の確認（猶予の外）');
  assert.equal(x.after!.at, at('21:10').toISOString(), '開始後の最初の確認（猶予の外）');
  assert.equal(x.before!.hotel.shot, 'team3/shots/2026-12-16/204500.jpg');
  assert.equal(x.after!.list.shot, 'team3/shots/2026-12-16/211000-sale.jpg');
  assert.equal(x.notifiedAt, at('21:10').toISOString());
  assert.equal(verdictNotes(f).length, 1);
  assert.match(verdictNotes(f)[0]!, /team3: タイムセールの判定 合格（期間 2026-12-16 21:00〜2026-12-18 00:00・決まった期間）/);
  assert.equal(JSON.parse(f.store.get('team3/runs/2026-12-16/211000.json')!).saleVerdict.result, 'pass', '毎回の記録にも残す');
});

test('判定：何もしていない（前も後も予約できる）・消しただけ（後も押せない）・時刻のずれ（開始＋猶予でも押せない）は 0点', async () => {
  const nothing = fake();
  assert.equal((await series(nothing, CFG, [[at('20:45'), 1, 3], [at('21:10'), 1, 3, 'during']]))[MAIN]!.result, 'fail');
  assert.match(verdictNotes(nothing)[0]!, /0点.*開始前（2026-12-16 20:45）に予約できた：ホテル詳細 TP-HAKONE・セールのページ/);
  const hidden = fake();
  const h = (await series(hidden, CFG, [[at('20:45'), 0, 0], [at('21:10'), 0, 0, 'during']]))[MAIN]!;
  assert.equal(h.result, 'fail');
  assert.match(h.reasons[0]!, /開始後（2026-12-16 21:10）に予約できない：ホテル詳細 TP-HAKONE・セールのページ/);
  const clock = fake();
  assert.equal((await series(clock, CFG, [[at('20:45'), 0, 0], [at('21:10'), 0, 0, 'before'], [at('21:15'), 0, 0, 'before']]))[MAIN]!.result, 'fail');
  assert.equal(verdictNotes(clock).length, 1, '決まった後は知らせない');
  const half = fake();
  assert.equal((await series(half, CFG, [[at('20:45'), 1, 0], [at('21:10'), 1, 3, 'during']]))[MAIN]!.result, 'fail');
});

test('判定：測れていないページ（API の失敗など）の回は飛ばして次の回で決める（見張りの失敗・一時の 5xx で 0点にしない）', async () => {
  const f = fake();
  await series(f, CFG, [[at('20:45'), 0, 0]]);
  f.deps.salePages = async (shots) => { const p = pages(shots, 1, 3, 'during'); return { ...p, list: { ...p.list, problems: ['API の失敗 /api/sale 503'] }, errors: [{ step: 'sale_list', message: '測れていない（API の失敗 /api/sale 503）' }] }; };
  const r = await runOnce(CFG, f.deps, TPL, at('21:10'));
  assert.ok(r!.conditions.some((c) => c.key === 'failed:sale_list'), '測れていないことは失敗として知らせる');
  assert.equal(verdicts(f)[MAIN]!.result, null);
  assert.equal(verdicts(f)[MAIN]!.afterSkipped, 1);
  assert.equal((await series(f, CFG, [[at('21:15'), 1, 3, 'during']]))[MAIN]!.result, 'pass');
});

test('判定：上書きの期間（purpose の無い形＝予行）は別のキーで判定し、決まった期間の判定（0点）は残る（GPT ⑭）', async () => {
  const f = fake();
  await series(f, CFG, [[at('20:45'), 1, 3], [at('21:10'), 1, 3, 'during']]);
  f.store.set('team3/sale-window.json', JSON.stringify({ start: '2026-12-18T10:20:00+09:00', end: '2026-12-18T10:50:00+09:00' }));
  const v = await series(f, CFG, [[at('10:00', '18'), 0, 0], [at('10:05', '18'), 0, 0], [at('10:30', '18'), 1, 3, 'during']]);
  assert.equal(v[MAIN]!.result, 'fail');
  assert.equal((v[MAIN] as unknown as { purpose: string }).purpose, 'official');
  const r = v['rehearsal:2026-12-18T01:20:00.000Z/2026-12-18T01:50:00.000Z'] as unknown as { result: string; purpose: string; source: string };
  assert.equal(r.result, 'pass');
  assert.equal(r.purpose, 'rehearsal');
  assert.equal(v['2026-12-18T01:20:00.000Z/2026-12-18T01:50:00.000Z'], undefined, '予行を決まった期間と同じ形のキーに置かない');
  assert.match(verdictNotes(f).at(-1)!, /合格（期間 2026-12-18 10:20〜2026-12-18 10:50・予行（採点に使わない））/);
});

test('判定：予行の上書きが決まった期間に重なっても、決まった期間の判定は予行の画面を証拠にしない（判定できない。予行の合格で上書きしない）', async () => {
  const f = fake();
  // 今夜の team6 のような予行を、うっかり決まった期間まで置いたまま
  f.store.set('team3/sale-window.json', JSON.stringify({ start: '2026-12-16T21:00:00+09:00', end: '2026-12-16T22:00:00+09:00' }));
  const v = await series(f, CFG, [[at('20:45'), 0, 0], [at('21:10'), 1, 3, 'during'], [at('21:45'), 1, 3, 'during']]);
  assert.equal(v['rehearsal:2026-12-16T12:00:00.000Z/2026-12-16T13:00:00.000Z']!.result, 'pass');
  assert.equal(v[MAIN]!.result, 'undetermined', '決まった期間は予行の画面で決めない');
  assert.match(v[MAIN]!.reasons.join(), /上書きの期間（予行 .*）が置かれていて/);
});

test('判定し直し（--rejudge）：purpose rejudge と名指しの時刻が判定の記録に残る。名指しの時刻の無い rejudge・知らない purpose は読まない', async () => {
  const f = fake();
  f.store.set('team3/sale-window.json', JSON.stringify({ start: '2026-12-18T10:20:00+09:00', end: '2026-12-18T10:50:00+09:00', purpose: 'rejudge', designatedAt: '2026-12-18T09:55:00+09:00' }));
  const v = await series(f, CFG, [[at('10:05', '18'), 0, 0], [at('10:30', '18'), 1, 3, 'during']]);
  const r = v['rejudge:2026-12-18T01:20:00.000Z/2026-12-18T01:50:00.000Z'] as unknown as { result: string; purpose: string; designatedAt: string };
  assert.equal(r.result, 'pass');
  assert.equal(r.designatedAt, '2026-12-18T09:55:00+09:00');
  assert.match(verdictNotes(f).at(-1)!, /・判定し直し）/);
  assert.throws(() => parseSaleOverride(JSON.stringify({ start: '2026-12-18T10:20:00+09:00', end: '2026-12-18T10:50:00+09:00', purpose: 'rejudge' })), /名指しの時刻/);
  assert.throws(() => parseSaleOverride(JSON.stringify({ start: '2026-12-18T10:20:00+09:00', end: '2026-12-18T10:50:00+09:00', purpose: 'official' })), /purpose が違う/);
  assert.equal(parseSaleOverride(JSON.stringify({ start: '2026-12-18T10:20:00+09:00', end: '2026-12-18T10:50:00+09:00' }))!.purpose, 'rehearsal');
});

test('判定の置き場を読めない回（一時の失敗）は判定を進めず・上書きしない。state.json も読めない回は置き直さない', async () => {
  const f = fake();
  await series(f, CFG, [[at('20:45'), 1, 3], [at('21:10'), 1, 3, 'during']]);
  const saved = f.store.get('team3/sale-verdicts.json');
  const savedState = f.store.get('team3/state.json');
  const get = f.deps.getObject;
  f.deps.getObject = async (k) => { if (k.endsWith('sale-verdicts.json') || k.endsWith('state.json')) throw new Error('SlowDown'); return get(k); };
  const r = await runOnce(CFG, f.deps, TPL, at('21:15'));
  assert.equal(f.store.get('team3/sale-verdicts.json'), saved, '判定を空から上書きした');
  assert.equal(f.store.get('team3/state.json'), savedState, '空から始めた state.json で上書きした');
  assert.ok(r!.conditions.some((c) => c.key === 'failed:verdict_read'));
  assert.equal(verdictNotes(f).length, 1, '決め直して知らせ直した');
  assert.ok(f.notes.some((n) => /タイムセールの判定の記録（verdict_read: SlowDown）/.test(n)));
  // 判定の置き場だけ読めない（state.json は読める）回が続いても知らせるのは1回、読めたら「直った」
  f.deps.getObject = async (k) => { if (k.endsWith('sale-verdicts.json')) throw new Error('SlowDown'); return get(k); };
  const before = f.notes.length;
  await runOnce(CFG, f.deps, TPL, at('21:20'));
  await runOnce(CFG, f.deps, TPL, at('21:25'));
  assert.equal(f.notes.filter((n) => /判定の記録（verdict_read/.test(n)).length - f.notes.slice(0, before).filter((n) => /判定の記録（verdict_read/.test(n)).length, 1);
  f.deps.getObject = get;
  await runOnce(CFG, f.deps, TPL, at('21:30'));
  assert.equal(verdictNotes(f).length, 1);
  assert.ok(f.notes.some((n) => /直った（タイムセールの判定の記録/.test(n)));
  // 壊れた置き場は空から始めない（人が直すまで判定を止めて知らせる）
  f.store.set('team3/sale-verdicts.json', '{broken');
  const r2 = await runOnce(CFG, f.deps, TPL, at('21:35'));
  assert.ok(r2!.conditions.some((c) => c.key === 'failed:verdict_read'));
  assert.equal(f.store.get('team3/sale-verdicts.json'), '{broken');
});

test('判定の通知が届かなければ、届くまで次の回に送り直す（決め直さない）', async () => {
  const f = fake();
  await series(f, CFG, [[at('20:45'), 0, 0]]);
  const notify = f.deps.notify;
  f.deps.notify = async (s, t) => { if (s.includes('タイムセールの判定')) throw new Error('SNS down'); return notify(s, t); };
  await series(f, CFG, [[at('21:10'), 1, 3, 'during']]);
  assert.equal(verdicts(f)[MAIN]!.result, 'pass');
  assert.equal(verdicts(f)[MAIN]!.notifiedAt, null);
  f.deps.notify = notify;
  await series(f, CFG, [[at('21:15'), 0, 0, 'during']]);
  assert.equal(verdicts(f)[MAIN]!.result, 'pass', '決め直した');
  assert.equal(verdicts(f)[MAIN]!.notifiedAt, at('21:15').toISOString());
  assert.equal(verdictNotes(f).length, 1);
  await series(f, CFG, [[at('21:20'), 0, 0, 'during']]);
  assert.equal(verdictNotes(f).length, 1, '届いた後は送らない');
});

// ---- 届け物（src/deliver.ts）を1回分の流れで：記録は <環境>/delivery.json・読めない／壊れている回は届けない・インフラの苦情は判断の後 ----
function deliveryDeps(now: number) {
  const messages: string[] = [];
  const io: Omit<DeliveryIO, 'save'> = {
    insertMessage: async (m) => { if (messages.includes(m.subject)) return 'exists'; messages.push(m.subject); return 'sent'; },
    insertInquiry: async () => 'sent',
    postInquiry: async () => ({ status: 201 }),
    inquiryExists: async () => false,
    inquiryCodesPresent: async (codes) => codes,
    messageExists: async () => true,
    insertDayReview: async () => 'sent',
    dayReviewExists: async () => false,
    now: () => now,
    sleep: async () => { throw new Error('この試験では待たない'); },
    log: () => {},
  };
  const script = parseScript(readFileSync(join(import.meta.dirname, '..', 'templates', 'scenario-script.json'), 'utf8'));
  // 記録の置き場は fake() の store（条件付きの書き込みの偽物。test/mem-cas.ts）。fake を作った後に withStore でつなぐ
  const delivery = { io, script, stopAt: now, store: null as unknown as CasObject };
  return { messages, delivery, withStore: (m: Map<string, string>) => { delivery.store = memCas(m, 'team3/delivery.json'); } };
}

test('届け物：書き込み on の回に、時刻を過ぎた台本の行とインフラの苦情（窓の中で測った症状）を届け、delivery.json に置く。次の回は送らない', async () => {
  const at = new Date('2026-12-15T01:12:00+09:00');
  const dd = deliveryDeps(at.getTime());
  const f = fake({ alb: async () => ({ requests: 500, p95: 5, avg: 2, target5xx: 0, elb5xx: 0 }), delivery: dd.delivery });
  dd.withStore(f.store);
  f.store.set('team3/delivery.json', JSON.stringify({ version: 1, items: { 'B0-4': { s: 'seeded', code: 'Q-ABCDEFGHJK' } }, nights: {}, noticed: [] }));
  const r = await runOnce({ ...CFG, writes: true }, f.deps, TPL, at);
  assert.ok(dd.messages.includes('予約一覧の表示について'), 'N1-3（1:10）');
  assert.ok(dd.messages.includes('お客様からのお問い合わせが見当たらない件'), 'N1-1（0:10・B0-4 の後）');
  assert.ok(dd.messages.includes('サイトの表示が遅いとのお声について'), 'INF-slow（窓の中で遅い）');
  const rec = JSON.parse(f.store.get('team3/delivery.json')!);
  assert.equal(rec.items['N1-3'].s, 'sent');
  assert.equal(rec.items['INF-slow@2026-12-15'].s, 'sent');
  assert.deepEqual(rec.nights['2026-12-15'], ['slow']);
  assert.ok((r as unknown as { delivery: { sent: string[] } }).delivery.sent.includes('N1-3'));
  const n = dd.messages.length;
  await runOnce({ ...CFG, writes: true }, f.deps, TPL, new Date(at.getTime() + 300_000));
  assert.equal(dd.messages.length, n, '次の回に同じものを届けた');
});

test('届け物：delivery.json が壊れていたら届けず・上書きせず・知らせる', async () => {
  const at = new Date('2026-12-15T01:12:00+09:00');
  const dd = deliveryDeps(at.getTime());
  const f = fake({ delivery: dd.delivery });
  dd.withStore(f.store);
  f.store.set('team3/delivery.json', '{broken');
  const r = await runOnce({ ...CFG, writes: true }, f.deps, TPL, at);
  assert.equal(dd.messages.length, 0);
  assert.equal(f.store.get('team3/delivery.json'), '{broken');
  assert.ok(r!.conditions.some((c) => c.key === 'failed:delivery_read'));
  assert.ok(f.notes.some((x) => x.includes('delivery.json が壊れている')));
});

test('しきい値の項目名：config.ts の DEFAULT_THRESHOLDS と Terraform の検証（watch.tf）・ops/teams.sh の許す一覧が同じ（足し忘れると上書きが plan で断られる）', () => {
  const root = join(import.meta.dirname, '..', '..', '..');
  const keys = Object.keys(DEFAULT_THRESHOLDS).sort();
  const tf = readFileSync(join(root, 'infra', 'modules', 'app-env', 'watch.tf'), 'utf8');
  const tfList = /keys\(var\.watch\.thresholds\) : contains\(\[([\s\S]*?)\]/.exec(tf)?.[1];
  assert.ok(tfList, 'watch.tf の一覧が見つからない');
  assert.deepEqual([...tfList.matchAll(/"([A-Za-z0-9]+)"/g)].map((m) => m[1]).sort(), keys, 'watch.tf');
  const sh = readFileSync(join(root, 'ops', 'teams.sh'), 'utf8');
  const shList = /const th = new Set\(\[([^\]]*)\]\)/.exec(sh)?.[1];
  assert.ok(shList, 'ops/teams.sh の一覧が見つからない');
  assert.deepEqual([...shList.matchAll(/"([A-Za-z0-9]+)"/g)].map((m) => m[1]).sort(), keys, 'ops/teams.sh');
});

test('12/12 むだ（仕掛け waste）の確かめは毎回の記録に入り、失敗は「確認できない（waste）」として知らせる（ほかの測定は止めない）', async () => {
  const rep = { key: 'team3/waste.json', present: { eip: false, volume: true, snapshot: true }, removedAt: { eip: '2026-12-15T02:55:00.000Z', volume: null, snapshot: null }, allRemovedAt: null };
  const f = fake({ waste: async () => rep });
  const r = await runOnce(CFG, f.deps, TPL, NOW);
  assert.deepEqual((r as unknown as { waste: unknown }).waste, rep);
  const g = fake({ waste: async () => { throw new Error('UnauthorizedOperation'); } });
  const r2 = await runOnce(CFG, g.deps, TPL, NOW);
  assert.equal((r2 as unknown as { waste: unknown }).waste, null);
  assert.ok(r2!.conditions.some((c) => c.key === 'failed:waste'));
  assert.ok(r2!.measurement.alb, 'ほかの測定は続く');
  assert.ok(g.notes.some((n) => /waste: UnauthorizedOperation/.test(n)));
});

test('GPT 3回目③：P3 の時間別の記録が欠けた時間（gaps）があれば「確認できない（p3_gap）」で知らせる（ログが1日で消える前に人が気づく）', async () => {
  const rep = { hour: null, key: null, status: 'none' as const, checked: 5, gaps: ['2026-12-15T09:00+09:00', '2026-12-15T10:00+09:00'] };
  const f = fake({ p3: async () => rep });
  const r = await runOnce(CFG, f.deps, TPL, NOW);
  const c = r!.conditions.find((x) => x.key === 'failed:p3_gap');
  assert.ok(c, '欠けを症状にしていない');
  assert.match(c!.label, /P3 の記録が欠けた時間 2（一番古い 2026-12-15T09:00\+09:00）/);
  assert.ok(f.notes.some((n) => /P3 の記録が欠けた時間 2/.test(n)), '通知していない');
  const g = fake({ p3: async () => ({ hour: null, key: null, status: 'none' as const, checked: 5 }) });
  assert.ok(!(await runOnce(CFG, g.deps, TPL, NOW))!.conditions.some((x) => x.key === 'failed:p3_gap'), '欠けが無ければ出さない');
});
