import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, guest, roomTypeId, setup } from './helpers.ts';
import { flushOutbox } from '../src/queue.ts';
import { pollOnce } from '../src/worker.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup();
});
after(async () => {
  await t?.close();
});

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  t.app.inject({ method: 'POST', url, payload: payload as object, headers });
const adminH = () => ({ authorization: `Bearer ${ADMIN}` });
// 試験の日付（12/7）。以前は 2026-12-04 などを固定で書いていて、その日を過ぎると「過去の日付」で 400 になり落ちた
// （12/5 から失敗。大会中も1日ずつ落ちていく）。2026-12-01 を、明日以降になるまで週単位で先へずらす（曜日＝週末料金は変わらない）
const DAY = 86_400_000;
const TODAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
const WEEKS = Math.max(0, Math.ceil((Date.parse(`${TODAY}T00:00:00Z`) + DAY - Date.parse('2026-12-01T00:00:00Z')) / (7 * DAY)));
const d = (s: string) => new Date(Date.parse(`${s}T00:00:00Z`) + WEEKS * 7 * DAY).toISOString().slice(0, 10);

describe('空室検索', () => {
  test('部屋タイプごとの空室と合計料金が返る（金曜は週末料金）', async () => {
    // 2026-12-04 は金曜、12-05 は土曜 → 週末料金2泊
    const res = await t.app.inject({ url: `/api/availability?hotel=TP-TOKYO&checkIn=${d('2026-12-04')}&checkOut=${d('2026-12-06')}&guests=2` });
    assert.equal(res.statusCode, 200);
    const std = res.json().rooms.find((r: { code: string }) => r.code === 'STD');
    assert.equal(std.available, 40);
    assert.equal(std.totalPrice, 16000 * 2);
  });

  test('不正な日付・逆順・15泊は 400', async () => {
    for (const qs of ['checkIn=2026-02-30&checkOut=2026-03-01', 'checkIn=2026-12-05&checkOut=2026-12-04', 'checkIn=2026-12-01&checkOut=2026-12-16']) {
      const res = await t.app.inject({ url: `/api/availability?hotel=TP-TOKYO&${qs}` });
      assert.equal(res.statusCode, 400, qs);
    }
  });
});

describe('予約（不変条件1：二重予約しない）', () => {
  test('スイート5室に50件同時予約 → ちょうど5件だけ成功し、在庫は5で止まる', async () => {
    const rt = await roomTypeId(t.pool, 'TP-KYOTO', 'STE');
    const results = await Promise.all(
      Array.from({ length: 50 }, () => post('/api/reservations', { roomTypeId: rt, checkIn: d('2026-12-10'), checkOut: d('2026-12-11'), ...guest() })),
    );
    const codes = results.map((r) => r.statusCode);
    assert.equal(codes.filter((c) => c === 201).length, 5);
    assert.equal(codes.filter((c) => c === 409).length, 45);
    assert.ok(results.filter((r) => r.statusCode === 409).every((r) => r.json().error.code === 'sold_out'));
    const inv = await t.pool.query('SELECT booked, total FROM inventory WHERE room_type_id = $1 AND stay_date = $2', [rt, d('2026-12-10')]);
    assert.deepEqual(inv.rows[0], { booked: 5, total: 5 });
    const n = await t.pool.query(`SELECT COUNT(*)::int AS n FROM reservations WHERE room_type_id = $1 AND status = 'confirmed'`, [rt]);
    assert.equal(n.rows[0].n, 5);
  });

  test('連泊の途中に満室日があれば全体が失敗し、他の日の在庫も減らない', async () => {
    const rt = await roomTypeId(t.pool, 'TP-OKINAWA', 'STE');
    await t.pool.query('UPDATE inventory SET booked = total WHERE room_type_id = $1 AND stay_date = $2', [rt, d('2026-12-21')]);
    const res = await post('/api/reservations', { roomTypeId: rt, checkIn: d('2026-12-20'), checkOut: d('2026-12-23'), ...guest() });
    assert.equal(res.statusCode, 409);
    const inv = await t.pool.query(`SELECT stay_date, booked FROM inventory WHERE room_type_id = $1 AND stay_date IN ($2::date, $3::date) ORDER BY stay_date`, [rt, d('2026-12-20'), d('2026-12-22')]);
    assert.deepEqual(inv.rows.map((r) => r.booked), [0, 0]);
  });

  test('定員超過・入力不備は 400', async () => {
    const rt = await roomTypeId(t.pool, 'TP-TOKYO', 'STD');
    assert.equal((await post('/api/reservations', { roomTypeId: rt, checkIn: d('2026-12-10'), checkOut: d('2026-12-11'), ...guest({ guests: 3 }) })).statusCode, 400);
    assert.equal((await post('/api/reservations', { roomTypeId: rt, checkIn: d('2026-12-10'), checkOut: d('2026-12-11'), ...guest({ email: 'bad' }) })).statusCode, 400);
  });

  test('同じ Idempotency-Key で5回同時に送っても予約は1件', async () => {
    const rt = await roomTypeId(t.pool, 'TP-TOKYO', 'TWN');
    const body = { roomTypeId: rt, checkIn: d('2026-12-15'), checkOut: d('2026-12-16'), ...guest() };
    const res = await Promise.all(Array.from({ length: 5 }, () => post('/api/reservations', body, { 'idempotency-key': 'retry-key-0001' })));
    const codes = new Set(res.map((r) => r.json().reservation.code));
    assert.equal(codes.size, 1);
    assert.equal(res.filter((r) => r.statusCode === 201).length, 1);
    const inv = await t.pool.query('SELECT booked FROM inventory WHERE room_type_id = $1 AND stay_date = $2', [rt, d('2026-12-15')]);
    assert.equal(inv.rows[0].booked, 1);
  });
});

describe('タイムセール（不変条件2：上限を超えない）', () => {
  test('上限3室に20件同時 → ちょうど3件成功、価格はセール価格', async () => {
    const rt = await roomTypeId(t.pool, 'TP-OKINAWA', 'FAM');
    const c = await post(
      '/api/admin/campaigns',
      { code: 'TEST-FLASH', title: 'テスト', roomTypeId: rt, stayDate: d('2026-12-26'), price: 9999, quota: 3, startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() },
      adminH(),
    );
    assert.equal(c.statusCode, 201);
    const res = await Promise.all(
      Array.from({ length: 20 }, () => post('/api/reservations', { roomTypeId: rt, checkIn: d('2026-12-26'), checkOut: d('2026-12-27'), campaignCode: 'TEST-FLASH', ...guest() })),
    );
    const ok = res.filter((r) => r.statusCode === 201);
    assert.equal(ok.length, 3);
    assert.ok(ok.every((r) => r.json().reservation.totalAmount === 9999));
    assert.ok(res.filter((r) => r.statusCode !== 201).every((r) => r.json().error.code === 'campaign_sold_out'));
    const s = await t.pool.query(`SELECT sold FROM campaigns WHERE code = 'TEST-FLASH'`);
    assert.equal(s.rows[0].sold, 3);
  });

  test('冬のタイムセール：期間（日本時間）と対象の部屋が返る', async () => {
    const res = await t.app.inject({ url: '/api/sale' });
    assert.equal(res.statusCode, 200);
    const sale = res.json().sale;
    assert.equal(sale.code, 'WINTER-2026');
    assert.deepEqual(sale.period, { start: '2026-12-16 21:00', end: '2026-12-17 23:59' });
    assert.ok(['before', 'during', 'after'].includes(sale.state));
    const live = (await t.pool.query(`SELECT code FROM campaigns WHERE sale_id IS NOT NULL ORDER BY stay_date, code`)).rows.map((r) => r.code);
    assert.deepEqual(sale.items.map((i: { code: string }) => i.code), live);
    for (const i of sale.items) assert.ok(i.remaining <= i.quota && i.price > 0, i.code);
  });
});

describe('照会・取消（不変条件4：本人確認）', () => {
  test('予約番号だけ・メール違いでは見えない。両方一致で見える', async () => {
    const rt = await roomTypeId(t.pool, 'TP-TOKYO', 'STD');
    const g = guest();
    const r = (await post('/api/reservations', { roomTypeId: rt, checkIn: d('2026-12-11'), checkOut: d('2026-12-12'), ...g })).json().reservation;
    const wrong = await post('/api/reservations/lookup', { code: r.code, email: 'someone@example.com' });
    const missing = await post('/api/reservations/lookup', { code: 'ZZZZZZZZZZ', email: g.email });
    assert.equal(wrong.statusCode, 404);
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(wrong.json(), missing.json()); // 存在するかを推測させない
    const ok = await post('/api/reservations/lookup', { code: r.code.toLowerCase(), email: g.email.toUpperCase() });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().reservation.phone, g.phone);
  });

  test('取消で在庫が戻り、返金が1回だけ記録され、二重取消は 409', async () => {
    const rt = await roomTypeId(t.pool, 'TP-KYOTO', 'TWN');
    const g = guest();
    const r = (await post('/api/reservations', { roomTypeId: rt, checkIn: d('2026-12-12'), checkOut: d('2026-12-14'), ...g })).json().reservation;
    const before = await t.pool.query('SELECT SUM(booked)::int AS b FROM inventory WHERE room_type_id = $1', [rt]);
    const res = await post('/api/reservations/cancel', { code: r.code, email: g.email });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().reservation.status, 'cancelled');
    const afterInv = await t.pool.query('SELECT SUM(booked)::int AS b FROM inventory WHERE room_type_id = $1', [rt]);
    assert.equal(afterInv.rows[0].b, before.rows[0].b - 2);
    const again = await post('/api/reservations/cancel', { code: r.code, email: g.email });
    assert.equal(again.statusCode, 409);
    const pay = await t.pool.query(
      `SELECT kind, amount FROM payments p JOIN reservations r ON r.id = p.reservation_id WHERE r.code = $1 ORDER BY p.id`,
      [r.code],
    );
    assert.deepEqual(pay.rows, [{ kind: 'charge', amount: r.totalAmount }, { kind: 'refund', amount: r.totalAmount }]);
  });

  test('照会は同じ分の21回目で 429、次の分から再び照会できる', async (ctx) => {
    // 実行中に分が切り替わっても、同じ分の上限と次の分の再開を別々に検証する。
    let now = Math.floor(Date.now() / 60_000) * 60_000;
    ctx.mock.method(Date, 'now', () => now);
    const lookup = () => post('/api/reservations/lookup', { code: 'AAAAAAAAAA', email: 'x@example.com' });
    await t.redis.flushdb();
    try {
      for (let i = 0; i < 20; i++) assert.equal((await lookup()).statusCode, 404);
      assert.equal((await lookup()).statusCode, 429);
      now += 60_000;
      assert.equal((await lookup()).statusCode, 404);
    } finally {
      await t.redis.flushdb();
    }
  });
});

describe('管理画面', () => {
  test('ログインなし・違うトークンは 401', async () => {
    assert.equal((await t.app.inject({ url: '/api/admin/reservations?hotel=TP-TOKYO' })).statusCode, 401);
    assert.equal((await t.app.inject({ url: '/api/admin/reservations?hotel=TP-TOKYO', headers: { authorization: 'Bearer wrong' } })).statusCode, 401);
    assert.equal((await t.app.inject({ url: '/api/admin/reservations?hotel=TP-TOKYO', headers: adminH() })).statusCode, 200);
  });

  test('予約済みより少ない室数には変更できない', async () => {
    const rt = await roomTypeId(t.pool, 'TP-KYOTO', 'STE'); // 12/10 は5室すべて予約済み
    const res = await t.app.inject({ method: 'PUT', url: '/api/admin/inventory', headers: adminH(), payload: { roomTypeId: rt, date: d('2026-12-10'), total: 4 } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'below_booked');
  });
});

// 売上を見る期間：昨日〜明後日（to は含まない）。今日の予約の分は、この中のどこかの日に入る
const salesRange = () => {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
  const at = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  return { from: at(-1), to: at(2) };
};

describe('売上集計（不変条件3：重複配信でも二重に数えない）', () => {
  test('worker 集計の売上（確定の合計）が 決済表の charge と一致し、未送信が残らない', async () => {
    await flushOutbox(t.pool, t.sqs, t.queueUrl, 1000);
    // 全メッセージを処理（重複配信を模して、同じイベントをもう1回流しても変わらないことも確認）
    for (let i = 0; i < 30; i++) if ((await pollOnce(t.pool, t.sqs, t.queueUrl, 0)) === 0) break;
    const { applyEvent } = await import('../src/worker.ts');
    const one = await t.pool.query(`SELECT id, payload FROM outbox WHERE type = 'reservation.confirmed' ORDER BY id LIMIT 1`);
    assert.equal(await applyEvent(t.pool, { outboxId: one.rows[0].id, type: 'reservation.confirmed', payload: one.rows[0].payload }), 'duplicate');

    const truth = await t.pool.query(`SELECT COALESCE(SUM(amount),0)::int AS gross, COUNT(*)::int AS n FROM payments WHERE kind = 'charge'`);
    const agg = await t.pool.query(`SELECT COALESCE(SUM(gross),0)::int AS gross, COALESCE(SUM(bookings),0)::int AS n FROM daily_sales`);
    assert.deepEqual(agg.rows[0], truth.rows[0]);
    assert.ok(truth.rows[0].gross > 0);
    const unsent = await t.pool.query('SELECT COUNT(*)::int AS n FROM outbox WHERE sent_at IS NULL');
    assert.equal(unsent.rows[0].n, 0);
  });

  test('ダッシュボードの数字がそろって返る（稼働率は0〜1）', async () => {
    const { from, to } = salesRange();
    const res = await t.app.inject({ url: `/api/admin/dashboard?hotel=TP-KYOTO&from=${from}&to=${to}`, headers: adminH() });
    assert.equal(res.statusCode, 200);
    const k = res.json().kpi;
    assert.ok(k.netSales > 0);
    const occ = await t.app.inject({ url: `/api/admin/dashboard?hotel=TP-KYOTO&from=${d('2026-12-10')}&to=${d('2026-12-11')}`, headers: adminH() });
    assert.ok(occ.json().kpi.occupancy > 0 && occ.json().kpi.occupancy <= 1);
  });

  test('売上の期間（予約日）と稼働率の期間（宿泊日）を別々に指定できる', async () => {
    const { from, to } = salesRange();
    // 予約は今日入ったが、宿泊は12月 → 宿泊期間を12月にすると稼働率・単価が出る
    const res = await t.app.inject({ url: `/api/admin/dashboard?hotel=TP-KYOTO&from=${from}&to=${to}&stayFrom=${d('2026-12-01')}&stayTo=${d('2026-12-31')}`, headers: adminH() });
    const k = res.json().kpi;
    assert.ok(k.netSales > 0);
    assert.ok(k.occupancy > 0);
    assert.ok(k.averageDailyRate > 0);
    const bad = await t.app.inject({ url: `/api/admin/dashboard?hotel=TP-KYOTO&from=${from}&to=${to}&stayFrom=${d('2026-12-31')}&stayTo=${d('2026-12-01')}`, headers: adminH() });
    assert.equal(bad.statusCode, 400);
  });

});
