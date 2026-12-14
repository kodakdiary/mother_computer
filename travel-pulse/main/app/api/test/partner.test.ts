// ホテル事業者別の管理画面（12/4 A 案）：管理 API 14本 × {本部・自社・他社・未ログイン} の許可と拒否。
// 自社＝VELTORIA（TP-TOKYO 等）、他社＝MIORA（TP-KOBE）。他社のものは「無い」と同じ 404（存在を教えない）。
// off（既定）のときは今と同じ（事業者のトークンは使えない・本部は全部）
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, guest, roomTypeId, setup } from './helpers.ts';
import { todayJst } from '../src/reservations.ts';
import { principalFromGroups } from '../src/auth.ts';

const OWN = 'tp-test-partner-veltoria-0001'; // 手元のテスト用の固定値（秘密ではない）
const OTHER = 'tp-test-partner-miora-000002';
const H = (tok: string | null) => (tok ? { authorization: `Bearer ${tok}` } : {});
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

let t: Awaited<ReturnType<typeof setup>>;
// 自社（TP-TOKYO）と他社（TP-KOBE）の、予約・口コミ・問い合わせ・部屋タイプ
const fx: Record<'own' | 'other', { hotel: string; room: number; resv: string; resv2: string; review: number; inquiry: number }> = {} as never;

async function prepare(hotel: string) {
  const today = todayJst();
  const room = await roomTypeId(t.pool, hotel, 'STD');
  const book = async (ci: string) => {
    const g = guest();
    const r = await t.app.inject({ method: 'POST', url: '/api/reservations', payload: { roomTypeId: room, checkIn: ci, checkOut: addDays(ci, 1), ...g } });
    assert.equal(r.statusCode, 201, r.body);
    return { code: r.json().reservation.code as string, email: g.email as string };
  };
  const stay = await book(today);
  assert.equal((await t.app.inject({ method: 'POST', url: `/api/admin/reservations/${stay.code}/checkin`, headers: H(ADMIN) })).statusCode, 200);
  const rv = await t.app.inject({ method: 'POST', url: '/api/reviews', payload: {
    code: stay.code, email: stay.email, score: 8, scores: { cleanliness: 8, location: 8, staff: 8, facilities: 8, comfort: 8, value: 8 },
    travelerType: 'couple', title: '良かった', good: '良い', bad: '', nickname: 'T.T.' } });
  assert.equal(rv.statusCode, 201, rv.body);
  const iq = await t.app.inject({ method: 'POST', url: '/api/inquiries', payload: { category: 'other', name: '問い 太郎', email: `iq-${hotel}@example.com`, hotel, body: `${hotel} への問い合わせ` } });
  assert.equal(iq.statusCode, 201, iq.body);
  const toCheckin = await book(today);             // チェックインできる（今日泊・まだチェックインしていない）
  const toCancel = await book(addDays(today, 11)); // 取り消せる（先の日）
  // 問い合わせの作成の応答は ID を返さない（受付番号だけ）ので、DB から引く
  const inquiry = (await t.pool.query<{ id: number }>('SELECT id FROM inquiries WHERE email = $1', [`iq-${hotel}@example.com`.toLowerCase()])).rows[0]!.id;
  return { hotel, room, resv: toCheckin.code, resv2: toCancel.code, review: rv.json().review.id as number, inquiry };
}

// 14本。f＝自社／他社のどちらを狙うか。ok＝本部・自社で期待する状態コード、check＝中身の確かめ（500 などを合格にしない）
type Req = { method: 'GET' | 'POST' | 'PUT'; url: string; payload?: Record<string, unknown> };
type Res = { statusCode: number; body: string; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Fx = typeof fx.own;
const today = () => todayJst();
const ROUTES: { name: string; req: (f: Fx) => Req; ok: number; check?: (r: Res, f: Fx) => void }[] = [
  { name: '予約一覧', req: (f) => ({ method: 'GET', url: `/api/admin/reservations?hotel=${f.hotel}` }), ok: 200,
    check: (r, f) => assert.ok(r.json().reservations.length > 0 && r.json().reservations.every((x: { hotelCode: string }) => x.hotelCode === f.hotel)) },
  { name: 'チェックイン', req: (f) => ({ method: 'POST', url: `/api/admin/reservations/${f.resv}/checkin` }), ok: 200,
    check: (r) => assert.equal(r.json().reservation.status, 'checked_in') },
  { name: '予約の取消', req: (f) => ({ method: 'POST', url: `/api/admin/reservations/${f.resv2}/cancel` }), ok: 200,
    check: (r) => assert.equal(r.json().reservation.status, 'cancelled') },
  { name: '在庫の取得', req: (f) => ({ method: 'GET', url: `/api/admin/inventory?roomTypeId=${f.room}&from=${addDays(today(), 30)}&to=${addDays(today(), 31)}` }), ok: 200,
    check: (r) => assert.equal(r.json().inventory.length, 1) },
  { name: '在庫の変更', req: (f) => ({ method: 'PUT', url: '/api/admin/inventory', payload: { roomTypeId: f.room, date: addDays(today(), 40), price: 12345 } }), ok: 200,
    check: (r) => assert.equal(r.json().inventory.price, 12345) },
  { name: '在庫のまとめて変更', req: (f) => ({ method: 'PUT', url: '/api/admin/inventory/bulk', payload: { roomTypeId: f.room, from: addDays(today(), 41), to: addDays(today(), 42), price: 12345 } }), ok: 200 },
  { name: '口コミ一覧', req: (f) => ({ method: 'GET', url: `/api/admin/reviews?hotel=${f.hotel}` }), ok: 200,
    check: (r, f) => assert.ok(r.json().reviews.some((x: { id: number }) => x.id === f.review)) },
  { name: '口コミの返信', req: (f) => ({ method: 'PUT', url: `/api/admin/reviews/${f.review}/reply`, payload: { reply: 'ありがとうございます' } }), ok: 200,
    check: (r) => assert.equal(r.json().review.reply, 'ありがとうございます') },
  { name: '口コミの非表示', req: (f) => ({ method: 'POST', url: `/api/admin/reviews/${f.review}/hide` }), ok: 200,
    check: (r) => assert.equal(r.json().review.hidden, true) },
  { name: '口コミの再表示', req: (f) => ({ method: 'POST', url: `/api/admin/reviews/${f.review}/show` }), ok: 200,
    check: (r) => assert.equal(r.json().review.hidden, false) },
  { name: 'お問い合わせ一覧', req: () => ({ method: 'GET', url: '/api/admin/inquiries' }), ok: 200 },
  { name: 'お問い合わせの更新', req: (f) => ({ method: 'PUT', url: `/api/admin/inquiries/${f.inquiry}`, payload: { status: 'closed' } }), ok: 200,
    check: (r) => assert.equal(r.json().inquiry.status, 'closed') },
  { name: 'セールの作成', req: (f) => ({ method: 'POST', url: '/api/admin/campaigns', payload: {
    code: `T-${f.hotel}-${Math.random().toString(36).slice(2, 8)}`.toUpperCase(), title: 'テスト', roomTypeId: f.room, stayDate: addDays(today(), 50),
    price: 5000, quota: 1, startsAt: new Date(Date.now() + 3_600_000).toISOString(), endsAt: new Date(Date.now() + 7_200_000).toISOString() } }), ok: 201,
    check: (r, f) => assert.equal(r.json().campaign.roomTypeId, f.room) },
  { name: 'ダッシュボード', req: (f) => ({ method: 'GET', url: `/api/admin/dashboard?hotel=${f.hotel}&from=${today()}&to=${addDays(today(), 7)}` }), ok: 200,
    check: (r, f) => assert.equal(r.json().hotel.code, f.hotel) },
];
const call = (r: Req, tok: string | null) => t.app.inject({ method: r.method, url: r.url, payload: r.payload, headers: H(tok) });

describe('事業者別の管理画面が on：14本 × 本部・自社・他社・未ログイン', () => {
  before(async () => {
    t = await setup({ config: { partnerPortal: true, devPartnerTokens: { VELTORIA: OWN, MIORA: OTHER } } });
    fx.own = await prepare('TP-TOKYO');
    fx.other = await prepare('TP-KOBE');
  });
  after(async () => { await t?.close(); });

  test('14本そろっている', () => assert.equal(ROUTES.length, 14));
  for (const r of ROUTES) {
    test(`${r.name}：未ログインは 401`, async () => {
      assert.equal((await call(r.req(fx.own), null)).statusCode, 401);
    });
    test(`${r.name}：他社（MIORA の人が VELTORIA のもの）は 404`, async () => {
      if (r.name === 'お問い合わせ一覧') return; // 一覧は件数で下の試験で確かめる
      const res = await call(r.req(fx.own), OTHER);
      assert.equal(res.statusCode, 404, `${r.name} が他社に ${res.statusCode}: ${res.body}`);
    });
    test(`${r.name}：自社は ${r.ok} で、中身も正しい`, async () => {
      const res = await call(r.req(fx.own), OWN);
      assert.equal(res.statusCode, r.ok, `${r.name} が自社に ${res.statusCode}: ${res.body}`);
      r.check?.(res, fx.own);
    });
    test(`${r.name}：本部は他社のものも ${r.ok} で、中身も正しい`, async () => {
      const res = await call(r.req(fx.other), ADMIN);
      assert.equal(res.statusCode, r.ok, `${r.name} が本部に ${res.statusCode}: ${res.body}`);
      r.check?.(res, fx.other);
    });
  }
  test('ダッシュボードの処理状況：他社にだけ未処理のイベントを足しても、自社の数は変わらない（本部は増える）', async () => {
    const url = `/api/admin/dashboard?hotel=TP-TOKYO&from=${today()}&to=${addDays(today(), 7)}`;
    const own0 = (await call({ method: 'GET', url }, OWN)).json().pipeline.pendingEvents as number;
    const hq0 = (await call({ method: 'GET', url }, ADMIN)).json().pipeline.pendingEvents as number;
    const kobe = (await t.pool.query<{ id: number }>("SELECT id FROM hotels WHERE code = 'TP-KOBE'")).rows[0]!.id;
    await t.pool.query("INSERT INTO outbox (type, payload) VALUES ('reservation.confirmed', $1)", [{ reservationId: 0, hotelId: kobe, amount: 1 }]);
    assert.equal((await call({ method: 'GET', url }, OWN)).json().pipeline.pendingEvents, own0, '他社の未処理が自社の数に入った');
    assert.equal((await call({ method: 'GET', url }, ADMIN)).json().pipeline.pendingEvents, hq0 + 1);
  });
  test('他社の施設にだけ売上・セールを足しても、自社の施設のダッシュボードは変わらない', async () => {
    const url = `/api/admin/dashboard?hotel=TP-TOKYO&from=${addDays(today(), -6)}&to=${addDays(today(), 1)}&stayFrom=${today()}&stayTo=${addDays(today(), 30)}`;
    const own = (await call({ method: 'GET', url }, OWN)).json();
    const kobeUrl = url.replace('TP-TOKYO', 'TP-KOBE');
    const hqKobe = (await call({ method: 'GET', url: kobeUrl }, ADMIN)).json();
    assert.equal((await call({ method: 'GET', url: kobeUrl }, OWN)).statusCode, 404, '他社の施設のダッシュボードが事業者に見えた');
    // 他社（TP-KOBE）にだけ売上とセールを足す（この試験では集計の worker を動かさないので、集計済みの行を直接入れる）
    const kobe = (await t.pool.query<{ id: number }>("SELECT id FROM hotels WHERE code = 'TP-KOBE'")).rows[0]!.id;
    await t.pool.query(
      `INSERT INTO daily_sales (hotel_id, sales_date, gross, bookings) VALUES ($1, $2, 12345, 1)
       ON CONFLICT (hotel_id, sales_date) DO UPDATE SET gross = daily_sales.gross + 12345, bookings = daily_sales.bookings + 1`, [kobe, today()]);
    const kobeRoom = await roomTypeId(t.pool, 'TP-KOBE', 'STD');
    const camp = `T-KOBE-ONE-${Math.random().toString(36).slice(2, 8)}`.toUpperCase();
    // 今をまたぐ期間にする（「1時間後に開始」だと日本時間 23 時以降は翌日のセールになり、今日の一覧から外れる）
    assert.equal((await call({ method: 'POST', url: '/api/admin/campaigns', payload: { code: camp, title: '他社のセール', roomTypeId: kobeRoom, stayDate: addDays(today(), 50),
      price: 5000, quota: 1, startsAt: new Date(Date.now() - 3_600_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() } }, ADMIN)).statusCode, 201);
    const own2 = (await call({ method: 'GET', url }, OWN)).json();
    assert.equal(own2.kpi.netSales, own.kpi.netSales, '他社の売上が自社の施設に入った');
    assert.ok(!own2.campaigns.some((c: { code: string }) => c.code === camp), '他社のセールが自社の施設に入った');
    const hqKobe2 = (await call({ method: 'GET', url: kobeUrl }, ADMIN)).json();
    assert.equal(hqKobe2.kpi.netSales, hqKobe.kpi.netSales + 12345, '本部の TP-KOBE に足した売上が無い');
    assert.ok(hqKobe2.campaigns.some((c: { code: string }) => c.code === camp));
    assert.equal((await call({ method: 'GET', url: '/api/admin/reservations?hotel=TP-KOBE&limit=500' }, OWN)).statusCode, 404);
  });
  test('/api/admin/me：未ログインは 401', async () => {
    assert.equal((await call({ method: 'GET', url: '/api/admin/me' }, null)).statusCode, 401);
  });
  test('お問い合わせ一覧：事業者には自社のホテル宛てだけ。件数も自社だけ。本部は全部', async () => {
    const own = (await call({ method: 'GET', url: '/api/admin/inquiries' }, OWN)).json();
    assert.ok(own.inquiries.length > 0 && own.inquiries.every((i: { hotelCode: string }) => i.hotelCode === 'TP-TOKYO'), JSON.stringify(own.inquiries.map((i: { hotelCode: string }) => i.hotelCode)));
    const hq = (await call({ method: 'GET', url: '/api/admin/inquiries' }, ADMIN)).json();
    const codes = new Set(hq.inquiries.map((i: { hotelCode: string }) => i.hotelCode));
    assert.ok(codes.has('TP-TOKYO') && codes.has('TP-KOBE'));
    assert.ok(own.counts.open + own.counts.closed < hq.counts.open + hq.counts.closed, '事業者の件数が本部と同じ（絞れていない）');
  });
  test('/api/admin/me：事業者は自社の施設だけ（VELTORIA は4施設）、本部は全施設', async () => {
    const own = (await call({ method: 'GET', url: '/api/admin/me' }, OWN)).json();
    assert.equal(own.role, 'partner'); assert.equal(own.operator, 'VELTORIA');
    assert.deepEqual([...own.hotels].sort(), ['TP-GINZA', 'TP-KYOTO', 'TP-TOKYO', 'TP-YOKOHAMA']);
    const hq = (await call({ method: 'GET', url: '/api/admin/me' }, ADMIN)).json();
    assert.equal(hq.role, 'hq'); assert.equal(hq.hotels.length, 24);
  });
  test('施設からの連絡：未ログインは 401・事業者は自社の施設としてだけ送れる（他社の施設は 404）・入力の不足は 400', async () => {
    const msg = (hotel: string, subject = 'ボタンの表示について') => ({ method: 'POST' as const, url: '/api/admin/messages', payload: { hotel, sender: 'フロント 山田', subject, body: `${hotel} からの連絡` } });
    assert.equal((await call(msg('TP-TOKYO'), null)).statusCode, 401);
    assert.equal((await call(msg('TP-KOBE'), OWN)).statusCode, 404, '他社の施設として送れた');
    assert.equal((await call(msg('TP-NOPE'), OWN)).statusCode, 404);
    assert.equal((await call(msg('TP-TOKYO', ''), OWN)).statusCode, 400);
    const own = await call(msg('TP-TOKYO'), OWN);
    assert.equal(own.statusCode, 201, own.body);
    assert.equal(own.json().message.hotelCode, 'TP-TOKYO');
    assert.equal(own.json().message.status, 'open');
    assert.equal((await call(msg('TP-KOBE'), OTHER)).statusCode, 201);
    assert.equal((await call(msg('TP-KOBE'), ADMIN)).statusCode, 201, '本部はどの施設としても書ける');
  });
  test('施設からの連絡：一覧は事業者には自社の施設の分だけ（件数も）、本部は全部。対応済みにするのは本部だけ', async () => {
    const own = (await call({ method: 'GET', url: '/api/admin/messages' }, OWN)).json();
    assert.ok(own.messages.length > 0 && own.messages.every((m: { hotelCode: string }) => m.hotelCode === 'TP-TOKYO'), JSON.stringify(own.messages));
    const hq = (await call({ method: 'GET', url: '/api/admin/messages?status=open' }, ADMIN)).json();
    const codes = new Set(hq.messages.map((m: { hotelCode: string }) => m.hotelCode));
    assert.ok(codes.has('TP-TOKYO') && codes.has('TP-KOBE'));
    assert.ok(own.counts.open < hq.counts.open, '事業者の件数が本部と同じ（絞れていない）');
    const id = own.messages[0].id as number;
    assert.equal((await call({ method: 'PUT', url: `/api/admin/messages/${id}`, payload: { status: 'closed' } }, OWN)).statusCode, 404, '事業者が対応済みにできた');
    assert.equal((await call({ method: 'PUT', url: `/api/admin/messages/${id}`, payload: { status: 'closed', note: '12/10 非表示にしました' } }, null)).statusCode, 401);
    const done = await call({ method: 'PUT', url: `/api/admin/messages/${id}`, payload: { status: 'closed', note: '12/10 非表示にしました' } }, ADMIN);
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().message.status, 'closed');
    assert.ok(done.json().message.closedAt);
    // 施設からも、対応済みになったことと対応メモが見える
    const after = (await call({ method: 'GET', url: '/api/admin/messages?status=closed' }, OWN)).json();
    assert.ok(after.messages.some((m: { id: number; note: string }) => m.id === id && m.note === '12/10 非表示にしました'));
    assert.equal((await call({ method: 'PUT', url: '/api/admin/messages/99999999', payload: { status: 'closed' } }, ADMIN)).statusCode, 404);
    assert.equal((await call({ method: 'PUT', url: `/api/admin/messages/${id}`, payload: { status: 'done' } }, ADMIN)).statusCode, 400);
  });
  test('存在しない ID・コードは、事業者にも本部と同じく 404（他社のものと区別がつかない）', async () => {
    assert.equal((await call({ method: 'POST', url: '/api/admin/reviews/99999999/hide' }, OWN)).statusCode, 404);
    assert.equal((await call({ method: 'GET', url: '/api/admin/reservations?hotel=TP-NOPE' }, OWN)).statusCode, 404);
  });
});

describe('事業者別の管理画面が off（既定）：今と同じ', () => {
  before(async () => {
    t = await setup({ config: { devPartnerTokens: { VELTORIA: OWN } } }); // トークンを渡しても off なら使えない
  });
  after(async () => { await t?.close(); });
  test('事業者のトークンは 401', async () => {
    assert.equal((await call({ method: 'GET', url: '/api/admin/reservations?hotel=TP-TOKYO' }, OWN)).statusCode, 401);
  });
  test('本部は全ホテルを触れる・/me は本部', async () => {
    assert.equal((await call({ method: 'GET', url: '/api/admin/reservations?hotel=TP-KOBE' }, ADMIN)).statusCode, 200);
    const me = (await call({ method: 'GET', url: '/api/admin/me' }, ADMIN)).json();
    assert.equal(me.role, 'hq'); assert.equal(me.partnerPortal, false); assert.equal(me.hotels.length, 24);
  });
});

describe('Cognito のグループから本部・事業者を決める', () => {
  test('staff は本部（partner も付いていても本部）', () => {
    assert.deepEqual(principalFromGroups(['staff']), { role: 'hq' });
    assert.deepEqual(principalFromGroups(['partner', 'staff', 'op-MIORA']), { role: 'hq' });
  });
  test('partner と op- がちょうど1つで事業者', () => {
    assert.deepEqual(principalFromGroups(['partner', 'op-VELTORIA']), { role: 'partner', operator: 'VELTORIA' });
  });
  test('partner だけ・op- が2つ・op- だけ・空は拒否', () => {
    assert.equal(principalFromGroups(['partner']), null);
    assert.equal(principalFromGroups(['partner', 'op-A', 'op-B']), null);
    assert.equal(principalFromGroups(['op-VELTORIA']), null);
    assert.equal(principalFromGroups(undefined), null);
  });
});
