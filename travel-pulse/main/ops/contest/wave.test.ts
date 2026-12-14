// 配信の時刻・通信・台帳の試験。外部サービスと接続しない。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cancelSender, createTimedDemandCursor, idemKey, io, ledgerRow, readLedger, readLedgerRows, reconcile, runDemands,
  type DeliveryMetric, type OfficialDeliveryEvent, type RunConfig, type TransportRequest,
  type WaveInput, type WaveRow,
} from './contest-lib.ts';

const iso = (ms: number) => new Date(ms).toISOString();
const start = Date.parse('2026-12-15T00:00:00+09:00');
const finish = start + 10_800_000;
const name = (n: number) => 'D' + String(n).padStart(6, '0');
function booking(n: number, offset = 300_000): WaveRow {
  const id = name(n);
  const common = { hotel: 'TP', room: 'STD', checkIn: '2027-02-01', nights: 1, guests: 2 };
  return {
    demand: { ...common, id, kind: 'book', notBefore: iso(start + offset), notAfter: iso(finish) },
    meta: { ...common, demandId: id, kind: 'book', revenueKind: 'normal', inventoryPool: 'day1-normal', roomTypeName: 'Standard',
      scoringPriceYen: '10000', expectedChargeYen: '10000', day: 1, requestMode: 'normal-booking', stage: 'normal',
      stageEndOffsetMs: 1_200_000, scheduledOffsetMs: offset, notBefore: iso(start), notAfter: iso(finish) },
  };
}
function cancel(n: number, offset: number, target: number): WaveRow {
  const { demand, meta } = booking(n, offset);
  return {
    demand: { id: demand.id, kind: 'cancel', notBefore: demand.notBefore, notAfter: demand.notAfter, target: name(target) },
    meta: { ...meta, kind: 'cancel', requestMode: 'cancellation', targetDemandId: name(target), scoringPriceYen: '0', expectedChargeYen: '0' },
  };
}
function source(...rows: WaveRow[]): WaveInput {
  return { async *[Symbol.asyncIterator]() { yield* rows; } };
}

function simulation(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'contest-wave-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const controlFile = join(dir, 'control.json');
  writeFileSync(controlFile, '{"state":"run"}');
  const requests: TransportRequest[] = [];
  const events: OfficialDeliveryEvent[] = [];
  const metrics: DeliveryMetric[] = [];
  const clock = { now: start + 300_000 };
  t.mock.method(Date, 'now', () => clock.now);
  const hotels = [{ code: 'TP', roomTypes: [{ id: 42, code: 'STD', name: 'Standard', capacity: 2 }] }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ hotels }));
  const cfg: RunConfig = {
    contest: 'contest2026', runId: 'prod-20261215-team1', scoring: true, wave: true, team: 'team1', base: 'http://127.0.0.1',
    ratePerSec: 1, maxInFlight: 4, timeoutMs: 1000, maintenance: [], pollMs: 1, throttleTries: 0, controlFile,
    ledgerFile: join(dir, 'ledger.jsonl'), apiId: 'local', demandsHash: 'wave', cancelPerMin: 18,
    sendNotBeforeMs: start, sendDeadlineMs: finish, officialDemandSha256: 'a'.repeat(64),
    audit: event => { events.push(event); },
    onDeliveryMetric: point => { metrics.push(point); },
    transport: { async postOnce(req) {
      requests.push(req);
      const cancelling = req.path.endsWith('/cancel');
      return {
        code: 'ok', ms: 1, sentAt: iso(clock.now), completedAt: iso(clock.now), status: cancelling ? 200 : 201,
        body: { reservation: { code: cancelling ? (req.body as { code: string }).code : 'R-' + req.demandId,
          status: cancelling ? 'cancelled' : 'confirmed', totalAmount: 10000 } },
      };
    } },
  };
  return { clock, requests, events, metrics, cfg };
}

test('単調なカーソルで100万件を処理済みの需要も含めて1回ずつ進める', () => {
  const count = 1_000_000;
  let calls = 0;
  const it = createTimedDemandCursor(Array.from({ length: count }, (_, i) => i), i => { calls++; return i % 2 === 0; });
  for (let i = 1; i < count; i += 2) assert.equal(it.take(), i);
  assert.equal(it.peek(), undefined);
  assert.equal(calls, count);
});

test('遅い予約が返る前に次の到着を渡す。固定レートのgapは適用しない', async t => {
  const { cfg, requests, clock, metrics } = simulation(t);
  const send = cfg.transport!.postOnce;
  let resolve!: () => void;
  const promise = new Promise<void>(finish => { resolve = finish; });
  cfg.transport!.postOnce = async req => {
    const result = send(req);
    if (req.demandId === name(1)) {
      clock.now += 10;
      await promise;
    } else resolve();
    return result;
  };
  const rows = source(booking(1), booking(2, 300_010));
  const r = await runDemands(rows, cfg);
  assert.deepEqual(r, { exit: 'done', sent: 2 });
  assert.deepEqual(requests.map(r => r.demandId), [name(1), name(2)]);
  assert.equal(requests[0]?.notBeforeMs, start + 300_000);
  assert.equal(requests[0]?.sendByMs, start + 301_000);
  assert.equal(requests[0]?.initialDemand, true);
  for (const metric of ['offered_demands', 'dispatched_demands', 'successful_bookings']) {
    assert.equal(metrics.filter(e => e.metric === metric && e.stage === 'normal').length, 2);
  }
  assert.equal((await runDemands(rows, cfg)).sent, 0);
  assert.equal((await reconcile(rows, cfg)).checked, 0);
  assert.equal(requests.length, 2);
});

test('一時停止中に経過した予定は連射しない。ステージ境界以降は初回送信しない', async t => {
  const { cfg, requests, clock, metrics } = simulation(t);
  clock.now += 20;
  const first = booking(1);
  const second = booking(2, 300_010);
  const third = booking(3, 300_020);
  await runDemands(source(first, second, third), cfg);
  assert.deepEqual(requests.map(r => r.demandId), [name(3)]);
  assert.equal(metrics.filter(m => m.metric === 'runner_dropped').length, 2);
  assert.deepEqual(readLedger(cfg.ledgerFile).map(r => r.outcome), ['skipped', 'skipped', 'sent', 'confirmed']);
  const late = booking(4, 1_199_999);
  clock.now = start + 1_200_000;
  await runDemands(source(first, second, third, late), cfg);
  assert.equal(requests.length, 1);
});

test('同時枠不足は運営側の未送信として記録し、対象の429・5xx・タイムアウトと区別する', async t => {
  const { cfg, clock, events, metrics } = simulation(t);
  cfg.maxInFlight = 1;
  cfg.transport!.postOnce = async () => {
    const sentAt = iso(clock.now);
    clock.now += 10;
    await new Promise(resolve => setTimeout(resolve, 20));
    return { status: 429, code: 'rate_limited', body: null, sentAt, ms: 20 };
  };
  await runDemands(source(booking(1), booking(2, 300_010)), cfg);
  assert.ok(events.some(e => e.event === 'demand_not_sent' && e.outcome === 'busy' && e.cause === 'operator'));
  assert.equal(metrics.filter(e => e.metric === 'target_http_429').length, 1);
  assert.equal(metrics.filter(e => e.metric === 'runner_dropped').length, 1);
  cfg.maxInFlight = 4;
  cfg.transport!.postOnce = async req => {
    const sentAt = iso(clock.now);
    clock.now += 10;
    return req.demandId === name(3)
      ? { status: 500, code: 'http_500', body: null, sentAt, ms: 1 }
      : { status: 0, code: 'timeout', body: null, sentAt, ms: 1 };
  };
  await runDemands(source(booking(1), booking(2, 300_010), booking(3, 300_010), booking(4, 300_020)), cfg);
  for (const metric of ['target_timeout', 'target_http_5xx']) assert.equal(metrics.filter(e => e.metric === metric).length, 1);
  assert.equal(metrics.filter(e => e.metric === 'uncertain_results').length, 2);
});

test('結果不明は同じ冪等性キーで照合し、再開しても二度送らない', async t => {
  const { cfg, requests, clock } = simulation(t);
  const rows = source(booking(1));
  const send = cfg.transport!.postOnce;
  cfg.transport!.postOnce = async req => {
    requests.push(req);
    return { status: 0, code: 'timeout', body: null, sentAt: iso(clock.now), ms: 1 };
  };
  await runDemands(rows, cfg);
  clock.now = start + 10_250_000;
  cfg.transport!.postOnce = async req => ({ ...await send(req), status: 200 });
  assert.equal((await reconcile(rows, cfg)).checked, 1);
  assert.equal((await reconcile(rows, cfg)).checked, 0);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.headers['idempotency-key'], idemKey(cfg.contest, cfg.team, name(1)));
  assert.deepEqual(requests[0]!.headers, requests[1]!.headers);
  assert.equal(requests[1]?.sendByMs, finish);
  assert.equal(requests[1]?.initialDemand, false);
  assert.equal(readLedger(cfg.ledgerFile).at(-1)?.outcome, 'found_existing');
});

test('同夜の予約が成立してから取消、全体で毎分18件を超える指定と不正な依存関係を拒否', async t => {
  const { cfg, clock, requests } = simulation(t);
  const rows = source(booking(1), cancel(2, 304_000, 1));
  await assert.rejects(runDemands(rows, { ...cfg, cancelPerMin: 19 }), /送信上限/);
  await assert.rejects(runDemands(source(booking(1), cancel(2, 304_000, 2)), cfg), /取消対象/);
  const send = cfg.transport!.postOnce;
  cfg.transport!.postOnce = async req => {
    const reply = send(req);
    clock.now += 4000;
    return reply;
  };
  await runDemands(rows, cfg);
  assert.deepEqual(requests.map(r => r.path), ['/api/reservations', '/api/reservations/cancel']);
  assert.equal((requests[1]?.body as {code: string}).code, 'R-' + name(1));
  assert.equal(readLedger(cfg.ledgerFile).at(-1)?.outcome, 'cancelled');
});

test('配信・429再試行・照合の取消を同じチームの毎分18件に合算する', async t => {
  const { cfg, clock } = simulation(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  cfg.team = 'team2';
  cfg.throttleTries = 1;
  cfg.throttleWaitMs = 0;
  const times: number[] = [];
  cfg.transport!.postOnce = async () => {
    times.push(clock.now);
    return { status: times.length === 1 ? 429 : 200, code: 'ok', body: null, sentAt: iso(clock.now), ms: 1 };
  };
  const dispatch = cancelSender(cfg);
  const check = cancelSender({ ...cfg });
  const responses = Promise.all(Array.from({ length: 19 }, (_, i) =>
    (i % 2 ? check : dispatch)('R-' + i, 'test@demand.example.com', finish,
      { operation: 'cancel', demand: cancel(i + 2, 300_000, i + 1).meta, initialSendByMs: i % 2 ? undefined : start + 1_200_000 })));
  const gap = Math.ceil(60_000 / 18);
  const advance = async (ms: number) => {
    clock.now += ms;
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await advance(0);
  for (let i = 0; i < 20; i++) {
    await advance(gap - 1);
    assert.equal(times.length, i);
    await advance(1);
    assert.equal(times.length, i + 1);
  }
  assert.equal((await responses)[0]?.tries, 2);
  assert.ok(times[18]! - times[0]! >= 60_000);
});

test('03時以降の送信、初期5分と最後10分の新規需要、重複需要と使い切り入力を拒否', async t => {
  const { cfg, clock, requests } = simulation(t);
  await assert.rejects(runDemands(source(booking(1, 0)), cfg), /送信窓/);
  await assert.rejects(runDemands(source(booking(1, 10_200_000)), cfg), /送信窓/);
  await assert.rejects(runDemands(source(booking(1), booking(1)), cfg), /重複/);
  await assert.rejects(runDemands((async function* () { yield booking(1); })(), cfg), /再読/);
  clock.now = finish;
  assert.equal((await runDemands(source(booking(1)), cfg)).exit, 'stopped');
  assert.equal((await reconcile(source(booking(1)), cfg)).checked, 0);
  assert.equal(requests.length, 0);
});

test('ワーカー障害・台帳永続化失敗で新規送信を停止する', async t => {
  const { cfg, requests, metrics } = simulation(t);
  const rows = source(booking(1));
  t.mock.method(io, 'fsyncSync', () => { throw new Error('storage fault'); });
  await assert.rejects(runDemands(rows, cfg), /台帳に書けなくなった/);
  assert.equal(requests.length, 0);
  assert.equal(existsSync(cfg.ledgerFile + '.lock'), false);
  t.mock.restoreAll();
  const next = simulation(t);
  next.cfg.transport!.postOnce = async () => { throw new Error('worker lost'); };
  await assert.rejects(runDemands(rows, next.cfg), /送信処理/);
  assert.equal(next.metrics.filter(m => m.metric === 'worker_unavailable').length, 1);
  assert.equal(metrics.filter(m => m.metric === 'dispatched_demands').length, 0);
  assert.equal(readLedger(next.cfg.ledgerFile).at(-1)?.outcome, 'sent');
  assert.equal((await runDemands(rows, next.cfg)).sent, 0);
});

test('台帳をUTF-8の境界に関係なく1行ずつ読み、末尾破損を本番で拒否', async t => {
  const { cfg } = simulation(t);
  writeFileSync(cfg.ledgerFile, JSON.stringify({ code: '部屋'.repeat(50000) }) + '\n');
  assert.equal(Array.from(readLedgerRows(cfg.ledgerFile)).length, 1);
  writeFileSync(cfg.ledgerFile, '{"broken"');
  await assert.rejects(runDemands(source(booking(1)), cfg), /末尾が破損/);
  appendFileSync(cfg.ledgerFile, '\n');
  assert.throws(() => readLedger(cfg.ledgerFile), /1 行目/);
});

test('累積台帳の再読中に配信・照合の両方がワーカーに応答し、緊急停止でもロックを外す', async t => {
  const { cfg, clock, requests } = simulation(t);
  const list = Array.from({ length: 3072 }, (_, i) => booking(i + 1, 300_000 + i));
  const rows = source(...list);
  const pin = { demandSha256: cfg.officialDemandSha256 };
  const lines = list.map(({ demand }) => ledgerRow(cfg, demand.id, 'book', 'skipped', pin));
  // 1,024行目で読み取りを中断しても、送り直し中だった印を失わない。
  lines[1021] = ledgerRow(cfg, name(1022), 'book', 'unknown', pin);
  lines.splice(1022, 0, ledgerRow(cfg, name(1022), 'reconcile', 'recheck_sent', pin),
    ledgerRow(cfg, name(1022), 'reconcile', 'unknown', { ...pin, status: 500 }));
  writeFileSync(cfg.ledgerFile, lines.map(e => JSON.stringify(e) + '\n').join(''));
  const lock = cfg.ledgerFile + '.lock';
  let turns = 0;
  const heartbeat = () => {
    if (existsSync(lock)) turns++;
    timer = setImmediate(heartbeat);
  };
  let timer = setImmediate(heartbeat);
  t.after(() => { clearImmediate(timer); });
  clock.now += 10_000;
  assert.equal((await runDemands(rows, cfg)).sent, 0);
  assert.ok(turns >= 3);
  turns = 0;
  const send = cfg.transport!.postOnce;
  cfg.transport!.postOnce = async req => ({ ...await send(req), status: 200 });
  assert.equal((await reconcile(rows, cfg)).checked, 1);
  assert.ok(turns >= 3);
  assert.equal(readLedger(cfg.ledgerFile).at(-1)?.outcome, 'found_ambiguous');
  assert.equal(requests.length, 1);
  const stop = new AbortController();
  setImmediate(() => { stop.abort(); });
  assert.deepEqual(await runDemands(rows, { ...cfg, signal: stop.signal }), { exit: 'aborted', sent: 0 });
  assert.equal(existsSync(lock), false);
  assert.equal(requests.length, 1);
});
