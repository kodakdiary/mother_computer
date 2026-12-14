// 敵対的レビュー（2026-11-26）の指摘が直っていることを確かめる
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Redis } from 'ioredis';
import { ADMIN, guest, roomTypeId, setup } from './helpers.ts';
import { buildApp } from '../src/app.ts';
import { createSqs, flushOutbox } from '../src/queue.ts';
import { applyEvent, pollOnce } from '../src/worker.ts';
import { todayJst } from '../src/reservations.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup();
});
after(async () => {
  await t?.close();
});

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  t.app.inject({ method: 'POST', url, payload: payload as object, headers });
const adminH = { authorization: `Bearer ${ADMIN}` };
const today = todayJst();
const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe('指摘1：過去日・泊まった後のキャンセル', () => {
  test('過去のチェックインは検索も予約も 400', async () => {
    const rt = await roomTypeId(t.pool, 'TP-TOKYO', 'STD');
    const s = await t.app.inject({ url: `/api/availability?hotel=TP-TOKYO&checkIn=${plus(today, -3)}&checkOut=${plus(today, -2)}` });
    assert.equal(s.statusCode, 400);
    const r = await post('/api/reservations', { roomTypeId: rt, checkIn: plus(today, -3), checkOut: plus(today, -2), ...guest() });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, 'past_date');
  });

  test('お客様はチェックイン当日以降キャンセル不可、スタッフは当日まで可', async () => {
    const rt = await roomTypeId(t.pool, 'TP-TOKYO', 'STD');
    const g = guest();
    const r = (await post('/api/reservations', { roomTypeId: rt, checkIn: today, checkOut: plus(today, 1), ...g })).json().reservation;
    const byGuest = await post('/api/reservations/cancel', { code: r.code, email: g.email });
    assert.equal(byGuest.statusCode, 409);
    assert.equal(byGuest.json().error.code, 'cancel_deadline_passed');
    const byStaff = await post(`/api/admin/reservations/${r.code}/cancel`, {}, adminH);
    assert.equal(byStaff.statusCode, 200);
  });

  test('チェックインは宿泊期間中だけ', async () => {
    const rt = await roomTypeId(t.pool, 'TP-TOKYO', 'TWN');
    const future = (await post('/api/reservations', { roomTypeId: rt, checkIn: plus(today, 5), checkOut: plus(today, 6), ...guest() })).json().reservation;
    const early = await post(`/api/admin/reservations/${future.code}/checkin`, {}, adminH);
    assert.equal(early.statusCode, 409);
    assert.equal(early.json().error.code, 'not_check_in_day');
    const now = (await post('/api/reservations', { roomTypeId: rt, checkIn: today, checkOut: plus(today, 1), ...guest() })).json().reservation;
    assert.equal((await post(`/api/admin/reservations/${now.code}/checkin`, {}, adminH)).statusCode, 200);
  });
});

describe('指摘2：同じ申し込みキーの使い回し', () => {
  test('中身が違えば 422 で、他人の予約は返らない。同じ中身なら同じ予約', async () => {
    const rt = await roomTypeId(t.pool, 'TP-KYOTO', 'STD');
    const victim = { roomTypeId: rt, checkIn: plus(today, 10), checkOut: plus(today, 11), ...guest() };
    const first = await post('/api/reservations', victim, { 'idempotency-key': 'shared-key-123' });
    assert.equal(first.statusCode, 201);
    const other = await post('/api/reservations', { ...victim, ...guest({ email: 'attacker@example.com' }) }, { 'idempotency-key': 'shared-key-123' });
    assert.equal(other.statusCode, 422);
    assert.equal(JSON.stringify(other.json()).includes(victim.email), false);
    const again = await post('/api/reservations', victim, { 'idempotency-key': 'shared-key-123' });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().reservation.code, first.json().reservation.code);
  });
});

describe('指摘3：回数制限と送信元', () => {
  test('中継1段だけ信用：送信元ごとに別枠で数え、偽の先頭 IP では枠が変わらない', async () => {
    const app = buildApp({ config: { ...(await cfg()), trustProxyHops: 1, lookupRateLimitPerMin: 2 }, pool: t.pool, redis: t.redis, sqs: t.sqs });
    await t.redis.flushdb();
    const hit = (xff: string) => app.inject({ method: 'POST', url: '/api/reservations/lookup', payload: { code: 'AAAAAAAAAA', email: 'x@example.com' }, headers: { 'x-forwarded-for': xff } });
    // 実際の送信元 9.9.9.9（nginx/ALB が付けた最後の値）。先頭に偽の値を足しても同じ枠
    assert.equal((await hit('1.1.1.1, 9.9.9.9')).statusCode, 404);
    assert.equal((await hit('2.2.2.2, 9.9.9.9')).statusCode, 404);
    assert.equal((await hit('3.3.3.3, 9.9.9.9')).statusCode, 429);
    // 別の送信元は別枠
    assert.equal((await hit('8.8.8.8')).statusCode, 404);
    await app.close();
    await t.redis.flushdb();
  });
});

describe('指摘4・5：SQS や Redis が止まっても予約は止まらない', () => {
  test('SQS に届かなくても数秒で諦め、outbox に残り、後で送れる', async () => {
    const deadSqs = createSqs('ap-northeast-1', 'http://127.0.0.1:9');
    const rt = await roomTypeId(t.pool, 'TP-KYOTO', 'TWN');
    const r = await post('/api/reservations', { roomTypeId: rt, checkIn: plus(today, 20), checkOut: plus(today, 21), ...guest() });
    assert.equal(r.statusCode, 201);
    await new Promise((res) => setTimeout(res, 300)); // 予約直後の自動送信を待つ
    await t.pool.query('UPDATE outbox SET sent_at = NULL, claimed_until = NULL WHERE id = (SELECT MAX(id) FROM outbox)');
    const started = Date.now();
    await assert.rejects(flushOutbox(t.pool, deadSqs, t.queueUrl));
    assert.ok(Date.now() - started < 10_000, '送信の待ち時間に上限がある');
    const pending = await t.pool.query('SELECT sent_at, claimed_until FROM outbox WHERE id = (SELECT MAX(id) FROM outbox)');
    assert.equal(pending.rows[0].sent_at, null);
    assert.ok(pending.rows[0].claimed_until, '確保されたまま（期限切れで再送される）');
    await t.pool.query('UPDATE outbox SET claimed_until = now() - interval \'1 second\' WHERE sent_at IS NULL');
    assert.ok((await flushOutbox(t.pool, t.sqs, t.queueUrl)) >= 1);
  });

  test('SQS が接続を受けたまま応答しなくても、数秒で諦める（警告だけで待ち続けない）', { timeout: 30_000 }, async () => {
    const sockets: net.Socket[] = [];
    const hung = net.createServer((s) => sockets.push(s)); // 接続は受けるが何も返さない
    await new Promise<void>((res) => hung.listen(0, '127.0.0.1', res));
    const port = (hung.address() as net.AddressInfo).port;
    try {
      const slowSqs = createSqs('ap-northeast-1', `http://127.0.0.1:${port}`);
      const rt = await roomTypeId(t.pool, 'TP-KYOTO', 'FAM');
      await post('/api/reservations', { roomTypeId: rt, checkIn: plus(today, 22), checkOut: plus(today, 23), ...guest() });
      await new Promise((res) => setTimeout(res, 300));
      await t.pool.query('UPDATE outbox SET sent_at = NULL, claimed_until = NULL WHERE id = (SELECT MAX(id) FROM outbox)');
      const started = Date.now();
      await assert.rejects(flushOutbox(t.pool, slowSqs, t.queueUrl));
      assert.ok(Date.now() - started < 12_000, `諦めるまで ${Date.now() - started}ms`);
      await t.pool.query(`UPDATE outbox SET claimed_until = now() - interval '1 second' WHERE sent_at IS NULL`);
      await flushOutbox(t.pool, t.sqs, t.queueUrl);
    } finally {
      for (const s of sockets) s.destroy();
      hung.close();
    }
  });

  test('Redis が止まっていても検索・照会・ヘルスチェックは動く', async () => {
    const dead = new Redis('redis://127.0.0.1:6390', { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null });
    dead.on('error', () => {});
    const app = buildApp({ config: await cfg(), pool: t.pool, redis: dead, sqs: t.sqs });
    assert.equal((await app.inject({ url: '/api/health' })).statusCode, 200);
    assert.equal((await app.inject({ url: `/api/availability?hotel=TP-TOKYO&checkIn=${plus(today, 7)}&checkOut=${plus(today, 8)}` })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/reservations/lookup', payload: { code: 'AAAAAAAAAA', email: 'x@example.com' } })).statusCode, 404);
    await app.close();
    dead.disconnect();
  });
});

describe('指摘6・7：入力の検証', () => {
  test('範囲外の ID・存在しない日付・時差なし時刻は 400（500 にしない）', async () => {
    const big = await post('/api/reservations', { roomTypeId: 10_000_000_000, checkIn: plus(today, 3), checkOut: plus(today, 4), ...guest() });
    assert.equal(big.statusCode, 400);
    const badDate = await t.app.inject({ url: '/api/admin/dashboard?hotel=TP-TOKYO&from=2026-02-30&to=2026-03-02', headers: adminH });
    assert.equal(badDate.statusCode, 400);
    const rt = await roomTypeId(t.pool, 'TP-TOKYO', 'STE');
    const noTz = await post('/api/admin/campaigns', { code: 'NO-TZ', title: 't', roomTypeId: rt, stayDate: plus(today, 9), price: 1, quota: 1, startsAt: '2026-12-01T10:00', endsAt: '2026-12-01T11:00' }, adminH);
    assert.equal(noTz.statusCode, 400);
    const huge = await post('/api/admin/campaigns', { code: 'HUGE', title: 't', roomTypeId: rt, stayDate: plus(today, 9), price: 99_999_999_999, quota: 1, startsAt: '2026-12-01T10:00:00+09:00', endsAt: '2026-12-01T11:00:00+09:00' }, adminH);
    assert.equal(huge.statusCode, 400);
  });
});

describe('指摘8：集計の遅れが見える・壊れたイベントで止まらない', () => {
  test('壊れたイベントは失敗扱い（DLQ 行き）で、他は集計され、遅延表示が出る/消える', async () => {
    await assert.rejects(applyEvent(t.pool, { outboxId: 999_999, type: 'reservation.confirmed', payload: {} as never }));
    const dash = () => t.app.inject({ url: `/api/admin/dashboard?hotel=TP-TOKYO&from=${today}&to=${plus(today, 1)}`, headers: adminH }).then((r) => r.json());
    // 未集計のまま40秒経った体にする → 遅延と表示される
    await t.pool.query(`UPDATE outbox SET created_at = now() - interval '40 seconds'`);
    assert.equal((await dash()).pipeline.delayed, true);
    await flushOutbox(t.pool, t.sqs, t.queueUrl, 1000);
    for (let i = 0; i < 30; i++) if ((await pollOnce(t.pool, t.sqs, t.queueUrl, 0)) === 0) break;
    const d = await dash();
    assert.equal(d.pipeline.delayed, false);
    assert.equal(d.pipeline.pendingEvents, 0);
  });
});

// 別設定の app を組み立てるための設定（DB・Redis 接続は引数で渡すので URL は使わない）
async function cfg() {
  return {
    env: 'test',
    port: 0,
    databaseUrl: '',
    redisUrl: '',
    sqsQueueUrl: t.queueUrl,
    sqsEndpoint: 'http://127.0.0.1:9324',
    awsRegion: 'ap-northeast-1',
    authMode: 'dev' as const,
    adminDevToken: ADMIN,
    cognitoUserPoolId: undefined,
    cognitoClientId: undefined,
    lookupRateLimitPerMin: 20,
    bookingRateLimitPerMin: 0,
    feedbackRateLimitPerMin: 1000,
    trustProxyHops: 0,
  };
}
