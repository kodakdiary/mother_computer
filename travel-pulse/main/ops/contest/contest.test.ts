// 大会用の負荷配信（contest-lib.ts）の検査。偽物の API（手元の HTTP）だけを使い、AWS・Docker には触らない。
//   node --test contest.test.ts
// 偽物の API は、本物（app/api/src/reservations.ts・app.ts）の次の振る舞いをまねる：
//   同じ申し込みキー・同じ中身なら既存の予約を 200 で返す（取り消し済みなら status cancelled）／同じキーで中身が違えば 422／
//   過去の日付はキーを見る前に 400 past_date／取り消しは回数制限（429 rate_limited）・当日以降は 409 cancel_deadline_passed・
//   取り消し済みは 409 already_cancelled／確定してから 500（予約も取り消しも。台帳 L-38・L-39）／
//   タイムセール（campaignCode）：対象（部屋・宿泊日・1泊）が違えば 400 campaign_mismatch・室数の上限で 409 campaign_sold_out・
//   セール価格で請求・取り消しで売れた数を戻す・期間は見ない（仕込み sale-button。reservations.ts の reserveCampaignSlot）
// どの検査も最後に「運営の台帳の集計＝API に残っている本物の売上」を確かめる
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiIdentity, bookBody, cancelSender, checkDemands, demandsHash, salePeriodToIso, reserveCancelPace, generateDemands, inMaintenance, checkWindows, idemKey, io, ledgerState, madeByEarlierRecheck, parseDbTime, readLedger, reconcile, runDemands, tally, takeLock, type Demand, type OfficialDeliveryEvent, type OfficialDemandMeta, type RunConfig, type TransportReply, type TransportRequest } from './contest-lib.ts';

const HOTELS = [
  { code: 'H1', roomTypes: [{ id: 1, code: 'STD', capacity: 2 }, { id: 2, code: 'FAM', capacity: 4 }] },
  { code: 'H2', roomTypes: [{ id: 3, code: 'SGL', capacity: 1 }] },
];

const opened: Server[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

interface FakeOpt {
  commitThen500?: Set<string>; // 予約：確定してから 500（需要 ID）
  failBefore?: Set<string>; // 予約：確定せずに 500（1回だけ）
  cancelCommitThen500?: Set<string>; // 取り消し：確定してから 500（取り消す予約の需要 ID）
  delayMs?: number;
  stock?: number;
  cancelLimit?: { max: number; windowMs: number }; // 取り消しの回数制限（全体で1つの送信元とみなす）
  bookBlocked?: boolean; // 予約がずっと 429（予約の回数制限）
  book429?: number; // 予約の最初の n 回を 429 で返す（何もしない）
  today?: string; // API の「今日」（既定 2027-01-01）
  hotelsDelayMs?: number; // ホテル一覧の返事を遅らせる
  bookFailWith?: number; // 予約がずっとこの状態（何もせずに返す）
  cutBody?: Set<string>; // 予約：成功（200・201）の状態は返すが本文を途中で切る（需要 ID・1回だけ）
  cancelEmpty?: Set<string>; // 取り消し：取り消してから 200 {"reservation":{}}（予約番号・状態が無い。相手の需要 ID・1回だけ）
  cancelOtherCode?: Set<string>; // 取り消し：取り消してから 200 だが予約番号が別（相手の需要 ID・1回だけ）
  cancelStillConfirmed?: Set<string>; // 取り消し：取り消してから 200 だが状態が confirmed（相手の需要 ID・1回だけ）
  authConfig?: unknown; // /api/auth-config の返事（無ければ 404）
  hotels?: unknown;
  cancel409Cut?: Set<string>; // 取り消し：409 already_cancelled の本文を途中で切る（相手の需要 ID・1回だけ）
  clockOffsetMs?: number; // DB の時計のずれ（負＝運営より遅れている）。作成時刻に足す
  cancelCutBody?: Set<string>; // 取り消し：確定して 200 を返すが本文を途中で切る（取り消す予約の需要 ID・1回だけ）
  cancel429?: number; // 取り消しの最初の n 回を 429 で返す（何もしない）
  campaigns?: Record<string, { roomTypeId: number; stayDate: string; price: number; quota: number; sold: number }>; // タイムセール
}

function fakeApi(opt: FakeOpt = {}) {
  const byKey = new Map<string, { hash: string; code: string }>();
  const res = new Map<string, { code: string; email: string; amount: number; status: string; checkIn: string; createdAt: string; campaign?: string }>();
  const stock = new Map<string, number>();
  const posts: string[] = [];
  const cancelHits: number[] = [];
  const cancelTimes: number[] = []; // 取り消しを受け取った時刻（間隔の検査用）
  let seq = 0;
  let inflight = 0;
  let maxInflight = 0;
  const today = () => opt.today ?? '2027-01-01';
  const view = (r: { code: string; amount: number; status: string; createdAt: string }) => ({ code: r.code, totalAmount: r.amount, status: r.status, createdAt: r.createdAt });
  const server: Server = createServer((req, rsp) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const send = (s: number, b: unknown) => {
        rsp.writeHead(s, { 'content-type': 'application/json' });
        rsp.end(JSON.stringify(b));
      };
      // 成功の状態だけ届いて本文が途中で切れた（台帳 L-44）
      const cut = (s: number, set: Set<string> | undefined, id: string) => {
        if (!set?.has(id)) return false;
        set.delete(id);
        rsp.writeHead(s, { 'content-type': 'application/json' });
        rsp.end('{"reservation":{"code":"R');
        return true;
      };
      if (req.url === '/api/auth-config' && opt.authConfig !== undefined) return send(200, opt.authConfig);
      if (req.url === '/api/hotels') {
        if (opt.hotelsDelayMs) await new Promise((r) => setTimeout(r, opt.hotelsDelayMs));
        return send(200, { hotels: opt.hotels ?? HOTELS });
      }
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      try {
        const b = JSON.parse(raw || '{}');
        if (req.url === '/api/reservations') posts.push(b.email); // 受け取った時点で数える（返事を遅らせる前）
        if (opt.delayMs) await new Promise((r) => setTimeout(r, opt.delayMs));
        if (req.url === '/api/reservations') {
          if (opt.bookBlocked) return send(429, { error: { code: 'rate_limited' } });
          if (opt.book429 && opt.book429 > 0) {
            opt.book429--;
            return send(429, { error: { code: 'rate_limited' } });
          }
          if (opt.bookFailWith) return send(opt.bookFailWith, { error: { code: 'unavailable' } });
          if (b.checkIn < today()) return send(400, { error: { code: 'past_date' } });
          const key = String(req.headers['idempotency-key']);
          const hash = JSON.stringify(b);
          const prev = byKey.get(key);
          if (prev) {
            if (prev.hash !== hash) return send(422, { error: { code: 'idempotency_key_reused' } });
            if (cut(200, opt.cutBody, b.email.split('@')[0].toUpperCase())) return;
            return send(200, { reservation: view(res.get(prev.code)!) });
          }
          const id = b.email.split('@')[0].toUpperCase();
          if (opt.failBefore?.has(id)) {
            opt.failBefore.delete(id);
            return send(500, { error: { code: 'internal' } });
          }
          const camp = b.campaignCode ? opt.campaigns?.[b.campaignCode] : undefined;
          if (b.campaignCode) {
            if (!camp) return send(404, { error: { code: 'not_found' } });
            const nextDay = new Date(Date.parse(`${b.checkIn}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
            if (camp.roomTypeId !== b.roomTypeId || camp.stayDate !== b.checkIn || b.checkOut !== nextDay) return send(400, { error: { code: 'campaign_mismatch' } });
            if (camp.sold >= camp.quota) return send(409, { error: { code: 'campaign_sold_out' } });
          }
          const sk = `${b.roomTypeId}/${b.checkIn}`;
          const left = stock.get(sk) ?? opt.stock ?? 99;
          if (left <= 0) return send(409, { error: { code: 'sold_out' } });
          stock.set(sk, left - 1);
          if (camp) camp.sold++;
          const code = `R${++seq}`;
          const r = { code, email: b.email, amount: camp ? camp.price : 10000 + b.roomTypeId * 1000, status: 'confirmed', checkIn: b.checkIn, createdAt: new Date(Date.now() + (opt.clockOffsetMs ?? 0)).toISOString(), campaign: camp ? b.campaignCode : undefined };
          res.set(code, r);
          byKey.set(key, { hash, code });
          if (opt.commitThen500?.has(id)) return send(500, { error: { code: 'internal' } });
          if (cut(201, opt.cutBody, id)) return;
          return send(201, { reservation: view(r) });
        }
        if (req.url === '/api/reservations/cancel') {
          const now = Date.now();
          cancelTimes.push(now);
          if (opt.cancel429 && opt.cancel429 > 0) {
            opt.cancel429--;
            return send(429, { error: { code: 'rate_limited' } });
          }
          if (opt.cancelLimit) {
            while (cancelHits.length && cancelHits[0]! <= now - opt.cancelLimit.windowMs) cancelHits.shift();
            cancelHits.push(now);
            if (cancelHits.length > opt.cancelLimit.max) return send(429, { error: { code: 'rate_limited' } });
          }
          const r = res.get(b.code);
          if (!r || r.email !== b.email) return send(404, { error: { code: 'not_found' } });
          if (r.status === 'cancelled') {
            if (cut(409, opt.cancel409Cut, b.email.split('@')[0].toUpperCase())) return;
            return send(409, { error: { code: 'already_cancelled' } });
          }
          if (today() >= r.checkIn) return send(409, { error: { code: 'cancel_deadline_passed' } });
          r.status = 'cancelled';
          if (r.campaign) opt.campaigns![r.campaign]!.sold--;
          if (opt.cancelCommitThen500?.has(b.email.split('@')[0].toUpperCase())) return send(500, { error: { code: 'internal' } });
          if (cut(200, opt.cancelCutBody, b.email.split('@')[0].toUpperCase())) return;
          if (opt.cancelEmpty?.delete(b.email.split('@')[0].toUpperCase())) return send(200, { reservation: {} });
          if (opt.cancelOtherCode?.delete(b.email.split('@')[0].toUpperCase())) return send(200, { reservation: { ...view(r), code: 'OTHERCODE' } });
          if (opt.cancelStillConfirmed?.delete(b.email.split('@')[0].toUpperCase())) return send(200, { reservation: { ...view(r), status: 'confirmed' } });
          return send(200, { reservation: view(r) });
        }
        send(404, { error: { code: 'not_found' } });
      } finally {
        inflight--;
      }
    });
  });
  return {
    opt,
    posts,
    res,
    cancelTimes,
    get maxInflight() {
      return maxInflight;
    },
    // 本物の売上（運営の台帳と比べる正解）：確定のまま残っている予約の合計
    activeSales: () => [...res.values()].filter((r) => r.status === 'confirmed').reduce((s, r) => s + r.amount, 0),
    async start() {
      opened.push(server);
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    },
  };
}

function setup(base: string, extra: Partial<RunConfig> = {}): RunConfig {
  const dir = mkdtempSync(join(tmpdir(), 'contest-'));
  const controlFile = join(dir, 'ctl.json');
  writeFileSync(controlFile, JSON.stringify({ state: 'run' }));
  return { contest: 'test', team: 'team2', base, runId: 'r1', scoring: true, ratePerSec: 500, maxInFlight: 50, timeoutMs: 2000, maintenance: [], controlFile, ledgerFile: join(dir, 'test-team2.jsonl'), demandsHash: 'h1', apiId: 'host:loopback:test', pollMs: 20, throttleWaitMs: 20, throttleTries: 3, cancelPerMin: 600_000, ...extra };
}
const ctl = (c: RunConfig, state: string) => writeFileSync(c.controlFile, JSON.stringify({ state }));
const gen = (count: number, cancelRate = 0, prefix: 'D' | 'K' = 'D', seed = 7) => generateDemands(HOTELS, { seed, count, stayFrom: '2027-01-10', stayTo: '2027-02-10', contestEnd: '2026-12-17', cancelRate, prefix });
// タイムセールの需要つき（通常の需要の後ろに続きの ID で足す）
const SALE_ITEMS = [{ code: 'SALE1', hotelCode: 'H1', roomTypeCode: 'STD', stayDate: '2027-01-20' }];
const saleCamps = (quota: number) => ({ SALE1: { roomTypeId: 1, stayDate: '2027-01-20', price: 5000, quota, sold: 0 } });
const genSale = (count: number, perItem: number, from = new Date(Date.now() - 60_000).toISOString(), to = new Date(Date.now() + 3_600_000).toISOString()) =>
  generateDemands(HOTELS, { seed: 7, count, stayFrom: '2027-01-10', stayTo: '2027-02-10', contestEnd: '2026-12-17', cancelRate: 0, prefix: 'D', sale: { items: SALE_ITEMS, perItem, from, to } });
const books = (ds: Demand[]) => ds.filter((d) => d.kind === 'book');
const sum = (t: { salesOnTime: number; salesHidden: number; salesLateKept: number; salesLatePending: number; salesAmbiguous: number }) => t.salesOnTime + t.salesHidden + t.salesLateKept + t.salesLatePending + t.salesAmbiguous;
const one = (c: RunConfig) => {
  const ts = tally(readLedger(c.ledgerFile));
  assert.equal(ts.length, 1);
  return ts[0]!;
};
async function waitFor(cond: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('待ちきれない');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function localTransport(req: TransportRequest): Promise<TransportReply> {
  const sentAt = new Date().toISOString();
  const reply = await fetch(req.base + req.path, {
    method: 'POST',
    body: JSON.stringify(req.body),
    headers: { 'content-type': 'application/json', ...req.headers },
    signal: req.signal,
    redirect: 'error',
  });
  const body = await reply.json().catch(() => null) as TransportReply['body'];
  return { status: reply.status, code: reply.ok ? (body ? 'ok' : 'body_unreadable') : body?.error?.code ?? `http_${reply.status}`, body, ms: 1, sentAt };
}

function officialBook(id: string, day: 3 | 4, start: number, end: number): { request: Demand; meta: OfficialDemandMeta } {
  const shared = { hotel: 'H1', room: 'STD', checkIn: '2027-01-20', guests: 2, nights: 1 };
  const notBefore = new Date(start).toISOString(), notAfter = new Date(end).toISOString();
  return {
    request: { id, kind: 'book', ...shared, notBefore, notAfter, ...(day === 3 && { campaignCode: 'SALE1' }) },
    meta: {
      demandId: id, day, kind: 'book', revenueKind: 'sale', ...shared, roomTypeName: 'Standard',
      scoringPriceYen: '5000', expectedChargeYen: day === 3 ? '5000' : '10000', scoringCampaignCode: 'SALE1',
      requestMode: day === 3 ? 'public-sale-booking' : 'scoring-sale-booking',
      inventoryPool: `sale-day-${day}`, scheduledOffsetMs: 0, notBefore, notAfter,
    },
  };
}

const proofHotels = [{ code: 'H1', roomTypes: [{ id: 1, code: 'STD', name: 'Standard', capacity: 2 }] }];
const pin = 'a'.repeat(64);

test('予行でも正式配信と同じ監査を保存し、K需要を正式売上の台帳へ混入させない', async () => {
  const api = fakeApi({ hotels: proofHotels });
  const base = await api.start();
  const start = Date.now() - 1000, end = Date.now() + 30_000;
  const planned = officialBook('K000001', 4, start, end);
  const plan = { ...planned.meta, day: 1 as const, revenueKind: 'normal' as const, requestMode: 'normal-booking' as const };
  const events: OfficialDeliveryEvent[] = [];
  const cfg = setup(base, {
    contest: 'rehearsal-20261213-0900', runId: 'rh-20261213-0900-team6', team: 'team6',
    phase: 'rehearsal', scoring: false, scoringEnabled: true,
    officialDemands: [plan], officialDemandSha256: pin, sendNotBeforeMs: start, sendDeadlineMs: end,
    audit: e => events.push(e), transport: { postOnce: localTransport },
  });
  for (const invalid of [{ runId: 'prod-20261215-team6' }, { contest: 'contest2026' }, { scoring: true }, { scoringEnabled: false }]) {
    await assert.rejects(runDemands([planned.request], { ...cfg, ...invalid }), /固定需要/);
  }
  await runDemands([planned.request], cfg);
  const rows = readLedger(cfg.ledgerFile);
  assert.ok(rows.length && rows.every(e => e.scoring === false && e.demandSha256 === pin && e.demandId === 'K000001'));
  assert.deepEqual(tally(rows), []);
  assert.ok(events.some(e => e.event === 'demand_scheduled'));
  assert.ok(events.some(e => e.event === 'request_finished'));
});

test('正式配信: 第3夜は公開セール、第4夜は通常の API で予約を作り、料金と証跡を別に残す', async () => {
  const events: OfficialDeliveryEvent[] = [];
  const fake = fakeApi({ hotels: proofHotels });
  const base = await fake.start();
  const start = Date.now() - 1000, end = Date.now() + 10_000;
  const plans = [officialBook('D000001', 3, start, end), officialBook('D000002', 4, start, end)];
  const c = setup(base, {
    officialDemands: plans.map((p) => p.meta), officialDemandSha256: pin, audit: (e) => events.push(e),
    sendNotBeforeMs: start, sendDeadlineMs: end, throttleWaitMs: 5,
  });
  const seen: TransportRequest[] = [];
  c.transport = { async postOnce(req) {
    seen.push(req);
    const sentAt = new Date().toISOString();
    if (req.demandId === 'D000001' && req.attempt === 1) {
      return { status: 429, code: 'rate_limited', body: null, ms: 1, sentAt, completedAt: sentAt };
    }
    const body = req.body as Record<string, unknown>;
    const publicSale = req.demandId === 'D000001';
    assert.equal(body.campaignCode, publicSale ? 'SALE1' : undefined);
    assert.equal('scoringPriceYen' in body || 'revenueKind' in body, false);
    return {
      status: 201, code: 'ok', ms: 1, sentAt, completedAt: sentAt,
      body: { reservation: {
        code: publicSale ? 'RDAY3' : 'RDAY4', status: 'confirmed', createdAt: sentAt,
        hotelCode: 'H1', roomTypeName: 'Standard', checkIn: '2027-01-20', checkOut: '2027-01-21',
        nights: 1, guests: 2, totalAmount: publicSale ? 5000 : 10000, campaignCode: publicSale ? 'SALE1' : null,
      } },
    };
  } };
  assert.equal((await runDemands(plans.map((p) => p.request), c)).exit, 'done');
  const confirmed = readLedger(c.ledgerFile).filter((e) => e.outcome === 'confirmed').sort((a, b) => a.demandId.localeCompare(b.demandId));
  assert.deepEqual(confirmed.map((e) => [e.officialDay, e.bookingProof?.campaignCode, e.bookingProof?.chargeYen]), [[3, 'SALE1', '5000'], [4, null, '10000']]);
  assert.equal(confirmed[1]!.bookingProof?.roomTypeName, 'Standard');
  assert.equal(confirmed[1]!.bookingProof?.observedAt, confirmed[1]!.completedAt);
  const started = events.filter((e) => e.demandId && e.event === 'request_started');
  const finished = events.filter((e) => e.demandId && e.event === 'request_finished');
  assert.equal(seen.length, 3);
  assert.deepEqual(started.map((e) => e.requestId).sort(), finished.map((e) => e.requestId).sort());
  assert.equal(events.filter((e) => e.event === 'retry').length, 1);
  assert.ok(events.some((e) => e.operation === 'hotelCatalog' && e.event === 'request_finished' && e.httpStatus === 200));
  assert.equal(confirmed[0]!.originalSentAt, finished.find((e) => e.demandId === 'D000001' && e.retryCount === 0)?.sentAt);
  assert.doesNotMatch(JSON.stringify(events), /@demand\.example\.com|scoringPriceYen|idempotency-key/);
});

test('正式配信: 監査を確定できない場合や第4夜に公開キャンペーンが付いた場合は送信しない', async () => {
  const api = fakeApi({ hotels: proofHotels });
  const base = await api.start();
  const start = Date.now() - 1000, end = Date.now() + 10_000;
  const plan = officialBook('D000001', 4, start, end);
  let tried = 0;
  const c = setup(base, {
    officialDemands: [plan.meta], officialDemandSha256: pin,
    audit: (e) => { if (e.event === 'request_started') throw new Error('fixture disk error'); },
    sendNotBeforeMs: start, sendDeadlineMs: end,
    transport: { async postOnce() { tried++; throw new Error('送らない'); } },
  });
  await assert.rejects(runDemands([{ ...plan.request, campaignCode: 'SALE1' }], c), /セール経路/);
  await assert.rejects(runDemands([plan.request], c), /監査ログを保存できません/);
  assert.equal(tried, 0);
});

test('正式配信: 期限後の応答は結果不明にし、終了枠の照合では既知の番号の読取りだけを行う', async () => {
  const api = fakeApi({ hotels: proofHotels });
  const base = await api.start();
  const start = Date.now() - 1000, end = Date.now() + 10_000;
  const plan = officialBook('D000001', 4, start, end);
  const calls: string[] = [];
  const events: OfficialDeliveryEvent[] = [];
  const c = setup(base, {
    officialDemands: [plan.meta], officialDemandSha256: pin, sendNotBeforeMs: start, sendDeadlineMs: end, audit: (e) => events.push(e),
    transport: { async postOnce(r) {
      calls.push(r.path);
      const sentAt = new Date().toISOString();
      return { status: 201, code: 'ok', body: { reservation: { code: 'R1', status: 'confirmed' } }, ms: 1,
        sentAt, completedAt: new Date(r.deadlineMs).toISOString() };
    } },
  });
  await runDemands([plan.request], c);
  assert.equal(readLedger(c.ledgerFile).at(-1)?.outcome, 'unknown');
  assert.equal(readLedger(c.ledgerFile).at(-1)?.bookingProof?.observedAt, undefined, '期限後の返事から期限内の確定証跡を作らない');
  assert.ok(events.some((e) => e.event === 'request_finished' && e.reasonCode === 'deadline_response'));
  c.transport = { async postOnce(r) {
    calls.push(r.path);
    const sentAt = new Date().toISOString();
    return { status: 200, code: 'ok', ms: 1, sentAt, body: { reservation: { code: 'R1', status: 'confirmed' } } };
  } };
  await reconcile([plan.request], c, { readOnly: true });
  assert.deepEqual(calls, ['/api/reservations', '/api/reservations/lookup']);
  assert.equal(readLedger(c.ledgerFile).at(-1)?.bookingProof?.source, 'lookup');
  assert.ok(readLedger(c.ledgerFile).at(-1)?.bookingProof?.observedAt);
});

test('正式配信: 後日の取消を元の需要と予約番号で結び、破損台帳での再送を拒む', async () => {
  const api = fakeApi({ hotels: proofHotels });
  const base = await api.start();
  const start = Date.now() - 1000, end = Date.now() + 10_000;
  const book = officialBook('D000001', 3, start, end);
  const cancel: Demand = {
    id: 'D000002', kind: 'cancel', target: book.request.id, notBefore: book.request.notBefore, notAfter: book.request.notAfter,
  };
  const cancelMeta: OfficialDemandMeta = {
    demandId: cancel.id, day: 4, kind: 'cancel', revenueKind: 'sale', targetDemandId: cancel.target,
    requestMode: 'cancellation', inventoryPool: 'sale-day-3', scheduledOffsetMs: 0, notBefore: book.meta.notBefore, notAfter: book.meta.notAfter,
  };
  const calls: string[] = [];
  const c = setup(base, {
    officialDemands: [book.meta, cancelMeta], officialDemandSha256: pin, sendNotBeforeMs: start, sendDeadlineMs: end, audit: () => {},
    transport: { async postOnce(r) {
      calls.push(r.path);
      const sentAt = new Date().toISOString();
      const cancelling = r.path.endsWith('/cancel');
      if (cancelling) assert.deepEqual(r.body, { code: 'R1', email: 'd000001@demand.example.com' });
      return { status: cancelling ? 200 : 201, code: 'ok', ms: 1, sentAt, body: { reservation: { code: 'R1', status: cancelling ? 'cancelled' : 'confirmed' } } };
    } },
  });
  await runDemands([book.request], c);
  await runDemands([cancel], { ...c, runId: 'next-night' });
  assert.deepEqual(calls, ['/api/reservations', '/api/reservations/cancel']);
  const cancelled = readLedger(c.ledgerFile).at(-1);
  assert.deepEqual([cancelled?.demandId, cancelled?.targetDemandId, cancelled?.reservation, cancelled?.outcome], [cancel.id, book.request.id, 'R1', 'cancelled']);
  appendFileSync(c.ledgerFile, '{"incomplete"');
  await assert.rejects(runDemands([cancel], c), /正式台帳の末尾が破損/);
  assert.equal(calls.length, 2);
  assert.ok(readFileSync(c.ledgerFile, 'utf8').endsWith('{"incomplete"'), '正式台帳は自動修復しない');
});

test('手元のCLI：本番設定と配備済みAPIへの配信・照合を拒否する', async () => {
  const api = fakeApi({ authConfig: { mode: 'cognito', clientId: 'fixture123' } });
  const loopback = await api.start();
  const dir = mkdtempSync(join(tmpdir(), 'contest-local-route-'));
  const config = join(dir, 'config.json');
  const demandFile = join(dir, 'demands.jsonl');
  writeFileSync(demandFile, gen(1).map((d) => JSON.stringify(d)).join('\n') + '\n');
  const c = {
    contest: 'local-route', scoring: true, ratePerSec: 5, maxInFlight: 10, timeoutSec: 2,
    maintenance: [], ledgerDir: 'ledger', controlDir: 'ctl',
  };
  const cases = [
    { base: loopback, extra: { purpose: 'production' }, message: /AWS 中央ランナー専用/ },
    { base: loopback, extra: { delivery: { source: 'aws-snapshot' } }, message: /AWS 中央ランナー専用/ },
    { base: 'https://production.invalid', extra: {}, message: /手元から.*ローカル開発 API だけ/ },
    { base: loopback, extra: {}, message: /開発用の API ではありません/ },
  ];
  for (const cmd of ['run', 'reconcile']) {
    for (const { base, extra, message } of cases) {
      writeFileSync(config, JSON.stringify({ ...c, ...extra }));
      const args = [
        fileURLToPath(new URL('./contest.ts', import.meta.url)), cmd, '--config', config, '--team', 'team1',
        '--base', base, '--demands', demandFile, '--run-id', 'trial', '--allow-remote',
      ];
      const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, output }));
      });
      assert.equal(result.code, 2, result.output);
      assert.match(result.output, message);
      assert.equal(existsSync(join(dir, c.ledgerDir)), false, '拒否した配信は台帳を作らない');
    }
  }
  assert.equal(api.posts.length, 0, '配備済み API に予約・取消を送らない');
});

test('外部の送信処理：送信前の同期台帳を使い、4夜で同じ予約キーと採点用台帳を維持する', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000001']) });
  const requests: TransportRequest[] = [];
  const c = setup(await api.start(), { syncLedger: true, ratePerSec: 100 });
  const plan = gen(4);
  const cancel: Demand = { id: 'D000005', kind: 'cancel', target: plan[1]!.id };
  const all = [...plan, cancel];
  const originalSync = io.fsyncSync;
  let syncs = 0;
  io.fsyncSync = (fd) => { originalSync(fd); syncs++; };
  c.transport = { async postOnce(req) {
    assert.ok(req.timeoutMs > 0 && req.deadlineMs >= Date.now());
    const entries = readLedger(c.ledgerFile);
    assert.equal(entries.length, syncs, '各行を同期書き込みしてから送信する');
    assert.ok(['sent', 'recheck_sent'].includes(entries.at(-1)!.outcome));
    requests.push(req);
    return localTransport(req);
  } };
  try {
    assert.equal((await runDemands(plan.slice(0, 1), { ...c, runId: 'night1', sendDeadlineMs: Date.now() + 5000 })).exit, 'done');
    assert.equal((await runDemands(plan.slice(0, 2), { ...c, runId: 'night2', sendDeadlineMs: Date.now() + 5000 })).sent, 1);
    assert.equal((await reconcile(all, { ...c, runId: 'reconcile2', sendDeadlineMs: Date.now() + 5000 })).checked, 1);
    await runDemands([plan[2]!, cancel], { ...c, runId: 'night3', sendDeadlineMs: Date.now() + 5000 });
    await runDemands(all, { ...c, runId: 'night4', sendDeadlineMs: Date.now() + 5000 });
    assert.equal(requests.length, 6);
    const lost = requests.filter((req) => req.headers['idempotency-key'] === idemKey(c.contest, c.team, plan[0]!.id));
    assert.equal(lost.length, 2);
    assert.deepEqual(lost[0]!.body, lost[1]!.body);
    assert.equal(api.res.size, 4, '照合の 200 は予約を新規作成していない');
    assert.equal(one(c).counts.found_existing, 1);
    assert.equal(one(c).counts.cancelled, 1);
    assert.equal(sum(one(c)), api.activeSales());
  } finally {
    io.fsyncSync = originalSync;
  }
});

test('外部の送信処理：同期書き込みに失敗した送信前台帳からは予約を送らない', async () => {
  const c = setup(await fakeApi().start(), { syncLedger: true });
  let calls = 0;
  c.transport = { async postOnce(req) { calls++; return localTransport(req); } };
  const originalSync = io.fsyncSync;
  io.fsyncSync = () => { throw new Error('test fsync failure'); };
  try {
    await assert.rejects(runDemands(gen(5), c), /台帳に書けなくなった/);
    assert.equal(calls, 0);
  } finally {
    io.fsyncSync = originalSync;
  }
});

test('取消間隔：タイマーが1ミリ秒早く起きても期限や送信時刻まで待つ', async (t) => {
  let now = Date.now();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(Date, 'now', () => now);
  for (const windowMs of [500, 2000]) {
    let calls = 0;
    const cfg = setup('http://127.0.0.1:8080', {
      cancelPerMin: 60, sendDeadlineMs: now + windowMs,
      transport: { async postOnce() {
        calls++;
        return { status: 200, code: 'ok', body: null, ms: 1 };
      } },
    });
    const pending = cancelSender(cfg)('TEST', 'test@demand.example.com');
    await Promise.resolve();
    const wait = Math.min(1000, windowMs);
    now += wait - 1;
    t.mock.timers.tick(wait);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(calls, 0);
    now++;
    t.mock.timers.tick(1);
    const sent = windowMs > wait;
    assert.equal((await pending).tries, sent ? 1 : 0);
    assert.equal(calls, sent ? 1 : 0);
  }
});

test('絶対期限：429 の送り直しと列で待っていた取消を送らない', async () => {
  const api = fakeApi();
  const c = setup(await api.start(), { cancelPerMin: 18, throttleWaitMs: 5000, pollMs: 10 });
  const ds = gen(2);
  ds.push({ id: 'D000003', kind: 'cancel', target: ds[0]!.id });
  const targetCalls: TransportRequest[] = [];
  const cutoff = Date.now() + 500;
  c.transport = { async postOnce(req) {
    targetCalls.push(req);
    assert.equal(req.deadlineMs, cutoff);
    assert.ok(req.timeoutMs <= 500);
    if ((req.body as { email: string }).email.startsWith('d000002')) return {
      status: 429, code: 'rate_limited', body: { error: { code: 'rate_limited' } }, ms: 1, sentAt: new Date().toISOString(),
    };
    return localTransport(req);
  } };
  const result = await runDemands(ds, { ...c, sendDeadlineMs: cutoff });
  assert.equal(result.exit, 'stopped');
  assert.deepEqual(targetCalls.map((r) => r.path), ['/api/reservations', '/api/reservations']);
  const rows = readLedger(c.ledgerFile);
  assert.equal(rows.findLast((e) => e.demandId === 'D000002')?.outcome, 'throttled');
  const cancelRow = rows.findLast((e) => e.demandId === 'D000003');
  assert.equal(cancelRow?.outcome, 'skipped');
  assert.equal(cancelRow?.tries, 0);
  assert.equal(cancelRow?.sentAt, undefined);
  assert.equal((await reconcile(ds, { ...c, sendDeadlineMs: cutoff })).checked, 0);
});

test('絶対期限：送信済みで返事がない予約は打ち切り、結果不明を保持する', async () => {
  const c = setup(await fakeApi().start(), { pollMs: 10 });
  const sent: string[] = [];
  c.transport = { postOnce(req) {
    const sentAt = new Date().toISOString();
    sent.push(sentAt);
    return new Promise((resolve) => req.signal!.addEventListener('abort', () => {
      resolve({ status: 0, code: 'network_error', body: null, ms: 1, sentAt });
    }, { once: true }));
  } };
  const cutoff = Date.now() + 400;
  const result = await runDemands(gen(1), { ...c, sendDeadlineMs: cutoff });
  assert.equal(result.exit, 'stopped');
  assert.equal(sent.length, 1);
  assert.ok(Date.parse(sent[0]!) < cutoff);
  const rows = readLedger(c.ledgerFile);
  assert.deepEqual(rows.map((row) => row.outcome), ['sent', 'unknown']);
  assert.equal(rows.at(-1)!.sentAt, sent[0]);

  // k6 がキューにあった要求を未送信と確定した場合は、予約の再送を伴う照合には回さない。
  const unsent = setup(c.base, { transport: { async postOnce() {
    return { status: 0, code: 'deadline_or_abort', body: null, ms: 0 };
  } } });
  await runDemands(gen(1), { ...unsent, sendDeadlineMs: Date.now() + 5000 });
  assert.equal(readLedger(unsent.ledgerFile).at(-1)?.outcome, 'skipped');
  assert.equal((await reconcile(gen(1), unsent)).checked, 0);
});

test('タイムセールの期限：429 の再送と承認待ちの期間外照合を送らない', async () => {
  const api = fakeApi({ campaigns: saleCamps(3), failBefore: new Set(['D000003']), authConfig: { mode: 'dev' } });
  const base = await api.start();
  const c = setup(base, { throttleWaitMs: 4000, apiId: await apiIdentity(base) });
  const cutoff = Date.now() + 500;
  const ds = genSale(1, 2, new Date(Date.now() - 5000).toISOString(), new Date(cutoff).toISOString()).filter((d) => d.campaignCode);
  const demandText = ds.map((d) => JSON.stringify(d)).join('\n') + '\n';
  c.demandsHash = demandsHash(demandText);
  const ids: string[] = [];
  c.transport = { async postOnce(req) {
    assert.equal(req.deadlineMs, cutoff);
    const email = (req.body as { email: string }).email;
    ids.push(email);
    if (email.startsWith('d000002')) return { status: 429, code: 'rate_limited', body: null, ms: 1, sentAt: new Date().toISOString() };
    return localTransport(req);
  } };
  await runDemands(ds, c);
  assert.equal(ids.length, 2);
  assert.equal((await reconcile(ds, c, { retryExpiredTimedBooking: false })).checked, 0);
  assert.equal(ids.length, 2);
  const dir = dirname(c.ledgerFile);
  const conf = join(dir, 'cfg.json');
  const demands = join(dir, 'demands.jsonl');
  writeFileSync(demands, demandText);
  writeFileSync(conf, JSON.stringify({ ...c, ledgerDir: '.', controlDir: '.', timeoutSec: 2, cancelPerMin: 18 }));
  const args = [
    fileURLToPath(new URL('./contest.ts', import.meta.url)), 'reconcile',
    '--config', conf, '--team', c.team, '--base', base, '--demands', demands, '--run-id', 'close', '--respect-timed-windows',
  ];
  const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    p.stdout.on('data', (data) => { output += data; });
    p.stderr.on('data', (data) => { output += data; });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, output }));
  });
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /照合した需要 0 件/);
  assert.equal(api.posts.length, 1, '期限切れの予約を CLI 経由でも送り直さない');
  assert.equal(readLedger(c.ledgerFile).findLast((e) => e.demandId === 'D000003')?.outcome, 'unknown');
});

test('同じ種なら同じ需要・種が違えば違う・宿泊は大会の後だけ', () => {
  assert.deepEqual(gen(200, 0.2), gen(200, 0.2));
  assert.notDeepEqual(gen(200, 0.2, 'D', 7), gen(200, 0.2, 'D', 8));
  const ds = gen(300, 0.3);
  const ids = new Set(ds.map((d) => d.id));
  for (const d of ds.filter((x) => x.kind === 'cancel')) assert.ok(ids.has(d.target!) && Number(d.target!.slice(1)) < Number(d.id.slice(1)));
  for (const d of books(ds)) assert.ok(d.checkIn! >= '2027-01-10' && d.checkIn! < '2027-02-10');
  assert.throws(() => generateDemands(HOTELS, { seed: 1, count: 5, stayFrom: '2026-12-15', stayTo: '2027-01-10', contestEnd: '2026-12-17', cancelRate: 0, prefix: 'D' }), /大会の最終日/);
  // 判定の宿泊日（2027-03-22 泊〜。F7）には需要を作らない：stayTo は 3/22 まで（含まない）。セールの宿泊日も同じ
  assert.throws(() => generateDemands(HOTELS, { seed: 1, count: 5, stayFrom: '2027-03-01', stayTo: '2027-03-23', contestEnd: '2026-12-17', cancelRate: 0, prefix: 'D' }), /判定の宿泊日/);
  const edge = generateDemands(HOTELS, { seed: 3, count: 500, stayFrom: '2027-03-10', stayTo: '2027-03-22', contestEnd: '2026-12-17', cancelRate: 0, prefix: 'D' });
  for (const d of books(edge)) assert.ok(new Date(Date.parse(`${d.checkIn}T00:00:00Z`) + d.nights! * 86_400_000).toISOString().slice(0, 10) <= '2027-03-22', `${d.checkIn} ${d.nights}泊`);
  assert.throws(() => generateDemands(HOTELS, { seed: 1, count: 5, stayFrom: '2027-01-10', stayTo: '2027-02-10', contestEnd: '2026-12-17', cancelRate: 0, prefix: 'D',
    sale: { items: [{ ...SALE_ITEMS[0]!, stayDate: '2027-03-25' }], perItem: 1, from: '2026-12-16T21:00:00+09:00', to: '2026-12-17T23:59:00+09:00' } }), /判定の宿泊日/);
});

test('判定の施設（POCKESTAY の3施設）には通常の需要もセールの需要も作らない・含む一覧は配信の前に止める（X8）', () => {
  const withJudge = [...HOTELS, { code: 'TP-NAHA', roomTypes: [{ id: 9, code: 'DBL', capacity: 2 }] }, { code: 'TP-SHINJUKU', roomTypes: [{ id: 10, code: 'SGL', capacity: 1 }] }, { code: 'TP-NAMBA', roomTypes: [{ id: 11, code: 'SGL', capacity: 1 }] }];
  const items = [...SALE_ITEMS, { code: 'SALE9', hotelCode: 'TP-NAHA', roomTypeCode: 'DBL', stayDate: '2027-01-21' }];
  const ds = generateDemands(withJudge, { seed: 7, count: 2000, stayFrom: '2027-01-10', stayTo: '2027-02-10', contestEnd: '2026-12-17', cancelRate: 0.2, prefix: 'D', sale: { items, perItem: 3, from: '2026-12-16T21:00:00+09:00', to: '2026-12-17T23:59:00+09:00' } });
  const hs = new Set(books(ds).map((d) => d.hotel));
  for (const h of ['TP-NAHA', 'TP-SHINJUKU', 'TP-NAMBA']) assert.ok(!hs.has(h), `${h} に需要がある`);
  assert.ok(hs.has('H1') && hs.has('H2'));
  assert.deepEqual(books(ds).filter((d) => d.campaignCode).map((d) => d.campaignCode), ['SALE1', 'SALE1', 'SALE1']); // 判定の施設のセール（SALE9）は除く
  // 同じ種・同じ施設の一覧なら全チームに同じ需要（判定の施設の有無で作り方は変わらない＝除いた後の一覧から作る）
  assert.deepEqual(ds, generateDemands([...withJudge].reverse().filter((h) => h.code.startsWith('TP-')).concat(HOTELS), { seed: 7, count: 2000, stayFrom: '2027-01-10', stayTo: '2027-02-10', contestEnd: '2026-12-17', cancelRate: 0.2, prefix: 'D', sale: { items, perItem: 3, from: '2026-12-16T21:00:00+09:00', to: '2026-12-17T23:59:00+09:00' } }));
  // セールの対象が判定の施設だけなら作らない
  assert.throws(() => generateDemands(withJudge, { seed: 7, count: 5, stayFrom: '2027-01-10', stayTo: '2027-02-10', contestEnd: '2026-12-17', cancelRate: 0, prefix: 'D', sale: { items: [items[1]!], perItem: 1, from: '2026-12-16T21:00:00+09:00', to: '2026-12-17T23:59:00+09:00' } }), /判定の施設/);
  // 判定の施設だけの一覧からは作れない
  assert.throws(() => generateDemands(withJudge.filter((h) => h.code.startsWith('TP-')), { seed: 7, count: 5, stayFrom: '2027-01-10', stayTo: '2027-02-10', contestEnd: '2026-12-17', cancelRate: 0, prefix: 'D' }), /判定の施設を除くと0/);
  // X8 の前に作った一覧（判定の施設への需要を含む）は配信・照合の前に止める
  assert.throws(() => checkDemands([{ id: 'D000001', kind: 'book', hotel: 'TP-NAHA', room: 'DBL', checkIn: '2027-01-20', nights: 1, guests: 1 }]), /判定の施設/);
  assert.doesNotThrow(() => checkDemands(ds));
});

test('最後まで流すと、台帳の売上が API の本物の売上と一致する（返事が遅くても取り消しを飛ばさない）', async () => {
  const api = fakeApi({ delayMs: 40 });
  const c = setup(await api.start(), { ratePerSec: 200 });
  const ds = gen(150, 0.5);
  assert.equal((await runDemands(ds, c)).exit, 'done');
  const t = one(c);
  assert.equal(t.counts.skipped ?? 0, 0, '返事待ちの予約の取り消しを飛ばしていない');
  assert.ok(t.refunds > 0);
  assert.equal(sum(t), api.activeSales());
  assert.equal(api.posts.length, books(ds).length, '予約の需要は1回ずつだけ送った');
});

test('確定したのにエラーと返った予約（L-38）は「隠れ確定」に分け、照合を何回しても二重にしない', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000003', 'D000010']) });
  const c = setup(await api.start());
  const ds = gen(30);
  await runDemands(ds, c);
  assert.equal(one(c).counts.unknown, 2);
  const before = api.res.size;
  await reconcile(ds, { ...c, runId: 'rec1' });
  await reconcile(ds, { ...c, runId: 'rec2' });
  const t = one(c);
  assert.equal(api.res.size, before, '照合で予約を作り直していない');
  assert.equal(t.counts.found_existing, 2);
  assert.ok(t.salesHidden > 0);
  assert.equal(sum(t), api.activeSales());
  assert.equal(t.byRun.r1!.hidden, t.salesHidden, '隠れ確定は、照合の回ではなく元の営業回に数える');
});

test('元は確定していなかったもの（確定前の 500）は、照合で今できても既定で取り消し、売上に入れない', async () => {
  const api = fakeApi({ failBefore: new Set(['D000005']) });
  const c = setup(await api.start());
  const ds = gen(10);
  await runDemands(ds, c);
  await reconcile(ds, c);
  const es = readLedger(c.ledgerFile);
  assert.ok(es.some((e) => e.outcome === 'late_created') && es.some((e) => e.outcome === 'late_cancelled'));
  const t = one(c);
  assert.equal(t.salesLateKept, 0);
  assert.equal(sum(t), api.activeSales());
});

test('--keep-late で残した「今できた予約」は別の列に出る', async () => {
  const api = fakeApi({ failBefore: new Set(['D000005']) });
  const c = setup(await api.start());
  const ds = gen(10);
  await runDemands(ds, c);
  await reconcile(ds, c, { keepLate: true });
  const t = one(c);
  assert.ok(t.salesLateKept > 0);
  assert.equal(sum(t), api.activeSales());
});

test('取り消しが確定したのにエラーと返った（L-39）：照合で取り消しを確かめ、売上から外す', async () => {
  const ds = gen(80, 0.5);
  const targets = new Set(ds.filter((d) => d.kind === 'cancel').slice(0, 3).map((d) => d.target!));
  const api = fakeApi({ cancelCommitThen500: targets });
  const c = setup(await api.start());
  await runDemands(ds, c);
  assert.notEqual(one(c).salesOnTime, api.activeSales(), '照合の前は合わない（取り消しの結果が分からない）');
  await reconcile(ds, c);
  const t = one(c);
  assert.equal(sum(t), api.activeSales());
  assert.equal(t.counts.unknown ?? 0, 0);
});

test('照合で今できた予約の取り消しが失敗しても、隠れ確定にしない。次の照合で取り消しを送り直す', async () => {
  const api = fakeApi({ failBefore: new Set(['D000004']) });
  const c = setup(await api.start(), { throttleTries: 0 });
  const ds = gen(8);
  await runDemands(ds, c);
  api.opt.cancelLimit = { max: 0, windowMs: 60_000 }; // 取り消しがずっと 429
  await reconcile(ds, c);
  let t = one(c);
  assert.equal(t.counts.late_cancel_failed, 1);
  assert.equal(t.salesHidden, 0, '今できた予約を隠れ確定にしていない');
  assert.ok(t.salesLatePending > 0, '残っているかもしれない分は別の列に出す');
  assert.equal(sum(t), api.activeSales());
  await reconcile(ds, c); // まだ 429：同じ需要を「既にあった」にしない
  assert.equal(one(c).salesHidden, 0);
  api.opt.cancelLimit = undefined;
  await reconcile(ds, c);
  t = one(c);
  assert.equal(t.counts.late_cancelled, 1);
  assert.equal(t.salesLatePending, 0);
  assert.equal(sum(t), api.activeSales());
});

test('取り消しの回数制限（429）は、間を空けて送り直して通す', async () => {
  const api = fakeApi({ cancelLimit: { max: 4, windowMs: 200 } });
  const c = setup(await api.start(), { ratePerSec: 100, throttleWaitMs: 50, throttleTries: 8, cancelPerMin: 600_000 });
  const ds = gen(120, 0.6);
  await runDemands(ds, c);
  const es = readLedger(c.ledgerFile);
  assert.ok(es.some((e) => e.kind === 'cancel' && (e.tries ?? 1) > 1), '送り直した取り消しがある');
  const t = one(c);
  assert.equal(t.counts.throttled ?? 0, 0);
  assert.equal(sum(t), api.activeSales());
});

test('回数制限が解けなければ throttled と記録し、取り消せなかった予約は売上に残る（API と一致）', async () => {
  const api = fakeApi({ cancelLimit: { max: 0, windowMs: 60_000 } });
  const c = setup(await api.start(), { throttleTries: 1 });
  const ds = gen(60, 0.5);
  await runDemands(ds, c);
  const t = one(c);
  assert.ok((t.counts.throttled ?? 0) > 0);
  assert.equal(t.refunds, 0);
  assert.equal(sum(t), api.activeSales());
});

test('停止→再開：送り中の取引は最後まで終わり、再開は続きから（同じ需要を送り直さない）', async () => {
  const api = fakeApi({ delayMs: 30 });
  const c = setup(await api.start(), { ratePerSec: 100 });
  const ds = gen(60);
  const run1 = runDemands(ds, c);
  await waitFor(() => api.posts.length >= 5);
  ctl(c, 'stop');
  assert.equal((await run1).exit, 'stopped');
  const es1 = readLedger(c.ledgerFile);
  const sent1 = es1.filter((e) => e.outcome === 'sent').length;
  assert.equal(es1.filter((e) => e.outcome !== 'sent').length, sent1, '止めたとき、送り中の取引は全部結果まで記録された');
  assert.ok(sent1 > 0 && sent1 < 60);
  ctl(c, 'run');
  assert.equal((await runDemands(ds, { ...c, runId: 'r2' })).exit, 'done');
  assert.equal(api.posts.length, 60);
  assert.equal(new Set(api.posts).size, 60, '2回に分けても、各需要は1回だけ');
  const t = one(c);
  assert.equal(sum(t), api.activeSales());
  assert.ok(t.byRun.r1!.onTime > 0 && t.byRun.r2!.onTime > 0, '営業回ごとに分けて出る');
});

test('一時停止中は新しい需要を送らない（送り中は待つ）、再開すると続ける', async () => {
  const api = fakeApi({ delayMs: 20 });
  const c = setup(await api.start(), { ratePerSec: 200 });
  const ds = gen(80);
  const run = runDemands(ds, c);
  await waitFor(() => api.posts.length >= 5);
  ctl(c, 'pause');
  await new Promise((r) => setTimeout(r, 150)); // 送り中が終わるまで
  const atPause = api.posts.length;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(api.posts.length, atPause, '一時停止中に新しく送っていない');
  assert.ok(atPause < 80);
  ctl(c, 'run');
  assert.equal((await run).exit, 'done');
  assert.equal(api.posts.length, 80);
});

test('緊急停止：送り中を打ち切り「結果不明」として残す（照合で確かめられる）', async () => {
  const api = fakeApi({ delayMs: 300 });
  const c = setup(await api.start(), { ratePerSec: 100 });
  const ds = gen(50);
  const run = runDemands(ds, c);
  await waitFor(() => api.posts.length >= 3);
  const t0 = Date.now();
  ctl(c, 'abort');
  assert.equal((await run).exit, 'aborted');
  assert.ok(Date.now() - t0 < 1000, '送り中の返事を待たずに抜けた');
  assert.ok(readLedger(c.ledgerFile).some((e) => e.outcome === 'unknown' && e.code === 'aborted'));
  await new Promise((res) => setTimeout(res, 400)); // 偽物の API 側では確定している
  await reconcile(ds, c);
  assert.equal(sum(one(c)), api.activeSales(), '打ち切った分も照合で正しく数えられる');
});

test('一時停止で送り中を待っている間も、緊急停止は効く', async () => {
  const api = fakeApi({ delayMs: 1500 });
  const c = setup(await api.start(), { ratePerSec: 100, timeoutMs: 5000 });
  const run = runDemands(gen(30), c);
  await waitFor(() => api.posts.length >= 3);
  ctl(c, 'pause');
  await new Promise((r) => setTimeout(r, 100));
  const t0 = Date.now();
  ctl(c, 'abort');
  assert.equal((await run).exit, 'aborted');
  assert.ok(Date.now() - t0 < 800, `待ちの途中でも打ち切った（${Date.now() - t0}ms）`);
});

test('最後の需要を送り終えて送り中を待っている間の緊急停止も aborted と返す', async () => {
  const api = fakeApi({ delayMs: 1500 });
  const c = setup(await api.start(), { ratePerSec: 500, timeoutMs: 5000 });
  const run = runDemands(gen(5), c);
  await waitFor(() => api.posts.length >= 5);
  ctl(c, 'abort');
  assert.equal((await run).exit, 'aborted');
});

test('メンテの時間帯は送らない（操作の印が run でも）', async () => {
  const api = fakeApi();
  const jst = new Date(Date.now() + 9 * 3_600_000);
  const hh = (h: number) => `${String((h + 24) % 24).padStart(2, '0')}:00`;
  const c = setup(await api.start(), { maintenance: [{ from: hh(jst.getUTCHours() - 1), to: hh(jst.getUTCHours() + 2) }] });
  const run = runDemands(gen(20), c);
  await new Promise((r) => setTimeout(r, 200));
  ctl(c, 'stop');
  assert.equal((await run).exit, 'stopped');
  assert.equal(api.posts.length, 0);
});

test('メンテの時間帯の判定（日本時間・日をまたぐ）と形の検査', () => {
  const at = (hhmm: string) => new Date(`2026-12-14T${hhmm}:00+09:00`);
  const w = [{ from: '12:00', to: '15:00' }];
  assert.equal(inMaintenance(at('11:59'), w), false);
  assert.equal(inMaintenance(at('12:00'), w), true);
  assert.equal(inMaintenance(at('14:59'), w), true);
  assert.equal(inMaintenance(at('15:00'), w), false);
  const night = [{ from: '23:00', to: '02:00' }];
  assert.equal(inMaintenance(at('23:30'), night), true);
  assert.equal(inMaintenance(at('01:00'), night), true);
  assert.equal(inMaintenance(at('03:00'), night), false);
  assert.throws(() => checkWindows([{ from: '9:00', to: '10:00' }]));
  assert.throws(() => checkWindows([{ from: '24:00', to: '10:00' }]));
  assert.throws(() => checkWindows([{ from: '10:00', to: '10:00' }]));
});

test('操作の印が無い・読めないときは送らない（明示した時だけ流す）', async () => {
  const api = fakeApi();
  const c = setup(await api.start());
  writeFileSync(c.controlFile, 'こわれた');
  const run = runDemands(gen(10), c);
  await new Promise((r) => setTimeout(r, 150));
  ctl(c, 'stop');
  await run;
  assert.equal(api.posts.length, 0);
});

test('同時に送れる上限を超えた需要は送らず busy（売上に入れない・後で送り直さない）', async () => {
  const api = fakeApi({ delayMs: 200 });
  const c = setup(await api.start(), { ratePerSec: 200, maxInFlight: 2 });
  const ds = gen(20);
  await runDemands(ds, c);
  const t = one(c);
  assert.ok((t.counts.busy ?? 0) > 0);
  assert.ok(api.maxInflight <= 2);
  assert.equal(sum(t), api.activeSales());
  await runDemands(ds, { ...c, runId: 'r2' });
  assert.equal(api.posts.length, 20 - t.counts.busy!, 'busy にした需要を、再開で送り直していない');
});

test('確認用の負荷（K で始まる需要・scoring false）は採点に入れない', async () => {
  const api = fakeApi();
  const c = setup(await api.start());
  await runDemands(gen(10), c);
  const c2 = { ...setup(c.base), contest: 'check', scoring: false };
  await runDemands(gen(10, 0, 'K'), c2);
  assert.equal(tally(readLedger(c2.ledgerFile)).length, 0);
  assert.equal(tally(readLedger(c2.ledgerFile), { includeCheck: true })[0]!.demands, 10);
  const c3 = setup(c.base); // scoring true の設定でも、K の需要は採点に入らない
  await runDemands(gen(5, 0, 'K'), c3);
  assert.equal(tally(readLedger(c3.ledgerFile)).length, 0);
});

test('大会が違う台帳は混ぜない（同じ需要 ID でも別々に数える）', async () => {
  const api = fakeApi();
  const c = setup(await api.start());
  await runDemands(gen(10), c);
  await runDemands(gen(10), { ...c, contest: 'other', ledgerFile: c.ledgerFile.replace('test-team2', 'other-team2') });
  const ts = tally([...readLedger(c.ledgerFile), ...readLedger(c.ledgerFile.replace('test-team2', 'other-team2'))]);
  assert.deepEqual(ts.map((t) => t.contest), ['other', 'test']);
  assert.equal(ts[0]!.salesOnTime + ts[1]!.salesOnTime, api.activeSales());
});

test('別の需要の一覧で再開・照合しようとしたら止まる', async () => {
  const api = fakeApi();
  const c = setup(await api.start());
  await runDemands(gen(10), c);
  await assert.rejects(runDemands(gen(10, 0, 'D', 99), { ...c, demandsHash: 'h2' }), /別の需要の一覧/);
  await assert.rejects(reconcile(gen(10), { ...c, demandsHash: 'h2' }), /別の需要の一覧/);
});

test('宿泊日が過ぎて照合できないものは unresolvable（結果不明のままにしない）', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000002']) });
  const c = setup(await api.start());
  const ds = gen(5);
  await runDemands(ds, c);
  api.opt.today = '2027-12-31';
  await reconcile(ds, c);
  assert.equal(one(c).counts.unresolvable, 1);
});

test('同じ大会・チームの配信を2つ同時に動かさない（印に持ち主を書く）', async () => {
  const api = fakeApi();
  const c = setup(await api.start());
  const release = takeLock(c.ledgerFile);
  await assert.rejects(runDemands(gen(5), c), /既に動いている.*pid \d+/);
  release();
  await runDemands(gen(5), c);
  assert.equal(api.posts.length, 5);
});

test('満室は「正しい拒否」で売上に入らない', async () => {
  const api = fakeApi({ stock: 0 });
  const c = setup(await api.start());
  await runDemands(gen(10), c);
  const t = one(c);
  assert.equal(t.salesOnTime, 0);
  assert.equal(t.counts.rejected, 10);
});

test('台帳の最後の行が書きかけでも止まらず、退避してから続きを書く。途中の行が壊れていたら止まる', async () => {
  const api = fakeApi();
  const c = setup(await api.start());
  const ds = gen(20);
  await runDemands(ds.slice(0, 10), c);
  appendFileSync(c.ledgerFile, '{"at":"2027-01-01T00:00:00Z","contest":"te'); // 書いている途中で止まった跡
  const warns: string[] = [];
  readLedger(c.ledgerFile, (w) => warns.push(w));
  assert.equal(warns.length, 1);
  await runDemands(ds, c);
  assert.ok(existsSync(`${c.ledgerFile}.corrupt`));
  assert.ok(readFileSync(c.ledgerFile, 'utf8').endsWith('\n'));
  assert.equal(sum(one(c)), api.activeSales());
  writeFileSync(c.ledgerFile, readFileSync(c.ledgerFile, 'utf8').replace('\n', '\n{こわれた}\n'));
  assert.throws(() => readLedger(c.ledgerFile), /2 行目を読めない/);
});

test('途中で抜けても（process.exit）「動いている」印を残さない', async () => {
  const { spawnSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const f = join(mkdtempSync(join(tmpdir(), 'contest-')), 'ledger.jsonl');
  const lib = pathToFileURL(join(import.meta.dirname, 'contest-lib.ts')).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(lib)}); m.takeLock(process.argv[1]); process.exit(130);`, f]);
  assert.equal(r.status, 130, String(r.stderr));
  assert.equal(existsSync(`${f}.lock`), false);
});

test('結果不明だった予約が、照合の前に（運営・ホテルの手で）取り消されていたら、隠れ確定にしない', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000002']) });
  const c = setup(await api.start());
  const ds = gen(5);
  await runDemands(ds, c);
  for (const r of api.res.values()) if (r.email === 'd000002@demand.example.com') r.status = 'cancelled';
  await reconcile(ds, c);
  const t = one(c);
  assert.equal(t.counts.found_cancelled, 1);
  assert.equal(t.salesHidden, 0);
  assert.equal(sum(t), api.activeSales());
});

test('照合の返事に予約の状態が無い・想定外なら、隠れ確定にも取り消し済みにもせず unresolvable', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000002']) });
  const c = setup(await api.start());
  const ds = gen(5);
  await runDemands(ds, c);
  for (const r of api.res.values()) if (r.email === 'd000002@demand.example.com') r.status = 'pending';
  await reconcile(ds, c);
  const t = one(c);
  assert.equal(t.counts.unresolvable, 1);
  assert.equal(t.salesHidden, 0);
});

test('取り消しは API の回数制限より遅く送り、429 の待ちで予約の枠を占めない（予約が busy にならない）', async () => {
  const api = fakeApi({ cancelLimit: { max: 10, windowMs: 1000 } });
  const c = setup(await api.start(), { ratePerSec: 25, cancelPerMin: 540 });
  const seed = gen(25);
  const initial = seed.slice(0, 12);
  const cancels: Demand[] = seed.slice(12, 24).map((d, i) => ({ id: d.id, kind: 'cancel', target: initial[i]!.id }));
  const afterQueue = seed[24]!;
  await runDemands(initial, c);
  let firstCancel = true;
  c.transport = { async postOnce(request) {
    // 取り消しが一件も完了していない間に、すでに予約済みの12件の取り消しと次の予約を処理させる。
    if (request.path === '/api/reservations/cancel' && firstCancel) {
      firstCancel = false;
      await waitFor(() => readLedger(c.ledgerFile).some((e) => e.demandId === afterQueue.id && (e.outcome === 'sent' || e.outcome === 'busy')), 8000);
    }
    return localTransport(request);
  } };
  await runDemands([...initial, ...cancels, afterQueue], { ...c, runId: 'queue', maxInFlight: 5 });
  const t = one(c);
  assert.equal(t.counts.busy ?? 0, 0, '予約も取り消しも busy にならない');
  assert.equal(api.cancelTimes.length, cancels.length, '取り消しの列を最後まで送る');
  assert.equal(t.counts.throttled ?? 0, 0);
  assert.ok(!readLedger(c.ledgerFile).some((e) => e.status === 429), '送る側で間引くので 429 が出ない');
  assert.equal(sum(t), api.activeSales());
});

test('照合で予約が 429 なら結果不明のまま残し、次の照合で確かめる', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000002']) });
  const c = setup(await api.start(), { throttleTries: 0 });
  const ds = gen(5);
  await runDemands(ds, c);
  api.opt.bookBlocked = true;
  await reconcile(ds, c);
  assert.equal(one(c).salesHidden, 0);
  api.opt.bookBlocked = false;
  await reconcile(ds, c);
  const t = one(c);
  assert.equal(t.counts.found_existing, 1);
  assert.equal(sum(t), api.activeSales());
});

test('--keep-late で残した予約は、次の普通の照合でも取り消さない', async () => {
  const api = fakeApi({ failBefore: new Set(['D000005']) });
  const c = setup(await api.start());
  const ds = gen(10);
  await runDemands(ds, c);
  await reconcile(ds, c, { keepLate: true });
  const kept = one(c).salesLateKept;
  assert.ok(kept > 0);
  await reconcile(ds, c);
  const t = one(c);
  assert.equal(t.salesLateKept, kept);
  assert.equal(sum(t), api.activeSales());
});

test('一時停止の待ちで緊急停止を読んだら、印を run に戻しても配信を続けずに抜ける', async () => {
  const api = fakeApi({ delayMs: 800 });
  const c = setup(await api.start(), { ratePerSec: 100, timeoutMs: 5000, pollMs: 5 });
  const run = runDemands(gen(30), c);
  await waitFor(() => api.posts.length >= 3);
  ctl(c, 'pause');
  await new Promise((r) => setTimeout(r, 50));
  ctl(c, 'abort');
  // 待ちが緊急停止を読んで打ち切った（送り中が結果不明として書かれた）らすぐ run に戻す
  await waitFor(() => readLedger(c.ledgerFile).some((e) => e.code === 'aborted'));
  ctl(c, 'run');
  assert.equal((await run).exit, 'aborted');
});

test('照合の取り消しにも送る速さの上限がかかる（回数制限に当たらない）', async () => {
  const ds = gen(60, 0.5);
  const all = new Set(ds.filter((d) => d.kind === 'cancel').map((d) => d.target!));
  const targets = new Set([...all].slice(0, 4)); // 取り消しの需要の送り直し 4件
  const lost = new Set(ds.filter((d) => d.kind === 'book' && !all.has(d.id)).slice(0, 4).map((d) => d.id)); // 今できた予約の取り消し 4件
  const api = fakeApi({ cancelCommitThen500: targets, failBefore: lost });
  const c = setup(await api.start());
  await runDemands(ds, c);
  api.opt.cancelLimit = { max: 3, windowMs: 1000 }; // 照合のときだけ厳しい制限
  const t0 = Date.now();
  await reconcile(ds, { ...c, cancelPerMin: 150, throttleTries: 0 }); // 毎秒2.5件まで
  const es = readLedger(c.ledgerFile);
  assert.equal(es.filter((e) => e.outcome === 'late_cancelled').length, 4, '今できた予約も取り消した');
  assert.ok(!es.some((e) => e.status === 429), '照合の取り消しで 429 が出ない');
  assert.ok(Date.now() - t0 >= 7 * 400 - 100, '8件を間を空けて送った');
  const t = one(c);
  assert.equal(sum(t), api.activeSales());
});

// ---------- 照合の途中で落ちた・返事を失ったとき（12/6 GPT の指摘） ----------
// 照合の送り直しでできた予約を、次の照合で「元からあった（隠れ確定）」と決めつけない
const mark = (c: RunConfig, id: string, at: Date) =>
  appendFileSync(c.ledgerFile, JSON.stringify({ at: at.toISOString(), contest: c.contest, team: c.team, runId: 'crashed', demandsHash: c.demandsHash, apiId: c.apiId, demandId: id, scoring: true, kind: 'reconcile', outcome: 'recheck_sent' }) + '\n');

test('照合の送り直しで予約ができたのに返事を失ったら、次の照合で隠れ確定にせず「見分けられない」に分ける', async () => {
  // 元の申し込み：確定せずに 500 → 照合1：送り直しで確定したのに 500 → 照合2：同じキーで 200（既にある）
  const api = fakeApi({ failBefore: new Set(['D000004']), commitThen500: new Set(['D000004']) });
  const c = setup(await api.start());
  const ds = gen(10);
  await runDemands(ds, c);
  await reconcile(ds, { ...c, runId: 'rec1' });
  assert.equal(readLedger(c.ledgerFile).filter((e) => e.demandId === 'D000004' && e.outcome === 'recheck_sent').length, 1, '送り直す前に印を書く');
  await reconcile(ds, { ...c, runId: 'rec2' });
  const t = one(c);
  assert.equal(t.counts.found_ambiguous, 1);
  assert.equal(t.counts.found_existing ?? 0, 0, '隠れ確定にしない');
  assert.equal(t.salesHidden, 0);
  assert.ok(t.salesAmbiguous > 0);
  assert.equal(Object.values(t.byRun).reduce((a, v) => a + v.onTime + v.hidden, 0), t.salesOnTime + t.salesHidden, '見分けられない分は営業回の列に入れない');
  assert.equal(sum(t), api.activeSales());
});

test('照合が送り直しの印を書いた直後に落ち、送り直しが届いて予約ができていたら、次の照合で「見分けられない」', async () => {
  const api = fakeApi({ failBefore: new Set(['D000002']) });
  const base = await api.start();
  const c = setup(base);
  const ds = gen(6);
  await runDemands(ds, c); // D000002 は確定前の 500 で結果不明
  mark(c, 'D000002', new Date());
  // 落ちたプロセスの送り直しが API に届いて予約ができた（台帳には何も書かれていない）
  const d = ds.find((x) => x.id === 'D000002')!;
  const rt = HOTELS.flatMap((h) => h.roomTypes.map((r) => ({ h: h.code, ...r }))).find((r) => r.h === d.hotel && r.code === d.room)!;
  const r = await fetch(`${base}/api/reservations`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': idemKey(c.contest, c.team, d.id) }, body: JSON.stringify(bookBody(d, rt.id)) });
  assert.equal(r.status, 201);
  await reconcile(ds, { ...c, runId: 'rec2' });
  const t = one(c);
  assert.equal(t.counts.found_ambiguous, 1);
  assert.equal(t.salesHidden, 0);
  assert.equal(sum(t), api.activeSales());
});

test('前の照合が送り直しの印を書いて落ちても、印より前に書いた 201 の予約より前にできていれば隠れ確定のまま（運営の時計は見ない）', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000003']) });
  const c = setup(await api.start(), { ratePerSec: 50 }); // 20 ms おき：D000004〜6 の作成時刻は D000003 より後
  const ds = gen(6);
  await runDemands(ds, c); // D000003 は確定してから 500（元の申し込みでできた）
  mark(c, 'D000003', new Date(Date.now() - 3_600_000)); // 印の時刻は1時間前（運営の時計が戻った）。見分けには使わない
  await reconcile(ds, { ...c, runId: 'rec2' });
  const t = one(c);
  assert.equal(t.counts.found_existing, 1);
  assert.equal(t.counts.found_ambiguous ?? 0, 0);
  assert.ok(t.salesHidden > 0);
  assert.equal(sum(t), api.activeSales());
});

test('印より前に書いた 201 の予約が、どれもその予約より前にできていれば、前からあっても見分けられない（安全側）', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000003']) });
  const c = setup(await api.start(), { ratePerSec: 50 });
  const ds = gen(3);
  await runDemands(ds, c); // D000003 が最後：その後の 201 が無い
  mark(c, 'D000003', new Date(Date.now() + 3_600_000)); // 印の時刻は1時間後でも、見分けには使わない
  await reconcile(ds, { ...c, runId: 'rec2' });
  const t = one(c);
  assert.equal(t.counts.found_ambiguous, 1);
  assert.equal(t.counts.found_existing ?? 0, 0);
  assert.equal(sum(t), api.activeSales());
});

test('12/8 GPT の再レビュー⑥：照合の途中で運営の時計を後ろへ補正し、印の後に時刻の戻った 201 の行が並んでも、送り直しでできた予約を隠れ確定にしない', async () => {
  // 元の申し込み：確定せずに 500 → 照合1：送り直しで確定したのに 500（返事を失った）
  const api = fakeApi({ failBefore: new Set(['D000004']), commitThen500: new Set(['D000004']) });
  const c = setup(await api.start(), { ratePerSec: 50 });
  const ds = gen(6);
  await runDemands(ds, c);
  await reconcile(ds, { ...c, runId: 'rec1' });
  // 印の後に、時刻の戻った（at が印より前の）201 の行を2本足す。作成時刻はずっと後（印の後の行で mark を進めると隠れ確定になる）
  const recAt = Date.parse(readLedger(c.ledgerFile).find((e) => e.demandId === 'D000004' && e.outcome === 'recheck_sent')!.at);
  for (const [i, dt] of [[1, -4500], [2, 1100]] as const)
    appendFileSync(c.ledgerFile, JSON.stringify({ at: new Date(recAt + dt).toISOString(), contest: c.contest, team: c.team, runId: 'other', demandsHash: c.demandsHash, apiId: c.apiId, demandId: `X00000${i}`, scoring: false, kind: 'book', outcome: 'confirmed', status: 201, ms: 100, createdAt: new Date(recAt + 60_000).toISOString() }) + '\n');
  await reconcile(ds, { ...c, runId: 'rec2' });
  const t = one(c);
  assert.equal(t.counts.found_ambiguous, 1);
  assert.equal(t.counts.found_existing ?? 0, 0, '隠れ確定にしない');
});

test('見分けられるかの判定：前の送り直しが無ければ元からあった・印の前に 201 が無い／作成時刻が読めなければ見分けられない・印の前の 201 の作成時刻の最大より前なら前からあった', () => {
  const m = Date.parse('2026-12-14T03:00:10.000Z');
  assert.equal(madeByEarlierRecheck(undefined, '2026-12-14T03:00:20.000Z'), false);
  assert.equal(madeByEarlierRecheck({}, '2026-12-14T03:00:01.000Z'), true, '印の前に 201 が無い');
  assert.equal(madeByEarlierRecheck({ mark: m }, undefined), true);
  assert.equal(madeByEarlierRecheck({ mark: m }, 'not a time'), true);
  assert.equal(madeByEarlierRecheck({ mark: m }, '2026-12-14T03:00:09.999Z'), false, '1 ms でも前なら前からあった');
  assert.equal(madeByEarlierRecheck({ mark: m }, '2026-12-14T03:00:10.000Z'), true, '同じ時刻は見分けられない');
  assert.equal(madeByEarlierRecheck({ mark: m }, '2026-12-14T03:00:11.000Z'), true);
  // 時差の無い形は読まない（運営の PC の日本時間で読まれて 9 時間ずれる）。時差付きは読む
  assert.equal(madeByEarlierRecheck({ mark: m }, '2026-12-14 03:00:05'), true, '時差の無い形は見分けられない');
  assert.equal(madeByEarlierRecheck({ mark: m }, '2026-12-14T12:00:09.000+09:00'), false, '時差付きは読む（03:00:09Z）');
});

test('見分けの境目は作成時刻の最大：送り直しの印より前に台帳へ書いた 201 の作成時刻のうち最大（書いた順や行の時刻ではない。印の後の行・200・作成時刻の読めない行は使わない）', () => {
  const row = (demandId: string, extra: Record<string, unknown>) => ({ at: '2026-12-14T00:00:00.000Z', contest: 'x', team: 't', runId: 'r', demandsHash: 'h', apiId: 'A', demandId, scoring: true, kind: 'book' as const, outcome: 'confirmed' as const, ...extra });
  const entries = [
    row('D1', { status: 201, createdAt: '2026-12-14T03:00:05.000Z' }),
    row('D2', { status: 201, createdAt: '2026-12-14T03:00:03.000Z' }), // 後に書いたが、作成は前（同時に送った返事の順が入れ替わった）
    row('D3', { status: 201, createdAt: 'not a time' }),
    row('D6', { status: 201, createdAt: '2026-12-14 09:00:00' }), // 時差の無い形は境目に使わない
    row('D4', { status: 200, createdAt: '2026-12-14T03:00:09.000Z' }),
    row('D9', { kind: 'reconcile', outcome: 'recheck_sent', at: '2026-12-14T09:00:00.000Z' }), // 印の時刻（運営の時計）は使わない
    row('D5', { status: 201, createdAt: '2026-12-14T03:00:30.000Z' }), // 印の後の行は使わない
  ];
  const s = ledgerState(entries as never, 'x', 't', 'h', 'A').get('D9')!;
  assert.deepEqual(s.recheck, { mark: Date.parse('2026-12-14T03:00:05.000Z') });
  assert.equal(madeByEarlierRecheck(s.recheck, '2026-12-14T03:00:04.999Z'), false);
  assert.equal(madeByEarlierRecheck(s.recheck, '2026-12-14T03:00:05.000Z'), true);
});

test('照合を何度くり返しても、見分けの境目は最初に返事を失った送り直しの時点のまま（後から増えた 201 で引き上げない）', () => {
  const row = (demandId: string, extra: Record<string, unknown>) => ({ at: '2026-12-14T00:00:00.000Z', contest: 'x', team: 't', runId: 'r', demandsHash: 'h', apiId: 'A', demandId, scoring: true, kind: 'book' as const, outcome: 'confirmed' as const, ...extra });
  const lost = (runId: string) => [row('D9', { runId, kind: 'reconcile', outcome: 'recheck_sent' }), row('D9', { runId, kind: 'reconcile', outcome: 'unknown', status: 500 })];
  const entries = [
    row('D1', { status: 201, createdAt: '2026-12-14T03:00:05.000Z' }),
    ...lost('rec1'), // 照合1：送り直しの返事を失った（境目 03:00:05）
    row('D2', { status: 201, createdAt: '2026-12-14T04:00:00.000Z' }),
    ...lost('rec2'), // 照合2：また失った（境目は 03:00:05 のまま）
    row('D3', { status: 201, createdAt: '2026-12-14T05:00:00.000Z' }),
    row('D9', { runId: 'rec3', kind: 'reconcile', outcome: 'recheck_sent' }), // 照合3：印の後に落ちた
  ];
  const s = ledgerState(entries as never, 'x', 't', 'h', 'A').get('D9')!;
  assert.deepEqual(s.recheck, { mark: Date.parse('2026-12-14T03:00:05.000Z') });
  assert.equal(madeByEarlierRecheck(s.recheck, '2026-12-14T03:30:00.000Z'), true, '照合1の後にできた予約は、照合2の前の 201 より前でも見分けられない');
  // 照合1の返事が確かに届いた（429）なら、その印は数えず、照合2の印の時点の境目を使う
  const ok429 = [entries[0], row('D9', { runId: 'rec1', kind: 'reconcile', outcome: 'recheck_sent' }), row('D9', { runId: 'rec1', kind: 'reconcile', outcome: 'unknown', status: 429 }), entries[3], ...lost('rec2')];
  assert.deepEqual(ledgerState(ok429 as never, 'x', 't', 'h', 'A').get('D9')!.recheck, { mark: Date.parse('2026-12-14T04:00:00.000Z') });
});

test('お客様の待ち時間が短くても、ホテル一覧は待って読む（準備で落ちて1件も送らない、にしない）', async () => {
  const api = fakeApi({ hotelsDelayMs: 150 });
  const c = setup(await api.start(), { timeoutMs: 50 });
  const r = await runDemands(gen(5), c);
  assert.equal(r.exit, 'done');
  assert.equal(api.posts.length, 5);
});

test('落ちた送り直しの後の照合が 503・429 で返っても、落ちた送り直しの印を忘れない（その後に見つかった予約は見分けられない）', async () => {
  for (const second of [503, 429]) {
    const api = fakeApi({ failBefore: new Set(['D000002']) });
    const base = await api.start();
    const c = setup(base, { throttleTries: 0 });
    const ds = gen(6);
    await runDemands(ds, c); // D000002 は確定前の 500 で結果不明
    mark(c, 'D000002', new Date(Date.now() - 60_000)); // 1回目の照合：印を書いて落ちた
    // 落ちた送り直しが届いて予約ができていた（台帳には何も書かれていない）
    const d = ds.find((x) => x.id === 'D000002')!;
    const rt = HOTELS.flatMap((h) => h.roomTypes.map((r) => ({ h: h.code, ...r }))).find((r) => r.h === d.hotel && r.code === d.room)!;
    const r = await fetch(`${base}/api/reservations`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': idemKey(c.contest, c.team, d.id) }, body: JSON.stringify(bookBody(d, rt.id)) });
    assert.equal(r.status, 201);
    // 2回目の照合：送り直しが 503（返事が無い）か 429（何もしていない）で返る
    if (second === 503) api.opt.bookFailWith = 503;
    else api.opt.bookBlocked = true;
    await reconcile(ds, { ...c, runId: 'rec2' });
    api.opt.bookFailWith = undefined;
    api.opt.bookBlocked = false;
    // 3回目の照合：既にある（作成時刻は1回目の印より後）
    await reconcile(ds, { ...c, runId: 'rec3' });
    const t = one(c);
    assert.equal(t.counts.found_ambiguous, 1, `2回目が ${second}`);
    assert.equal(t.salesHidden, 0, `2回目が ${second}`);
    assert.equal(sum(t), api.activeSales());
  }
});

// ---------- 成功の状態だけ届いて本文が切れたとき（12/7 GPT の再レビュー・台帳 L-44） ----------
test('予約に 201 が返って本文が切れたら、結果不明にして照合で隠れ確定として拾う（error にして照合から外さない）', async () => {
  const api = fakeApi({ cutBody: new Set(['D000003']) });
  const c = setup(await api.start());
  const ds = gen(6);
  await runDemands(ds, c);
  const e = readLedger(c.ledgerFile).filter((x) => x.demandId === 'D000003' && x.kind === 'book').at(-1)!;
  assert.equal(e.outcome, 'unknown');
  assert.equal(e.code, 'body_unreadable');
  await reconcile(ds, { ...c, runId: 'rec1' });
  const t = one(c);
  assert.equal(t.counts.found_existing, 1);
  assert.equal(t.counts.found_ambiguous ?? 0, 0);
  assert.equal(sum(t), api.activeSales());
});

test('照合の送り直しに 201 が返って本文が切れたら、次の照合で「今できた予約」として取り消す（見分けられない・隠れ確定にしない）', async () => {
  // 元の申し込み：確定せずに 500 → 照合1：送り直しで確定し 201 だが本文が切れる → 照合2：同じキーで 200（既にある）
  const api = fakeApi({ failBefore: new Set(['D000004']), cutBody: new Set(['D000004']) });
  const c = setup(await api.start());
  const ds = gen(10);
  await runDemands(ds, c);
  await reconcile(ds, { ...c, runId: 'rec1' });
  const mid = readLedger(c.ledgerFile).filter((x) => x.demandId === 'D000004').at(-1)!;
  assert.equal(mid.outcome, 'unknown', '照合から外さない（unresolvable にしない）');
  assert.equal(mid.status, 201);
  const r = await reconcile(ds, { ...c, runId: 'rec2' });
  assert.ok(r.checked > 0, '次の照合で送り直す');
  const t = one(c);
  const es = readLedger(c.ledgerFile).filter((x) => x.demandId === 'D000004');
  assert.ok(es.some((x) => x.outcome === 'late_created'), '今できた予約と書く');
  assert.equal(t.counts.late_cancelled, 1, '最後は取り消し済み');
  assert.equal(t.counts.found_ambiguous ?? 0, 0);
  assert.equal(t.counts.found_existing ?? 0, 0);
  assert.equal(sum(t), api.activeSales());
});

test('照合の送り直しに 200 が返って本文が切れても、その予約は前からあった（次の照合で隠れ確定。返事は来たので見分けられないにしない）', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000003']), cutBody: new Set(['D000003']) });
  const c = setup(await api.start(), { ratePerSec: 50 });
  const ds = gen(3); // D000003 が最後：照合1の返事を「失った」と取り違えると、印の前に D000003 より後の 201 が無く見分けられないになる
  await runDemands(ds, c); // 確定してから 500（cutBody はまだ使われない）
  await reconcile(ds, { ...c, runId: 'rec1' }); // 200 だが本文が切れる
  await reconcile(ds, { ...c, runId: 'rec2' });
  const t = one(c);
  assert.equal(t.counts.found_existing, 1);
  assert.equal(t.counts.found_ambiguous ?? 0, 0);
  assert.equal(sum(t), api.activeSales());
});

test('取り消しに 200 が返って本文が切れたら、結果不明にして照合で取り消し済みを確かめる', async () => {
  const ds = gen(40, 0.5);
  const k = ds.find((d) => d.kind === 'cancel')!;
  const api = fakeApi({ cancelCutBody: new Set([k.target!]) });
  const c = setup(await api.start());
  await runDemands(ds, c);
  const e = readLedger(c.ledgerFile).filter((x) => x.demandId === k.id).at(-1)!;
  assert.equal(e.outcome, 'unknown');
  await reconcile(ds, { ...c, runId: 'rec1' });
  const last = readLedger(c.ledgerFile).filter((x) => x.demandId === k.id).at(-1)!;
  assert.equal(last.outcome, 'cancelled');
  assert.equal(sum(one(c)), api.activeSales());
});

// ---------- 時計の差（12/7 GPT の再レビュー：2秒は暫定値。DB の時計の遅れを台帳から実測する） ----------
test('DB の時計が運営より5秒遅れていても、照合の送り直しでできた予約を隠れ確定にしない（遅れを実測して幅を広げる）', async () => {
  const api = fakeApi({ failBefore: new Set(['D000004']), commitThen500: new Set(['D000004']), clockOffsetMs: -5000 });
  const c = setup(await api.start());
  const ds = gen(10);
  await runDemands(ds, c);
  await reconcile(ds, { ...c, runId: 'rec1' }); // 送り直しで確定したのに 500
  await reconcile(ds, { ...c, runId: 'rec2' });
  const t = one(c);
  assert.equal(t.counts.found_ambiguous, 1, '決め打ちの2秒なら作成時刻が印の5秒前に見えて隠れ確定になる');
  assert.equal(t.salesHidden, 0);
});

test('予約の行に送る直前の時刻（sentAt）を残す：人が時計の飛びを調べるための記録（12/8）', async () => {
  const api = fakeApi({});
  const c = setup(await api.start());
  await runDemands(gen(5), c);
  const rows = readLedger(c.ledgerFile).filter((e) => e.status === 201);
  assert.ok(rows.length >= 1);
  for (const e of rows) {
    const sent = Date.parse(e.sentAt ?? '');
    assert.ok(!Number.isNaN(sent), `sentAt が無い：${JSON.stringify(e)}`);
    // 送る直前に取る：応答時間の分だけ at より前（ミリ秒の切り捨て・丸めの分だけ許す）
    assert.ok(sent <= Date.parse(e.at) - (e.ms ?? 0) + 2, `sentAt が遅い：${e.sentAt} / ${e.at} / ${e.ms}`);
  }
});

test('印より前に今できた予約（201）が台帳に1件も無ければ、前に送り直した予約は見分けられないに入れる', async () => {
  const api = fakeApi({ commitThen500: new Set(['D000001']) });
  const c = setup(await api.start());
  const ds = gen(1);
  await runDemands(ds, c); // 確定してから 500（201 の行が無い）
  mark(c, 'D000001', new Date(Date.now() + 10_000)); // 前の照合が印を書いて落ちた
  await reconcile(ds, { ...c, runId: 'rec2' });
  assert.equal(one(c).counts.found_ambiguous, 1);
});

test('止める印を読んだ瞬間にログへ「次の需要」を書き、その後は新しい需要を取り込まない（通し試験の停止の判定の基準。12/7 GPT の再レビュー）', async () => {
  const api = fakeApi({ delayMs: 30 });
  const logs: { t: number; s: string }[] = [];
  const c = setup(await api.start(), { ratePerSec: 50, log: (s) => logs.push({ t: Date.now(), s }) });
  const ds = gen(200, 0.2);
  const p = runDemands(ds, c);
  await waitFor(() => api.posts.length >= 10);
  ctl(c, 'stop');
  const r = await p;
  assert.equal(r.exit, 'stopped');
  const seen = logs.find((l) => l.s.startsWith('停止の印を読んだ：'));
  assert.ok(seen, '読んだ瞬間の行がある');
  const next = seen!.s.match(/次は (\S+) から/)![1]!;
  const nextIdx = ds.findIndex((d) => d.id === next);
  assert.ok(nextIdx > 0);
  const es = readLedger(c.ledgerFile);
  assert.equal(es.filter((e) => ds.findIndex((d) => d.id === e.demandId) >= nextIdx).length, 0, '次の需要以降に触っていない');
  assert.equal(es.filter((e) => e.kind === 'book' && e.outcome === 'sent' && Date.parse(e.at) > seen!.t).length, 0, '読んだ後に予約を送っていない');
});

// ---------- 取り消しの速さの上限（12/7 GPT の再レビュー：プロセスの合計・429 の後の送り直し） ----------
test('取り消しの速さの申告：同じチームへ流している生きているプロセスと足して 18 を超えるなら起動しない（終わったら・別のチーム・落ちて残った申告は数えない）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pace-'));
  const a = reserveCancelPace('http://x', 'team2', 12, { dir });
  const b = reserveCancelPace('http://x', 'team2', 6, { dir });
  assert.throws(() => reserveCancelPace('http://x', 'team2', 1, { dir }), /上限を超える/);
  assert.throws(() => reserveCancelPace('http://other-name-of-x', 'team2', 1, { dir }), /上限を超える/, '同じチームに別のホスト名で流しても同じ枠');
  const other = reserveCancelPace('http://y', 'team3', 18, { dir }); // 別のチームは別枠
  a();
  const c = reserveCancelPace('http://x', 'team2', 12, { dir }); // 終わった分は空く
  b();
  c();
  other();
  // 落ちて残った申告（生きていないプロセス）は消して数えない
  const key = readdirSync(dir).length; // 全部消えている
  assert.equal(key, 0);
  const sp = spawnSync(process.execPath, ['-e', '0']);
  assert.equal(sp.status, 0, '死んだプロセスを作る子プロセスが起動できない（試験の環境の問題で、道具の失敗ではない）');
  const dead = sp.pid!;
  writeFileSync(join(dir, `pace-${dead}-dead.json`), JSON.stringify({ pid: dead, team: 'team2', host: 'x:80', perMin: 18, at: 'x' }));
  const d = reserveCancelPace('http://x', 'team2', 18, { dir });
  assert.ok(!readdirSync(dir).some((f) => f.includes('-dead')), '落ちて残った申告は消える');
  d();
});

test('取り消しの速さの申告：同じ宛先なら、チームの名前を変えても同じ枠（12/7 GPT の再レビュー③）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pace-'));
  const a = reserveCancelPace('http://X:80/', 'team2', 12, { dir });
  assert.throws(() => reserveCancelPace('http://x', 'team3', 12, { dir }), /上限を超える/, '同じ宛先（大文字・既定のポート・末尾の / は同じ）');
  const b = reserveCancelPace('http://x:8080', 'team3', 12, { dir }); // ポートが違えば別の宛先
  a();
  b();
  assert.equal(readdirSync(dir).length, 0);
});

test('取り消しの速さの申告：形が壊れた申告があれば起動しない（数えずに通すと合計が NaN になり上限の比較を素通りする）', () => {
  // 持ち主が生きている（＝この試験のプロセス）のに形が壊れている申告。死んでいれば消すだけなので、生きている pid で作る
  const me = process.pid;
  for (const bad of [`{"pid":${me},"team":"team2","id":"host:x:80"}`, `{"pid":"${me}","perMin":6,"team":"team2","id":"host:x:80"}`, `{"pid":${me},"perMin":"6","team":"team2","id":"host:x:80"}`, 'not json']) {
    const dir = mkdtempSync(join(tmpdir(), 'pace-'));
    writeFileSync(join(dir, 'pace-1-bad.json'), bad);
    assert.throws(() => reserveCancelPace('http://x', 'team2', 1, { dir }), /申告が壊れている/, bad);
    assert.equal(readdirSync(dir).length, 1, '自分の申告を残さない');
  }
  { // 前の版の形（host が無い）でも、持ち主が死んでいれば消して数えない（壊れた扱いで止めない）
    const dir = mkdtempSync(join(tmpdir(), 'pace-'));
    const sp = spawnSync(process.execPath, ['-e', '0']);
    assert.equal(sp.status, 0);
    writeFileSync(join(dir, `0123456789abcdef-${sp.pid}-old.json`), JSON.stringify({ pid: sp.pid, team: 'team2', perMin: 18, at: 'x' }));
    reserveCancelPace('http://x', 'team2', 18, { dir })();
    assert.equal(readdirSync(dir).length, 0);
  }
  const dir = mkdtempSync(join(tmpdir(), 'pace-'));
  writeFileSync(join(dir, 'pace-1-x.json.tmp'), '{"pid":'); // 書きかけ（名前を変える前）は読まない
  reserveCancelPace('http://x', 'team2', 18, { dir })();
});

test('取り消しの速さの申告：別々のプロセスを同時に起動しても、合計が上限内なら両方・超えるなら多くても1本しか動かない', async () => {
  const lib = new URL('./contest-lib.ts', import.meta.url).href;
  const child = (dir: string, team: string, perMin: number) =>
    new Promise<string>((resolve) => {
      const code = `import { reserveCancelPace } from ${JSON.stringify(lib)};
try { const r = reserveCancelPace('http://x', ${JSON.stringify(team)}, ${perMin}, { dir: ${JSON.stringify(dir)} }); console.log('OK'); setTimeout(() => { r(); }, 1500); }
catch (e) { console.log(/上限を超える/.test(e.message) ? 'NG' : 'ERR ' + e.message); }`;
      const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      p.stdout.on('data', (b) => (out += b));
      p.on('close', () => resolve(out.trim()));
    });
  for (let i = 0; i < 5; i++) {
    const over = mkdtempSync(join(tmpdir(), 'pace-'));
    const r = await Promise.all([child(over, 'team2', 12), child(over, 'team3', 12), child(over, 'team2', 12)]);
    assert.ok(r.every((x) => x === 'OK' || x === 'NG'), `子プロセスの起動・読み込みの失敗：${r.join(' / ')}`);
    assert.ok(r.filter((x) => x === 'OK').length <= 1, `上限を超えるのに2本以上動いた：${r.join(' / ')}`);
    const fit = mkdtempSync(join(tmpdir(), 'pace-'));
    const f = await Promise.all([child(fit, 'team2', 9), child(fit, 'team3', 9)]);
    assert.deepEqual(f, ['OK', 'OK'], '合計 18 なら両方動く');
  }
});

test('取り消しに 200 が返っても予約番号・状態が読めなければ、取り消し済みと数えず照合で確かめる（12/7 GPT の再レビュー③）', async () => {
  const ds = gen(20, 0.5);
  const k = ds.find((d) => d.kind === 'cancel')!;
  const api = fakeApi({ cancelEmpty: new Set([k.target!]) });
  const c = setup(await api.start());
  await runDemands(ds, c);
  assert.equal(readLedger(c.ledgerFile).filter((e) => e.demandId === k.id).at(-1)!.outcome, 'unknown');
  await reconcile(ds, { ...c, runId: 'rec1' });
  assert.equal(readLedger(c.ledgerFile).filter((e) => e.demandId === k.id).at(-1)!.outcome, 'cancelled', '送り直して already_cancelled で確定');
  assert.equal(sum(one(c)), api.activeSales());
});

test('照合で取り消しを送り直して 409 の本文が切れたら（already_cancelled か期限切れか読めない）、次の照合に残す', async () => {
  const ds = gen(20, 0.5);
  const k = ds.find((d) => d.kind === 'cancel')!;
  const api = fakeApi({ cancelCommitThen500: new Set([k.target!]), cancel409Cut: new Set([k.target!]) });
  const c = setup(await api.start());
  await runDemands(ds, c); // 取り消してから 500 → 結果不明
  await reconcile(ds, { ...c, runId: 'rec1' }); // 409 の本文が切れる
  assert.equal(readLedger(c.ledgerFile).filter((e) => e.demandId === k.id).at(-1)!.outcome, 'unknown', '照合から外さない');
  await reconcile(ds, { ...c, runId: 'rec2' });
  assert.equal(readLedger(c.ledgerFile).filter((e) => e.demandId === k.id).at(-1)!.outcome, 'cancelled');
  assert.equal(sum(one(c)), api.activeSales());
});

test('取り消しの 200 で、予約番号が別・状態が confirmed なら取り消しと数えず、照合で確かめる（12/8 GPT の再レビュー④）', async () => {
  for (const kind of ['cancelOtherCode', 'cancelStillConfirmed'] as const) {
    const ds = gen(20, 0.5);
    const k = ds.find((d) => d.kind === 'cancel')!;
    const api = fakeApi({ [kind]: new Set([k.target!]) });
    const c = setup(await api.start());
    await runDemands(ds, c);
    assert.equal(readLedger(c.ledgerFile).filter((e) => e.demandId === k.id).at(-1)!.outcome, 'unknown', kind);
    await reconcile(ds, { ...c, runId: 'rec1' });
    assert.equal(readLedger(c.ledgerFile).filter((e) => e.demandId === k.id).at(-1)!.outcome, 'cancelled', kind);
    assert.equal(sum(one(c)), api.activeSales(), kind);
  }
});

test('取り消しの速さの申告：最初に数えてから公開するまでの間にほかの起動が入っても、公開した後に数え直して多くても1本（12/8 GPT の再レビュー④）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pace-'));
  let inner: (() => void) | undefined;
  let innerErr: unknown;
  let outer: (() => void) | undefined;
  let outerErr: unknown;
  try {
    outer = reserveCancelPace('http://x', 'team2', 12, {
      dir,
      afterCheck: () => {
        // 外の起動はまだ公開していない＝内の起動の最初の数えにも、公開した後の数え直しにも出てこない
        try {
          inner = reserveCancelPace('http://x', 'team2', 12, { dir });
        } catch (e) {
          innerErr = e;
        }
      },
    });
  } catch (e) {
    outerErr = e;
  }
  assert.equal(innerErr, undefined, '内の起動は先に公開して通る');
  assert.match(String((outerErr as Error | undefined)?.message), /上限を超える/, '外の起動は公開した後の数え直しで内に気づいて止まる');
  assert.equal(outer, undefined);
  inner!();
  assert.equal(readdirSync(dir).length, 0, '止まった側の申告は残さない');
});

test('取り消しの速さの申告：宛先の API の印が同じなら、入口の名前もチームの名前も違っても同じ枠（12/8 GPT の再レビュー④）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pace-'));
  const a = reserveCancelPace('http://alb-name', 'team2', 6, { dir, id: 'cognito:abc' });
  const b = reserveCancelPace('http://alb-name', 'team3', 6, { dir, id: 'cognito:abc' });
  assert.throws(() => reserveCancelPace('http://custom-domain', 'team4', 12, { dir, id: 'cognito:abc' }), /上限を超える/);
  const other = reserveCancelPace('http://custom-domain', 'team4', 12, { dir, id: 'cognito:xyz' }); // 別の API は別枠
  a();
  b();
  other();
});

test('宛先の API の印：AWS はログインのクライアント ID、手元の開発用はホスト名とポート、読めなければ起動しない', async () => {
  const cog = fakeApi({ authConfig: { mode: 'cognito', region: 'ap-northeast-1', clientId: 'abc123' } });
  assert.equal(await apiIdentity(await cog.start()), 'cognito:abc123');
  const dev = fakeApi({ authConfig: { mode: 'dev' } });
  const devBase = await dev.start();
  assert.equal(await apiIdentity(devBase), `host:loopback:${new URL(devBase).port}`);
  const none = fakeApi({});
  await assert.rejects(apiIdentity(await none.start()), /印を読めない/);
  const odd = fakeApi({ authConfig: { mode: 'cognito' } });
  await assert.rejects(apiIdentity(await odd.start()), /印を読めない/, 'クライアント ID が無い');
  // 12/8 GPT の再レビュー⑤：アプリと同じ形（英小文字と数字）だけ。離れた宛先の dev は受け取らない
  const reply = (b: unknown) => async () => b as never;
  for (const id of [' ', '', 'ABC', 'abc 123', 'abc-1', 42])
    await assert.rejects(apiIdentity('https://team1.example.com', reply({ mode: 'cognito', clientId: id })), /印を読めない/, `クライアント ID ${JSON.stringify(id)}`);
  assert.equal(await apiIdentity('https://team1.example.com', reply({ mode: 'cognito', clientId: 'a1b2' })), 'cognito:a1b2');
  await assert.rejects(apiIdentity('https://team1.example.com', reply({ mode: 'dev' })), /印を読めない/, '離れた宛先が dev を名乗る');
  await assert.rejects(apiIdentity('http://10.0.0.5:3000', reply({ mode: 'dev' })), /印を読めない/);
  await assert.rejects(apiIdentity('http://127.0.0.1.example.com:3000', reply({ mode: 'dev' })), /印を読めない/, '127 で始まる名前');
  for (const b of ['http://localhost:3000', 'http://LOCALHOST:3000', 'http://127.0.0.1:8080', 'http://127.5.6.7:8080', 'http://[::1]:3000'])
    assert.match(await apiIdentity(b, reply({ mode: 'dev' })), /^host:loopback:\d+$/, b);
  assert.equal(await apiIdentity('http://localhost:8080', reply({ mode: 'dev' })), await apiIdentity('http://[::1]:8080', reply({ mode: 'dev' })), '同じ機械の別名は同じ枠');
  assert.notEqual(await apiIdentity('http://localhost:8080', reply({ mode: 'dev' })), await apiIdentity('http://localhost:3000', reply({ mode: 'dev' })), 'ポートが違えば別');
  // 12/8 GPT の再レビュー⑥：手元の別のポートから同じ API へ転送（3xx）されたら、印を読めないとして起動しない（転送元のポートで枠を分けない）
  const target = fakeApi({ authConfig: { mode: 'dev' } });
  const targetBase = await target.start();
  const hop = createServer((req, res) => {
    res.writeHead(302, { location: targetBase + (req.url ?? '/') });
    res.end();
  });
  await new Promise<void>((ok) => hop.listen(0, '127.0.0.1', ok));
  try {
    const port = (hop.address() as { port: number }).port;
    await assert.rejects(apiIdentity(`http://127.0.0.1:${port}`), /印を読めない/, '転送を追わない');
  } finally {
    hop.close();
  }
});

test('取り消しが 429 で断られても、送り直しは取り消しの間隔を守る（送り直しが間隔の外だった）', async () => {
  const api = fakeApi({ cancel429: 3 });
  const ds = gen(40, 0.5);
  const c = setup(await api.start(), { cancelPerMin: 600, throttleWaitMs: 1, throttleTries: 6 }); // 間隔 100 ms・送り直しの待ちは 1 ms
  await runDemands(ds, c);
  const t = api.cancelTimes;
  assert.ok(t.length >= 5);
  const gaps = t.slice(1).map((x, i) => x - t[i]!);
  assert.ok(Math.min(...gaps) >= 90, `取り消しの間隔の最小 ${Math.min(...gaps)} ms（100 ms のはず）`);
  assert.equal(sum(one(c)), api.activeSales());
});

test('予約の直後の取り消しの需要も、予約の返事を待ってから送る（返事が遅くても「相手が無い」で飛ばさない。偶然に頼らない形）', async () => {
  const api = fakeApi({ delayMs: 300 });
  const c = setup(await api.start(), { ratePerSec: 100 });
  const b = gen(1)[0]!;
  const ds: Demand[] = [b, { id: 'D000002', kind: 'cancel', target: b.id }];
  assert.equal((await runDemands(ds, c)).exit, 'done');
  const k = readLedger(c.ledgerFile).filter((e) => e.demandId === 'D000002').at(-1)!;
  assert.equal(k.outcome, 'cancelled');
  assert.equal(api.activeSales(), 0);
  assert.equal(sum(one(c)), 0);
});

test('予約が 429 で断られたら、間を空けて送り直して通す（取り消しの送り直しとは別の道。変異「429 を送り直さない」を確実に捕まえる）', async () => {
  const api = fakeApi({ book429: 2 });
  const c = setup(await api.start(), { throttleWaitMs: 5, throttleTries: 3 });
  const ds = gen(3);
  await runDemands(ds, c);
  const t = one(c);
  assert.equal(t.counts.throttled ?? 0, 0);
  assert.equal(t.counts.confirmed, 3);
  assert.ok(readLedger(c.ledgerFile).some((e) => e.kind === 'book' && (e.tries ?? 1) > 1), '送り直した行がある');
});

test('照合の 201 の本文が切れ → 次の照合が 503 → その次が 200 でも、照合でできた予約として取り消す（12/7 敵対的レビューの組み合わせ）', async () => {
  const api = fakeApi({ failBefore: new Set(['D000004']), cutBody: new Set(['D000004']) });
  const c = setup(await api.start(), { throttleTries: 0 });
  const ds = gen(10);
  await runDemands(ds, c);
  await reconcile(ds, { ...c, runId: 'rec1' }); // 201・本文が切れる
  api.opt.bookFailWith = 503;
  await reconcile(ds, { ...c, runId: 'rec2' }); // 503
  api.opt.bookFailWith = undefined;
  await reconcile(ds, { ...c, runId: 'rec3' }); // 200
  const t = one(c);
  assert.equal(t.counts.late_cancelled, 1);
  assert.equal(t.counts.found_ambiguous ?? 0, 0);
  assert.equal(t.counts.found_existing ?? 0, 0);
  assert.equal(sum(t), api.activeSales());
});

// ---------- 12/8 GPT の再レビュー⑦ ----------
test('再レビュー⑦の宛先：同じ台帳で接続先（宛先の API）を変えたら、照合も配信も送る前に止まる（古い DB の 201 を新しい DB の境目に使わない）', async () => {
  // GPT の再現：A で別の需要が 201 → 対象の需要は結果不明 → B に変えて照合（境目は A の作成時刻）→ B で送り直しが成立して 500 → 次の照合で B が 200、作成が境目より古く隠れ確定
  const a = fakeApi({ failBefore: new Set(['D000004']) });
  const c = setup(await a.start(), { ratePerSec: 50 });
  const ds = gen(6);
  await runDemands(ds, c);
  const b = fakeApi({ clockOffsetMs: -60_000, commitThen500: new Set(['D000004']) }); // B の DB の時計は A より 1 分遅れ
  const cb = { ...c, base: await b.start(), apiId: 'host:loopback:other' };
  const before = readFileSync(c.ledgerFile, 'utf8');
  const errs: string[] = [];
  for (const runId of ['rec1', 'rec2']) await reconcile(ds, { ...cb, runId }).catch((e: Error) => errs.push(e.message));
  assert.equal(one(c).counts.found_existing ?? 0, 0, 'B の送り直しでできた予約を隠れ確定にしない');
  assert.equal(b.posts.length, 0, 'B へは1件も送らない');
  await runDemands(gen(10), cb).catch((e: Error) => errs.push(e.message));
  assert.equal(b.posts.length, 0, '配信も B へ送らない');
  assert.equal(readFileSync(c.ledgerFile, 'utf8'), before, '台帳に書き足さない');
  assert.equal(errs.length, 3);
  for (const m of errs) assert.match(m, /宛先の API が違う.*host:loopback:test.*host:loopback:other/);
  // 同じ API なら入口の名前（URL）が変わっても続けられる（ALB の名前と独自ドメイン 等）
  await reconcile(ds, { ...c, base: c.base.replace('127.0.0.1', 'localhost'), runId: 'rec3' });
  assert.equal(one(c).counts.found_ambiguous ?? 0, 0);
  assert.ok(readLedger(c.ledgerFile).every((e) => e.apiId === 'host:loopback:test'), 'どの行にも宛先の API の印を書く');
});

test('再レビュー⑦の宛先：宛先の API の印が無い前の形の台帳では、配信も照合も送らずに止まる（どの DB の 201 か分からない行を境目に使わない）', async () => {
  const api = fakeApi({ failBefore: new Set(['D000002']) });
  const c = setup(await api.start());
  const ds = gen(4);
  await runDemands(ds, c);
  writeFileSync(c.ledgerFile, readLedger(c.ledgerFile).map((e) => JSON.stringify({ ...e, apiId: undefined }) + '\n').join(''));
  const posts = api.posts.length;
  await assert.rejects(reconcile(ds, { ...c, runId: 'rec1' }), /前の形（宛先の API の印が無い）/);
  await assert.rejects(runDemands(gen(8), c), /前の形（宛先の API の印が無い）/);
  assert.equal(api.posts.length, posts);
  // 別の大会・チームの行は見ない（同じ台帳のファイルに混ざっていても止めない）
  const row = (extra: Record<string, unknown>) => ({ at: '2026-12-14T00:00:00.000Z', contest: 'x', team: 't', runId: 'r', demandsHash: 'h', demandId: 'D1', scoring: true, kind: 'book' as const, outcome: 'confirmed' as const, ...extra });
  assert.doesNotThrow(() => ledgerState([row({ contest: 'y' }), row({ apiId: 'A' })] as never, 'x', 't', 'h', 'A'));
  assert.throws(() => ledgerState([row({ apiId: 'A' }), row({})] as never, 'x', 't', 'h', 'A'), /前の形/);
  assert.throws(() => ledgerState([row({ apiId: 'B' })] as never, 'x', 't', 'h', 'A'), /宛先の API が違う/);
});

test('再レビュー⑦の作成時刻：形が ISO でも実在しない日時（2/30・13月・24時・60分・時差 +24:00 等）は読まない。時差付きは正しく UTC に直す', () => {
  for (const s of ['2026-02-30T00:00:00Z', '2026-02-29T00:00:00Z', '2026-04-31T00:00:00+09:00', '2026-13-01T00:00:00Z', '2026-00-10T00:00:00Z', '2026-12-00T00:00:00Z', '2026-12-14T24:00:00Z', '2026-12-14T23:60:00Z', '2026-12-14T23:59:60Z', '2026-12-14T03:00:00+24:00', '2026-12-14T03:00:00+09:60'])
    assert.ok(Number.isNaN(parseDbTime(s)), s);
  const same = (s: string, utc: string) => assert.equal(parseDbTime(s), Date.parse(utc), s);
  same('2028-02-29T00:00:00Z', '2028-02-29T00:00:00.000Z'); // うるう年
  same('2026-12-14T12:00:09.5+09:00', '2026-12-14T03:00:09.500Z');
  same('2026-12-15T00:30:00+09:00', '2026-12-14T15:30:00.000Z'); // 日をまたぐ
  same('2026-12-14T23:30:00-05:00', '2026-12-15T04:30:00.000Z');
  same('2026-12-14T03:00:00.123456Z', '2026-12-14T03:00:00.123Z'); // DB のマイクロ秒は切り捨て
  same('2026-12-31T23:59:59.999+00:00', '2026-12-31T23:59:59.999Z');
  // 見分けでは、存在しない作成時刻は「見分けられない」
  assert.equal(madeByEarlierRecheck({ mark: Date.parse('2026-03-05T00:00:00Z') }, '2026-02-30T00:00:00Z'), true);
});

// 台帳の書き込みを差し替える（短い書き込み・0 バイト・失敗を起こす）。終わったら必ず戻す
async function withWrite<T>(fake: (real: typeof io.writeSync, fd: number, buf: Uint8Array, off: number, len: number) => number, f: () => Promise<T>): Promise<T> {
  const real = io.writeSync;
  io.writeSync = (fd, buf, off, len) => fake(real, fd, buf, off, len);
  try {
    return await f();
  } finally {
    io.writeSync = real;
  }
}
const lineOf = (buf: Uint8Array) => Buffer.from(buf).toString('utf8');

test('再レビュー⑦の書き込み：台帳の行が少しずつしか書けなくても（短い書き込み）、改行まで書き切ってから送る', async () => {
  const api = fakeApi({ failBefore: new Set(['D000004']), commitThen500: new Set(['D000004']) });
  const c = setup(await api.start());
  const ds = gen(6);
  await withWrite((real, fd, buf, off, len) => real(fd, buf, off, Math.min(len, 7)), () => runDemands(ds, c)); // 配信の行も
  await withWrite((real, fd, buf, off, len) => real(fd, buf, off, Math.min(len, 7)), () => reconcile(ds, { ...c, runId: 'rec1' }));
  const text = readFileSync(c.ledgerFile, 'utf8');
  assert.ok(text.endsWith('\n'));
  const es = readLedger(c.ledgerFile); // 途中の行が欠けていれば投げる
  assert.equal(es.filter((e) => e.demandId === 'D000004' && e.outcome === 'recheck_sent').length, 1, '送り直しの印が1行まるごと残る');
  await reconcile(ds, { ...c, runId: 'rec2' });
  const t = one(c);
  assert.equal(t.counts.found_ambiguous, 1, '照合でできた予約は、印が残っているので見分けられない');
  assert.equal(t.counts.found_existing ?? 0, 0);
  assert.equal(sum(t), api.activeSales());
});

test('再レビュー⑦の書き込み：照合の送り直しの印を書き切れなければ（0 バイト・書き込みの失敗）、送らずに照合を止める', async () => {
  for (const [name, fail, re] of [
    ['0 バイト', () => 0, /台帳に書き切れない（0 バイト。5／/],
    ['失敗', () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }, /ENOSPC/],
  ] as const) {
    const api = fakeApi({ failBefore: new Set(['D000003']) });
    const c = setup(await api.start());
    const ds = gen(5);
    await runDemands(ds, c);
    const posts = api.posts.length;
    let calls = 0;
    await assert.rejects(
      withWrite((real, fd, buf, off, len) => {
        if (!lineOf(buf).includes('"recheck_sent"')) return real(fd, buf, off, len);
        calls++;
        if (calls === 1) return real(fd, buf, off, Math.min(len, 5)); // 頭の 5 バイトだけ書けた（短い書き込み）
        if (calls === 2) return fail(); // 残りが書けない
        throw new Error('書けなかった後にまた書こうとした'); // 0 バイトで回り続けない
      }, () => reconcile(ds, { ...c, runId: 'rec1' })),
      re,
      name,
    );
    assert.equal(api.posts.length, posts, `${name}：送り直しを送っていない`);
    // 次の照合は、書きかけの印を退避して普通に送り直す
    await reconcile(ds, { ...c, runId: 'rec2' });
    assert.ok(existsSync(`${c.ledgerFile}.corrupt`), `${name}：書きかけの印は退避した`);
    assert.equal(one(c).counts.late_cancelled, 1, `${name}：元は確定していなかった予約が照合で今でき、取り消した`);
  }
});

// 12/8 GPT の再レビュー⑧：結果の行の途中で書けなくなった（頭の 25 バイトだけ書けて、続きが 0 バイト・失敗）を起こす。
// pick に合う最初の行だけ壊す。壊した後に台帳へ書こうとした回数を after に数える（実際に書かせて、つながって壊れるかも見る）
const ENOSPC = (): number => {
  throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
};
function breakLine(pick: (line: string) => boolean, fail: () => number, api: { posts: string[]; cancelTimes: number[] }) {
  const s = { hit: 0, after: 0, posts: -1, cancels: -1 };
  const fake = (real: typeof io.writeSync, fd: number, buf: Uint8Array, off: number, len: number) => {
    if (s.hit === 0 && off === 0 && pick(lineOf(buf))) {
      s.hit = 1;
      return real(fd, buf, off, Math.min(len, 25));
    }
    if (s.hit === 1) {
      s.hit = 2;
      s.posts = api.posts.length;
      s.cancels = api.cancelTimes.length;
      return fail();
    }
    if (s.hit === 2) s.after++;
    return real(fd, buf, off, len);
  };
  return { s, fake };
}
const tailOf = (f: string) => {
  const text = readFileSync(f, 'utf8');
  return text.slice(text.lastIndexOf('\n') + 1);
};

test('再レビュー⑧：予約の結果の行を書き切れなければ、配信を止めて失敗にし、台帳にそれ以上書かない。次の照合で隠れ確定として数える', async () => {
  for (const [name, fail] of [['0 バイト', () => 0], ['失敗', ENOSPC]] as const) {
    const api = fakeApi({ delayMs: 30 });
    const logs: string[] = [];
    const c = setup(await api.start(), { ratePerSec: 200, log: (m) => logs.push(m) });
    const ds = gen(40);
    const b = breakLine((l) => l.includes('"demandId":"D000003"') && l.includes('"outcome":"confirmed"'), fail, api);
    // 送り中の約束が受け取られないまま失敗すると（コマンドならプロセスごと落ちる）、node の検査はこの項目を unhandledRejection で落とす
    await assert.rejects(withWrite(b.fake, () => runDemands(ds, c)), /台帳に書けなくなった/, `${name}：配信は失敗で終わる（done にしない）`);
    assert.equal(b.s.hit, 2, `${name}：壊した`);
    assert.equal(b.s.after, 0, `${name}：書けなくなった後は台帳に書いていない（送り中の結果・unknown も）`);
    assert.equal(Buffer.byteLength(tailOf(c.ledgerFile)), 25, `${name}：書きかけの行に何もつながっていない`);
    assert.ok(logs.some((l) => l.includes('台帳に書けなくなった：新しい需要を送らない')), `${name}：新しい需要を取り込むのを止めた：${logs.join(' / ')}`);
    assert.ok(!logs.some((l) => l.includes('需要を最後まで送った')), `${name}：最後まで送ったことにしない`);
    // 送った予約は全部「送る」の行がある（送ってから書く、にしていない）。残りの需要は送っていない
    const sentRows = new Set(readLedger(c.ledgerFile).filter((e) => e.outcome === 'sent').map((e) => e.demandId));
    assert.ok(api.posts.every((m) => sentRows.has(m.split('@')[0]!.toUpperCase())), `${name}：送った予約には全部「送る」の行がある`);
    assert.ok(api.posts.length < ds.length, `${name}：残りの需要は送っていない`);
    await new Promise((r) => setTimeout(r, 100)); // 打ち切った送り中も、偽物の API 側では確定しうる
    // 次の起動：書きかけの行を退避し、結果の行の無い予約を照合で確かめる
    await reconcile(ds, { ...c, runId: 'rec1' });
    assert.ok(existsSync(`${c.ledgerFile}.corrupt`), `${name}：書きかけの行は退避した`);
    assert.ok(readFileSync(c.ledgerFile, 'utf8').endsWith('\n'));
    const es = readLedger(c.ledgerFile); // 途中の行が壊れていれば投げる
    // 結果の行が無い＝最後の行が「送る」。照合の送り直しに 200（同じキーの予約が既にある）が返り、前の送り直しの印も無いので隠れ確定
    assert.deepEqual(es.filter((e) => e.demandId === 'D000003').map((e) => e.outcome), ['sent', 'recheck_sent', 'found_existing'], `${name}：結果を失った予約は照合で隠れ確定`);
    assert.equal((await runDemands(ds, { ...c, runId: 'r2' })).exit, 'done', `${name}：残りを続きから送れる`);
    assert.equal(new Set(api.posts).size, books(ds).length, `${name}：どの需要も送った`);
    const t = one(c);
    assert.ok(t.salesHidden > 0);
    assert.equal(sum(t), api.activeSales(), `${name}：台帳の集計＝API の売上`);
  }
});

test('再レビュー⑧：取り消しの結果の行を書き切れなければ、並んでいる取り消しも送らずに止める。次の照合で取り消し済みと確かめる', async () => {
  for (const [name, fail] of [['0 バイト', () => 0], ['失敗', ENOSPC]] as const) {
    const api = fakeApi({ delayMs: 10 });
    const c = setup(await api.start(), { ratePerSec: 500, cancelPerMin: 300 });
    let firstCancel = true;
    c.transport = { async postOnce(request) {
      // 2件目が取り消しの列に入るまで1件目の結果を返さず、処理の速さに左右されず停止の前提を作る。
      if (request.path === '/api/reservations/cancel' && firstCancel) {
        firstCancel = false;
        await waitFor(() => readLedger(c.ledgerFile).filter((e) => e.kind === 'cancel' && e.outcome === 'sent').length >= 2, 8000);
      }
      return localTransport(request);
    } };
    const ds = gen(45, 0.6);
    const cancels = ds.filter((d) => d.kind === 'cancel');
    assert.ok(cancels.length >= 4);
    const x = cancels[0]!.id;
    const b = breakLine((l) => l.includes(`"demandId":"${x}"`) && l.includes('"outcome":"cancelled"'), fail, api);
    await assert.rejects(withWrite(b.fake, () => runDemands(ds, c)), /台帳に書けなくなった/, `${name}：配信は失敗で終わる`);
    assert.equal(b.s.hit, 2, `${name}：壊した`);
    assert.equal(b.s.after, 0, `${name}：書けなくなった後は台帳に書いていない`);
    assert.equal(Buffer.byteLength(tailOf(c.ledgerFile)), 25, `${name}：書きかけの行に何もつながっていない`);
    assert.equal(api.cancelTimes.length, b.s.cancels, `${name}：並んでいた取り消しを送っていない`);
    assert.ok(readLedger(c.ledgerFile).filter((e) => e.kind === 'cancel' && e.outcome === 'sent').length >= 2, `${name}：並んでいた取り消しがあった（試験の前提）`);
    await new Promise((r) => setTimeout(r, 50));
    await reconcile(ds, { ...c, runId: 'rec1', cancelPerMin: 600_000 });
    assert.ok(existsSync(`${c.ledgerFile}.corrupt`), `${name}：書きかけの行は退避した`);
    // 結果の行が無い＝最後の行が「送る」。照合で同じ予約番号の取り消しを送り直し、409 already_cancelled＝取り消しはできていた
    const xs = readLedger(c.ledgerFile).filter((e) => e.demandId === x);
    assert.deepEqual(xs.map((e) => [e.kind, e.outcome]), [['cancel', 'sent'], ['cancel', 'cancelled']], `${name}：結果を失った取り消しは照合で取り消し済み`);
    assert.equal(xs[1]!.code, 'already_cancelled');
    assert.equal((await runDemands(ds, { ...c, runId: 'r2', cancelPerMin: 600_000 })).exit, 'done', `${name}：残りを続きから送れる`);
    const t = one(c);
    assert.ok(t.refunds > 0);
    assert.equal(sum(t), api.activeSales(), `${name}：台帳の集計＝API の売上`);
  }
});

test('再レビュー⑧：照合の結果の行（今できた予約・その取り消し・取り消しの送り直し）を書き切れなければ、照合はそこで止まり台帳にそれ以上書かない。次の照合で確かめ直せる', async () => {
  const ds = gen(30, 0.5);
  const x = ds.find((d) => d.kind === 'cancel' && d.target !== 'D000003')!;
  for (const [name, id, row, want] of [
    // 今できた予約（201）の行を失った：最後の行は送り直しの印。次の照合の送り直しに 200 が返り、印があるので見分けられない（隠れ確定にしない・安全側）
    ['今できた予約の行', 'D000003', '"outcome":"late_created"', 'found_ambiguous'],
    // 今できた予約の取り消しの結果を失った：最後の行は取り消しの送り。次の照合で取り消しを送り直し、409 already_cancelled＝取り消し済み
    ['今できた予約の取り消しの行', 'D000003', '"outcome":"late_cancelled"', 'late_cancelled'],
    // 取り消しの送り直しの結果を失った：最後の行は配信の unknown のまま。次の照合で送り直して取り消し済み
    ['取り消しの送り直しの行', x.id, '"kind":"cancel","outcome":"cancelled"', 'cancelled'],
  ] as const) {
    const api = fakeApi({ failBefore: new Set(['D000003']), cancelCommitThen500: new Set([x.target!]) });
    const c = setup(await api.start());
    assert.equal((await runDemands(ds, c)).exit, 'done');
    const b = breakLine((l) => l.includes(`"demandId":"${id}"`) && l.includes(row), () => 0, api);
    await assert.rejects(withWrite(b.fake, () => reconcile(ds, { ...c, runId: 'rec1' })), /台帳に書き切れない/, `${name}：照合は失敗で終わる`);
    assert.equal(b.s.hit, 2, `${name}：壊した`);
    assert.equal(b.s.after, 0, `${name}：書けなくなった後は台帳に書いていない`);
    assert.equal(Buffer.byteLength(tailOf(c.ledgerFile)), 25, `${name}：書きかけの行に何もつながっていない`);
    await reconcile(ds, { ...c, runId: 'rec2' });
    assert.ok(existsSync(`${c.ledgerFile}.corrupt`), `${name}：書きかけの行は退避した`);
    const es = readLedger(c.ledgerFile).filter((e) => e.demandId === id);
    assert.equal(es.at(-1)!.outcome, want, `${name}：${es.map((e) => e.outcome).join(' → ')}`);
    assert.equal(sum(one(c)), api.activeSales(), `${name}：台帳の集計＝API の売上`);
  }
});

test('再レビュー⑧：結果の行を書き切れなかった配信は、コマンド（run）の終了コードも 0 にせず「終わり：done」と出さない', async () => {
  const api = fakeApi({ delayMs: 10, authConfig: { mode: 'dev' } });
  const base = await api.start();
  const dir = mkdtempSync(join(tmpdir(), 'contest-cli-'));
  writeFileSync(join(dir, 'cfg.json'), JSON.stringify({ contest: 'clitest', scoring: true, ratePerSec: 200, maxInFlight: 50, timeoutSec: 2, maintenance: [], cancelPerMin: 1, ledgerDir: 'L', controlDir: 'C' }));
  writeFileSync(join(dir, 'demands.jsonl'), gen(10).map((d) => JSON.stringify(d)).join('\n') + '\n');
  mkdirSync(join(dir, 'C'), { recursive: true });
  writeFileSync(join(dir, 'C', 'team2.json'), JSON.stringify({ state: 'run' }));
  // 子プロセスで台帳の書き込みを差し替えてから、コマンドを読み込む（同じ contest-lib.ts を使う）
  const script = join(dir, 'child.mjs');
  writeFileSync(
    script,
    `const [lib, cli, pick, ...args] = process.argv.slice(2);
const m = await import(lib);
const real = m.io.writeSync;
let hit = 0;
m.io.writeSync = (fd, buf, off, len) => {
  if (hit === 0 && off === 0 && Buffer.from(buf).toString('utf8').includes(pick)) { hit = 1; return real(fd, buf, off, Math.min(len, 25)); }
  if (hit === 1) { hit = 2; return 0; }
  return real(fd, buf, off, len);
};
process.argv = [process.argv[0], cli, ...args];
await import(cli);
`,
  );
  const lib = new URL('./contest-lib.ts', import.meta.url).href;
  const cli = new URL('./contest.ts', import.meta.url).href;
  const pick = '"demandId":"D000003","scoring":true,"kind":"book","outcome":"confirmed"';
  const args = [script, lib, cli, pick, 'run', '--config', join(dir, 'cfg.json'), '--team', 'team2', '--base', base, '--demands', join(dir, 'demands.jsonl'), '--run-id', 'r1'];
  const r = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (b) => (out += b));
    p.stderr.on('data', (b) => (err += b));
    p.on('close', (code) => resolve({ code, out, err }));
  });
  const ledger = join(dir, 'L', 'clitest-team2.jsonl');
  assert.ok(existsSync(ledger) && readFileSync(ledger, 'utf8').includes('"demandId":"D000003"'), `子プロセスが配信まで進んだ：${r.out} ${r.err}`);
  assert.equal(Buffer.byteLength(tailOf(ledger)), 25, `書きかけの行で止まった（壊す行の指定が合っている）：${r.err}`);
  assert.notEqual(r.code, 0, `終了コードが 0 でない：${r.out} ${r.err}`);
  assert.ok(!r.out.includes('終わり：done'), `正常完了と出さない：${r.out}`);
  assert.match(r.err, /台帳に書けなくなった/);
});

test('タイムセールの需要：同じ種なら同じ一覧・通常の需要の後ろに続きの ID・1泊・キャンペーンコードは申し込みの中身に入る（通常の予約には入れない）', () => {
  const from = '2026-12-16T12:00:00.000Z';
  const to = '2026-12-17T15:00:00.000Z';
  const ds = genSale(20, 3, from, to);
  assert.deepEqual(ds, genSale(20, 3, from, to));
  assert.equal(ds.length, 23);
  assert.deepEqual(ds.slice(0, 20), gen(20), '通常の需要は前と同じ（セールを足しても並びが変わらない）');
  const sale = ds.filter((d) => d.campaignCode);
  assert.deepEqual(sale.map((d) => d.id), ['D000021', 'D000022', 'D000023']);
  for (const d of sale) {
    assert.deepEqual([d.kind, d.hotel, d.room, d.checkIn, d.nights, d.notBefore, d.notAfter], ['book', 'H1', 'STD', '2027-01-20', 1, from, to]);
    assert.equal(bookBody(d, 1).campaignCode, 'SALE1');
  }
  assert.ok(!('campaignCode' in bookBody(ds[0]!, 1)), '通常の予約の中身は前と同じ（前の台帳の申し込みキーと食い違わない）');
  const g = (sale: { items: typeof SALE_ITEMS; perItem: number; from: string; to: string }) => () => generateDemands(HOTELS, { seed: 7, count: 5, stayFrom: '2027-01-10', stayTo: '2027-02-10', contestEnd: '2026-12-17', cancelRate: 0, prefix: 'D', sale });
  assert.throws(g({ items: [{ ...SALE_ITEMS[0]!, roomTypeCode: 'NONE' }], perItem: 1, from, to }), /ホテル一覧に無い/);
  assert.throws(g({ items: [{ ...SALE_ITEMS[0]!, stayDate: '2026-12-18' }], perItem: 1, from, to }), /大会の最終日/);
  assert.throws(g({ items: SALE_ITEMS, perItem: 1, from: to, to: from }), /始まり＜終わり/);
  assert.throws(g({ items: SALE_ITEMS, perItem: 1, from: '2026-12-16 21:00', to }), /始まり＜終わり/, '時差の無い時刻は読まない');
});

test('タイムセールの需要：セール価格で売れた分だけ台帳に1回ずつ残り、完売（campaign_sold_out）は正しい拒否。集計の「うちセール」に分けて見える', async () => {
  const api = fakeApi({ campaigns: saleCamps(2) });
  const c = setup(await api.start());
  const ds = genSale(20, 5);
  assert.equal((await runDemands(ds, c)).exit, 'done');
  const es = readLedger(c.ledgerFile);
  const saleIds = new Set(ds.filter((d) => d.campaignCode).map((d) => d.id));
  const saleRows = es.filter((e) => saleIds.has(e.demandId) && e.outcome !== 'sent');
  assert.equal(saleRows.filter((e) => e.outcome === 'confirmed').length, 2);
  assert.ok(saleRows.filter((e) => e.outcome === 'confirmed').every((e) => e.amount === 5000), 'セール価格');
  assert.deepEqual(saleRows.filter((e) => e.outcome !== 'confirmed').map((e) => [e.outcome, e.code]), Array(3).fill(['rejected', 'campaign_sold_out']));
  assert.ok(es.filter((e) => saleIds.has(e.demandId)).every((e) => e.campaign === 'SALE1'), 'セールの行に campaign');
  assert.ok(es.filter((e) => !saleIds.has(e.demandId)).every((e) => e.campaign === undefined));
  const t = one(c);
  assert.equal(t.counts.error ?? 0, 0);
  assert.equal(t.salesSale, 10000);
  assert.equal(t.saleCount, 2);
  assert.equal(api.opt.campaigns!.SALE1!.sold, 2);
  assert.equal(sum(t), api.activeSales(), 'うちセールは合計に含めたまま（別に足さない）');
});

test('タイムセールの需要：時刻（notBefore）が来るまで送らず、通常の需要を送り終えても待つ。期間（notAfter）を過ぎたら送らずに skipped', async () => {
  const api = fakeApi({ campaigns: saleCamps(5) });
  const c = setup(await api.start());
  const at = Date.now() + 600;
  const ds = genSale(10, 2, new Date(at).toISOString());
  const logs: string[] = [];
  assert.equal((await runDemands(ds, { ...c, log: (s) => logs.push(s) })).exit, 'done');
  const es = readLedger(c.ledgerFile);
  const sent = es.filter((e) => e.outcome === 'sent' && e.campaign);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((e) => Date.parse(e.at) >= at), 'セールの開始前に送っていない');
  assert.ok(logs.some((l) => l.includes('開始待ち')));
  assert.equal(one(c).saleCount, 2);
  // 期間を過ぎた需要
  const api2 = fakeApi({ campaigns: saleCamps(5) });
  const c2 = setup(await api2.start());
  const ds2 = genSale(5, 2, new Date(Date.now() - 7_200_000).toISOString(), new Date(Date.now() - 3_600_000).toISOString());
  assert.equal((await runDemands(ds2, c2)).exit, 'done');
  const t2 = one(c2);
  assert.equal(t2.counts.skipped, 2);
  assert.equal(api2.posts.length, 5, 'セールの需要は送っていない');
  assert.ok(readLedger(c2.ledgerFile).filter((e) => e.campaign).every((e) => e.outcome === 'skipped' && e.code === 'window_passed'));
  assert.equal((await runDemands(ds2, { ...c2, runId: 'r2' })).sent, 0, '再開しても送らない');
});

test('タイムセールの需要：結果不明（確定してから 500・確定前の 500）を照合しても、同じ中身で送り直し、台帳・売れた数とも1回だけ', async () => {
  const api = fakeApi({ campaigns: saleCamps(3), commitThen500: new Set(['D000011']), failBefore: new Set(['D000012']) });
  const c = setup(await api.start());
  const ds = genSale(10, 3);
  await runDemands(ds, c);
  assert.equal(one(c).counts.unknown, 2);
  assert.equal(api.opt.campaigns!.SALE1!.sold, 2, '確定してから 500 の分と、普通に売れた分');
  await reconcile(ds, { ...c, runId: 'rec1' });
  await reconcile(ds, { ...c, runId: 'rec2' });
  const es = readLedger(c.ledgerFile);
  const won = (id: string) => es.filter((e) => e.demandId === id && (e.outcome === 'confirmed' || e.outcome === 'found_existing' || e.outcome === 'found_ambiguous' || e.outcome === 'late_created')).length;
  assert.equal(won('D000011'), 1, '確定してから 500 の予約は照合で1回だけ見つかる');
  assert.ok(es.some((e) => e.demandId === 'D000011' && e.outcome === 'found_existing' && e.amount === 5000 && e.campaign === 'SALE1'));
  assert.ok(es.some((e) => e.demandId === 'D000012' && e.outcome === 'late_cancelled'), '照合で今できた予約は取り消す');
  const t = one(c);
  assert.equal(t.counts.unresolvable ?? 0, 0, '照合の送り直しも同じ中身（キャンペーンコード入り）＝申し込みキーの食い違い 422 にならない');
  assert.equal(api.opt.campaigns!.SALE1!.sold, 2, '今できた分の取り消しで売れた数が戻る。照合で増えない');
  assert.equal(t.saleCount, 2);
  assert.equal(t.salesSale, 10000);
  assert.equal(sum(t), api.activeSales());
});

test('タイムセールの期間は日本時間の期間の文字（period）から読む（startsAt は UTC のサーバーで9時間ずれる＝仕込み sale-clock）', () => {
  assert.deepEqual(salePeriodToIso('2026-12-16 21:00', '2026-12-17 23:59'), { from: '2026-12-16T12:00:00.000Z', to: '2026-12-17T15:00:00.000Z' });
  assert.throws(() => salePeriodToIso('2026-12-16T21:00', '2026-12-17 23:59'), /読めない/);
  assert.throws(() => salePeriodToIso('2026-12-17 23:59', '2026-12-16 21:00'), /正しくない/);
});
