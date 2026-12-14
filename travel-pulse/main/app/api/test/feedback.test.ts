// 段階2：口コミ（宿泊者だけ・1予約1件・本人確認・非表示・返信）、お問い合わせ（受付・受信箱）、在庫の一括変更
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, guest, roomTypeId, setup } from './helpers.ts';
import { buildApp } from '../src/app.ts';
import { todayJst } from '../src/reservations.ts';

let t: Awaited<ReturnType<typeof setup>>;
before(async () => {
  t = await setup();
});
after(async () => {
  await t?.close();
});

const adminH = () => ({ authorization: `Bearer ${ADMIN}` });
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const scores = { cleanliness: 9, location: 8, staff: 10, facilities: 7, comfort: 9, value: 8 };
const review = (code: string, email: string, extra: Record<string, unknown> = {}) => ({
  code, email, score: 9, scores, travelerType: 'couple', title: 'とても良かった', good: '眺めが最高でした', bad: '', nickname: 'Y.S.', ...extra,
});

// 今日チェックインの予約を作る（checkin=true ならスタッフがチェックインまで済ませる）
async function stay(hotel: string, room: string, checkin: boolean) {
  const g = guest();
  const today = todayJst();
  const res = await t.app.inject({
    method: 'POST', url: '/api/reservations',
    payload: { roomTypeId: await roomTypeId(t.pool, hotel, room), checkIn: today, checkOut: addDays(today, 1), ...g },
  });
  assert.equal(res.statusCode, 201, res.body);
  const code = res.json().reservation.code as string;
  if (checkin) assert.equal((await t.app.inject({ method: 'POST', url: `/api/admin/reservations/${code}/checkin`, headers: adminH() })).statusCode, 200);
  return { code, email: g.email as string };
}

describe('口コミの投稿（宿泊者だけ・1予約1件）', () => {
  test('チェックイン済みなら投稿でき、一覧と集計に出る（メール・予約番号は返さない）', async () => {
    const s = await stay('TP-NISEKO', 'GDN', true);
    const before = (await t.app.inject({ url: '/api/hotels/TP-NISEKO/reviews' })).json().stats; // 見本の口コミの分
    const res = await t.app.inject({ method: 'POST', url: '/api/reviews', payload: review(s.code, s.email) });
    assert.equal(res.statusCode, 201, res.body);
    const list = (await t.app.inject({ url: '/api/hotels/TP-NISEKO/reviews' })).json();
    assert.equal(list.stats.count, before.count + 1);
    assert.equal(list.stats.scoreSum, before.scoreSum + 9);
    assert.equal(list.stats.staff, before.staff + 10);
    assert.equal(list.stats.dist[0], before.dist[0] + 1, '9点は「9〜10」の分布に入る');
    assert.equal(list.stats.dist.reduce((a: number, b: number) => a + b, 0), list.stats.count);
    assert.equal(list.reviews[0].nickname, 'Y.S.', '新しい順の先頭');
    // 施設の一覧の評価・件数も同じ口コミから（表示中の平均・小数1桁）
    const h = (await t.app.inject({ url: '/api/hotels' })).json().hotels.find((x: { code: string }) => x.code === 'TP-NISEKO');
    assert.equal(h.reviewCount, list.stats.count);
    assert.equal(h.rating, Math.round((list.stats.scoreSum * 10) / list.stats.count) / 10);
    const raw = JSON.stringify(list);
    assert.ok(!raw.includes(s.email) && !raw.includes(s.code), '一覧にメール・予約番号が出ている');
  });

  test('同じ予約から同時に2件送っても、入るのは1件だけ（もう1件は 409）', async () => {
    const s = await stay('TP-SENDAI', 'DBL', true);
    const res = await Promise.all([1, 2].map(() => t.app.inject({ method: 'POST', url: '/api/reviews', payload: review(s.code, s.email) })));
    assert.deepEqual(res.map((r) => r.statusCode).sort(), [201, 409]);
    const n = await t.pool.query('SELECT COUNT(*)::int AS n FROM reviews rv JOIN reservations r ON r.id = rv.reservation_id WHERE r.code = $1', [s.code]);
    assert.equal(n.rows[0].n, 1);
  });

  test('チェックイン前の予約は投稿できない（409）', async () => {
    const s = await stay('TP-NISEKO', 'VIEW', false);
    const res = await t.app.inject({ method: 'POST', url: '/api/reviews', payload: review(s.code, s.email) });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error.code, 'not_stayed');
  });

  test('同じ予約から2件目は投稿できない（409）', async () => {
    const s = await stay('TP-NISEKO', 'FAM', true);
    assert.equal((await t.app.inject({ method: 'POST', url: '/api/reviews', payload: review(s.code, s.email) })).statusCode, 201);
    const again = await t.app.inject({ method: 'POST', url: '/api/reviews', payload: review(s.code, s.email, { title: 'もう一度' }) });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'already_reviewed');
  });

  test('メールが違えば、予約番号が正しくても投稿できない（予約番号の存在も分からない同じ応答）', async () => {
    const s = await stay('TP-HAKONE', 'WA', true);
    const wrong = await t.app.inject({ method: 'POST', url: '/api/reviews', payload: review(s.code, 'other@example.com') });
    const none = await t.app.inject({ method: 'POST', url: '/api/reviews', payload: review('ZZZZZZZZZZ', 'other@example.com') });
    assert.equal(wrong.statusCode, 404);
    assert.equal(none.statusCode, 404);
    assert.equal(wrong.json().error.message, none.json().error.message);
  });

  test('点数・文字数・旅行の種類が範囲外なら 400（HTML もそのまま文字として保存）', async () => {
    const s = await stay('TP-HAKONE', 'WAYO', true);
    for (const bad of [{ score: 11 }, { score: 0 }, { scores: { ...scores, value: 'x' } }, { travelerType: 'alien' }, { title: 'あ'.repeat(61) }, { good: '' }]) {
      const res = await t.app.inject({ method: 'POST', url: '/api/reviews', payload: review(s.code, s.email, bad) });
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
    }
    const html = '<img src=x onerror=alert(1)>';
    assert.equal((await t.app.inject({ method: 'POST', url: '/api/reviews', payload: review(s.code, s.email, { good: html }) })).statusCode, 201);
    const list = (await t.app.inject({ url: '/api/hotels/TP-HAKONE/reviews' })).json();
    assert.ok(list.reviews.some((r: { good: string }) => r.good === html), '入力した文字がそのまま返る（表示側で文字として出す）');
  });
});

describe('口コミの管理（返信・非表示）', () => {
  test('返信すると一覧に出る。非表示にすると一覧と集計から消え、再表示で戻る', async () => {
    const s = await stay('TP-ISHIGAKI', 'GDN', true);
    const base = (await t.app.inject({ url: '/api/hotels/TP-ISHIGAKI/reviews' })).json().stats.count as number; // 見本の口コミの分
    await t.app.inject({ method: 'POST', url: '/api/reviews', payload: review(s.code, s.email, { score: 4 }) });
    const adm = (await t.app.inject({ url: '/api/admin/reviews?hotel=TP-ISHIGAKI', headers: adminH() })).json();
    const id = adm.reviews[0].id;
    assert.equal(adm.reviews[0].reservationCode, s.code, '管理側では予約と結びつけて見られる');
    assert.equal((await t.app.inject({ method: 'PUT', url: `/api/admin/reviews/${id}/reply`, headers: adminH(), payload: { reply: 'ご意見ありがとうございます' } })).statusCode, 200);
    let pub = (await t.app.inject({ url: '/api/hotels/TP-ISHIGAKI/reviews' })).json();
    assert.equal(pub.reviews[0].reply, 'ご意見ありがとうございます');
    assert.equal((await t.app.inject({ method: 'POST', url: `/api/admin/reviews/${id}/hide`, headers: adminH() })).statusCode, 200);
    pub = (await t.app.inject({ url: '/api/hotels/TP-ISHIGAKI/reviews' })).json();
    assert.equal(pub.stats.count, base);
    assert.ok(!pub.reviews.some((r: { id: number }) => r.id === id), '非表示の口コミがお客様の一覧に出ている');
    await t.app.inject({ method: 'POST', url: `/api/admin/reviews/${id}/show`, headers: adminH() });
    assert.equal((await t.app.inject({ url: '/api/hotels/TP-ISHIGAKI/reviews' })).json().stats.count, base + 1);
  });

  test('管理の口コミ API はログインが必要（401）。正しい鍵なら通る', async () => {
    assert.equal((await t.app.inject({ url: '/api/admin/reviews?hotel=TP-TOKYO' })).statusCode, 401);
    assert.equal((await t.app.inject({ method: 'POST', url: '/api/admin/reviews/1/hide' })).statusCode, 401);
    assert.equal((await t.app.inject({ url: '/api/admin/reviews?hotel=TP-TOKYO', headers: adminH() })).statusCode, 200);
  });
});

describe('お問い合わせ', () => {
  test('受付番号が返り、受信箱に「未対応」で入る。対応済みにできる', async () => {
    const res = await t.app.inject({ method: 'POST', url: '/api/inquiries', payload: { category: 'facility', name: '問合 花子', email: 'Q@Example.com', hotel: 'TP-KYOTO', body: '駐車場はありますか？' } });
    assert.equal(res.statusCode, 201, res.body);
    const code = res.json().inquiry.code as string;
    assert.match(code, /^Q-[A-Z2-9]{10}$/);
    const box = (await t.app.inject({ url: '/api/admin/inquiries?status=open', headers: adminH() })).json();
    const mine = box.inquiries.find((i: { code: string }) => i.code === code);
    assert.equal(mine.email, 'q@example.com');
    assert.equal(mine.hotelCode, 'TP-KYOTO');
    assert.ok(box.counts.open >= 1);
    assert.equal((await t.app.inject({ method: 'PUT', url: `/api/admin/inquiries/${mine.id}`, headers: adminH(), payload: { status: 'closed', note: '電話で回答' } })).statusCode, 200);
    const closed = (await t.app.inject({ url: '/api/admin/inquiries?status=closed', headers: adminH() })).json();
    assert.ok(closed.inquiries.some((i: { code: string; note: string }) => i.code === code && i.note === '電話で回答'));
    // もう一度「対応済み」で保存しても、最初に対応済みにした日時は変わらない
    const first = (await t.pool.query('SELECT closed_at FROM inquiries WHERE id = $1', [mine.id])).rows[0].closed_at;
    await t.app.inject({ method: 'PUT', url: `/api/admin/inquiries/${mine.id}`, headers: adminH(), payload: { status: 'closed', note: '電話で回答（追記）' } });
    assert.deepEqual((await t.pool.query('SELECT closed_at FROM inquiries WHERE id = $1', [mine.id])).rows[0].closed_at, first);
  });

  test('対応メモは空欄で保存すると消える。メモを送らなければ元のまま', async () => {
    const code = (await t.app.inject({ method: 'POST', url: '/api/inquiries', payload: { category: 'other', name: 'a', email: 'memo@example.com', body: 'x' } })).json().inquiry.code as string;
    const id = (await t.pool.query('SELECT id FROM inquiries WHERE code = $1', [code])).rows[0].id as number;
    const put = (payload: object) => t.app.inject({ method: 'PUT', url: `/api/admin/inquiries/${id}`, headers: adminH(), payload });
    assert.equal((await put({ status: 'open', note: '折り返し待ち' })).json().inquiry.note, '折り返し待ち');
    assert.equal((await put({ status: 'open' })).json().inquiry.note, '折り返し待ち');
    assert.equal((await put({ status: 'open', note: '' })).json().inquiry.note, null);
  });

  test('入力が足りない・メールが不正・存在しないホテルは 400。受信箱はログインが必要', async () => {
    for (const bad of [{ category: 'spam' }, { email: 'no-at-mark' }, { body: '' }, { hotel: 'TP-NOWHERE' }, { name: 'あ'.repeat(101) }]) {
      const res = await t.app.inject({ method: 'POST', url: '/api/inquiries', payload: { category: 'other', name: 'a', email: 'a@example.com', body: 'x', ...bad } });
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
    }
    assert.equal((await t.app.inject({ url: '/api/admin/inquiries' })).statusCode, 401);
  });

  test('投稿とお問い合わせには回数制限がかかる（1分あたり）', async () => {
    const app = buildApp({ config: { ...(await cfgOf()), feedbackRateLimitPerMin: 2 }, pool: t.pool, redis: t.redis, sqs: t.sqs });
    await app.ready();
    await t.redis.flushdb();
    const send = () => app.inject({ method: 'POST', url: '/api/inquiries', remoteAddress: '203.0.113.77', payload: { category: 'other', name: 'a', email: 'a@example.com', body: 'x' } });
    assert.equal((await send()).statusCode, 201);
    assert.equal((await send()).statusCode, 201);
    assert.equal((await send()).statusCode, 429);
    // 口コミは別の枠（お問い合わせが上限でも、口コミの送信は回数制限で止まらない）
    const rv = await app.inject({ method: 'POST', url: '/api/reviews', remoteAddress: '203.0.113.77', payload: { code: 'NOPE000000', email: 'a@example.com' } });
    assert.notEqual(rv.statusCode, 429);
    await app.close();
  });
});

describe('在庫の一括変更', () => {
  test('期間と曜日で料金を変えられる（対象の曜日だけ変わる）', async () => {
    const rt = await roomTypeId(t.pool, 'TP-SENDAI', 'SGL');
    // 2週間以上先の月曜から1週間の土日だけ（固定の日付だと販売期間を過ぎて壊れるので今日から決める）
    let mon = addDays(todayJst(), 14);
    while (new Date(`${mon}T00:00:00Z`).getUTCDay() !== 1) mon = addDays(mon, 1);
    const to = addDays(mon, 7);
    const res = await t.app.inject({ method: 'PUT', url: '/api/admin/inventory/bulk', headers: adminH(), payload: { roomTypeId: rt, from: mon, to, weekdays: [0, 6], price: 9999 } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().updated, 2);
    const inv = (await t.app.inject({ url: `/api/admin/inventory?roomTypeId=${rt}&from=${mon}&to=${to}`, headers: adminH() })).json().inventory;
    const changed = inv.filter((x: { price: number }) => x.price === 9999).map((x: { date: string }) => x.date);
    assert.deepEqual(changed, [addDays(mon, 5), addDays(mon, 6)]);
  });

  test('期間が長すぎる・曜日が不正・0円・ログインなしは止める', async () => {
    const rt = await roomTypeId(t.pool, 'TP-SENDAI', 'DBL');
    const put = (payload: object, headers = adminH()) => t.app.inject({ method: 'PUT', url: '/api/admin/inventory/bulk', headers, payload });
    assert.equal((await put({ roomTypeId: rt, from: '2026-12-01', to: '2027-03-31', price: 9000 })).statusCode, 400);
    assert.equal((await put({ roomTypeId: rt, from: '2026-12-01', to: '2026-12-08', weekdays: [7], price: 9000 })).statusCode, 400);
    assert.equal((await put({ roomTypeId: rt, from: '2026-12-01', to: '2026-12-08', price: 0 })).statusCode, 400);
    // 空文字・false・空白を「0室」と読まない（読むと最長92日が販売0室になる）
    for (const total of ['', false, ' ']) assert.equal((await put({ roomTypeId: rt, from: '2026-12-01', to: '2026-12-08', total })).statusCode, 400, JSON.stringify(total));
    assert.equal((await put({ roomTypeId: rt, from: '2026-12-01', to: '2026-12-08', price: 9000 }, {} as never)).statusCode, 401);
  });
});

// 回数制限のテスト用の設定（review-fixes.test.ts と同じ形）
async function cfgOf() {
  return {
    env: 'test', port: 0, databaseUrl: '', redisUrl: '', sqsQueueUrl: t.queueUrl, sqsEndpoint: 'http://127.0.0.1:9324',
    awsRegion: 'ap-northeast-1', authMode: 'dev' as const, adminDevToken: ADMIN, cognitoUserPoolId: undefined, cognitoClientId: undefined,
    lookupRateLimitPerMin: 20, bookingRateLimitPerMin: 0, feedbackRateLimitPerMin: 1000, trustProxyHops: 0,
  };
}
