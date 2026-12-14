// 手元の証明用の「チーム環境のまね」（運営専用・配らない）。判定（ops/judge/checks）を AWS なしで流すためだけに使う。
// 本物の代わりにするもの：ALB 直（--port）と入口（--port＋1。CloudFront の Basic 認証・/api/admin＋Bearer は素通り）・Cognito（/__cognito）・API の一部
// （/api/hotels・/api/auth-config・空室・予約の作成〔満室は 409 sold_out〕・お問い合わせの受付・管理の me／予約一覧／取り消し／在庫／ダッシュボード／施設からの連絡／お問い合わせ）・worker（1.5秒遅れで日別の売上へ）・
// 負荷配信（4秒ごとに判定の宿泊日の外へ1件ずつ予約が入る＝数字が動き続ける）。画面は vite build の結果（--dist）をそのまま返す。
// 形は本物（app/api/src/app.ts・admin.ts・messages.ts・feedback.ts）に合わせた。合わせていない所：回数制限・セール・口コミは無い（口コミは空）。
// お問い合わせは配ったままの API と同じく、送信の ID（clientRequestId）を使わず・送り主を正しく入れる（P2 の仕込みは API の判定 ops/test/judge-g2.test.ts で見る）
//   node ops/judge/proof/mock-team.mjs --port 4801 --dist <vite の出力>
//   入口のID・パス・事業者の共通パス・本部のID・パスは環境変数 MOCK_EDGE_USER・MOCK_EDGE_PASS・MOCK_OP_PASS・MOCK_HQ_USER・MOCK_HQ_PASS（表示しない）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', '4801'));
const DIST = path.resolve(arg('--dist', 'dist'));
const E = process.env;
const EDGE = `Basic ${Buffer.from(`${E.MOCK_EDGE_USER}:${E.MOCK_EDGE_PASS}`).toString('base64')}`;

const todayJst = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
const jstDate = (iso) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date(iso));
const addDays = (d, n) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const nightsBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

// ---------- 見本（本物の seed.ts の形を小さく） ----------
const CITY = [['STD', 'スタンダードダブル', 12000, 40], ['TWN', 'デラックスツイン', 15000, 30], ['FAM', 'ファミリールーム', 24000, 15], ['STE', 'スイート', 50000, 5]];
const BIZ = [['SGL', 'シングル', 7000, 60], ['DBL', 'ダブル', 9500, 40], ['TWN', 'ツイン', 11000, 30]];
const HOTELS = [
  ['TP-TOKYO', 'ザ・ヴェルトリア東京ベイ', 'VELTORIA', CITY, 1.0],
  ['TP-GINZA', 'ザ・ヴェルトリア銀座', 'VELTORIA', CITY, 1.5],
  ['TP-KOBE', 'ホテル ミオラ神戸ハーバー', 'MIORA', CITY, 1.0],
  ['TP-SHINJUKU', 'ポッケステイ新宿', 'POCKESTAY', BIZ, 1.25],
  ['TP-NAMBA', 'ポッケステイなんば', 'POCKESTAY', BIZ, 1.05],
  ['TP-NAHA', 'ポッケステイ那覇国際通り', 'POCKESTAY', BIZ, 0.95],
];
let rid = 100;
const hotels = HOTELS.map(([code, name, operator, rooms, f], i) => ({
  id: i + 1, code, name, operator, city: '—',
  roomTypes: rooms.map(([rc, rn, base, n]) => ({ id: ++rid, code: rc, name: rn, capacity: 2, base: Math.round(base * f), rooms: n })),
}));
const rtById = new Map(hotels.flatMap((h) => h.roomTypes.map((r) => [r.id, { ...r, hotel: h }])));
const hotelByCode = new Map(hotels.map((h) => [h.code, h]));

const LAST = '2027-04-01';
const inv = new Map(); // `${rt}|${date}` → { total, booked, price }
function invRow(rtId, d) {
  const k = `${rtId}|${d}`;
  if (!inv.has(k)) {
    const r = rtById.get(rtId);
    const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
    inv.set(k, { total: r.rooms, booked: 0, price: wd === 5 || wd === 6 ? Math.round(r.base * 1.3) : r.base });
  }
  return inv.get(k);
}

// 日別の売上（worker が書く表）。過去20日：施設ごとに抜けのある日を作る（売上の無い日）
const sales = new Map(); // `${hotelId}|${date}` → { gross, refunds, bookings, cancels }
const T0 = todayJst();
for (const h of hotels) {
  for (let i = 20; i >= 1; i--) {
    if ((i + h.id) % 4 === 0) continue;
    const n = 1 + ((i * 7 + h.id * 3) % 5);
    sales.set(`${h.id}|${addDays(T0, -i)}`, { gross: n * h.roomTypes[0].base, refunds: (i % 6 === 0 ? h.roomTypes[0].base : 0), bookings: n, cancels: i % 6 === 0 ? 1 : 0 });
  }
}
const reservations = [];
const pending = []; // worker の待ち行列（1.5秒後に集計）
function event(kind, r) {
  const ev = { kind, hotelId: r.hotelId, amount: r.amount, at: Date.now() };
  pending.push(ev);
  setTimeout(() => {
    const d = todayJst();
    const k = `${ev.hotelId}|${d}`;
    const row = sales.get(k) ?? { gross: 0, refunds: 0, bookings: 0, cancels: 0 };
    if (kind === 'book') { row.gross += ev.amount; row.bookings += 1; } else { row.refunds += ev.amount; row.cancels += 1; }
    sales.set(k, row);
    pending.splice(pending.indexOf(ev), 1);
  }, 1500);
}
function reserve({ roomTypeId, checkIn, checkOut, name, email, guests }) {
  const rt = rtById.get(Number(roomTypeId));
  if (!rt) return { status: 404, body: { error: { code: 'not_found', message: '部屋タイプが見つかりません' } } };
  const nights = nightsBetween(checkIn, checkOut);
  if (!(nights >= 1 && nights <= 14) || checkIn < todayJst() || checkOut > LAST) return { status: 400, body: { error: { code: 'invalid_stay', message: '日程' } } };
  const days = Array.from({ length: nights }, (_, i) => addDays(checkIn, i));
  if (days.some((d) => { const r = invRow(rt.id, d); return r.booked >= r.total; })) return { status: 409, body: { error: { code: 'sold_out', message: '申し訳ありません。満室になりました' } } };
  let amount = 0;
  for (const d of days) { const r = invRow(rt.id, d); r.booked++; amount += r.price; }
  const r = { code: randomBytes(5).toString('hex').toUpperCase(), hotelId: rt.hotel.id, roomTypeId: rt.id, checkIn, checkOut, nights, guests: Number(guests) || 1, name, email, amount, status: 'confirmed', createdAt: new Date().toISOString() };
  reservations.push(r);
  event('book', r);
  return { status: 201, body: { reservation: view(r) } };
}
function cancel(r) {
  if (r.status === 'cancelled') return;
  r.status = 'cancelled';
  for (let i = 0; i < r.nights; i++) invRow(r.roomTypeId, addDays(r.checkIn, i)).booked--;
  event('cancel', r);
}
function view(r) {
  const rt = rtById.get(r.roomTypeId);
  return { code: r.code, hotelCode: rt.hotel.code, hotelName: rt.hotel.name, roomTypeName: rt.name, checkIn: r.checkIn, checkOut: r.checkOut, nights: r.nights, guests: r.guests, guestName: r.name, email: r.email, totalAmount: r.amount, status: r.status, createdAt: r.createdAt };
}
// 負荷配信のまね：判定の宿泊日の外（10〜20日先）に4秒ごとに1件
setInterval(() => {
  const h = hotels[Math.floor(Math.random() * hotels.length)];
  const rt = h.roomTypes[Math.floor(Math.random() * h.roomTypes.length)];
  const ci = addDays(todayJst(), 10 + Math.floor(Math.random() * 10));
  reserve({ roomTypeId: rt.id, checkIn: ci, checkOut: addDays(ci, 1), name: '負荷 太郎', email: 'load@example.com', guests: 1 });
}, 4000).unref();

const messages = [];
let msgId = 0;
const inquiries = [];
let inqId = 0;
// 空室（本物の searchAvailability と同じ形：全泊の最小の空き・合計の料金・定員で絞る・料金の安い順）
function availability(q) {
  const h = hotelByCode.get(q.hotel);
  if (!h) return err(404, 'not_found', 'ホテルが見つかりません');
  const nights = nightsBetween(q.checkIn, q.checkOut);
  if (!(nights >= 1 && nights <= 14) || q.checkIn < todayJst() || q.checkOut > LAST) return err(400, 'invalid_stay', '日程が正しくありません');
  const days = Array.from({ length: nights }, (_, i) => addDays(q.checkIn, i));
  const rooms = h.roomTypes.filter((rt) => rt.capacity >= (Number(q.guests) || 1)).map((rt) => ({
    roomTypeId: rt.id, code: rt.code, name: rt.name, capacity: rt.capacity,
    available: Math.max(0, Math.min(...days.map((d) => invRow(rt.id, d).total - invRow(rt.id, d).booked))),
    totalPrice: days.reduce((a, d) => a + invRow(rt.id, d).price, 0),
  })).sort((a, b) => a.totalPrice - b.totalPrice);
  return { status: 200, body: { hotel: { code: h.code, name: h.name }, nights, rooms } };
}
function postInquiry(b) {
  if (!b?.name || !b?.email || !b?.body || !b?.category) return err(400, 'invalid_input', '入力が足りません');
  let h = null;
  if (b.hotel) { h = hotelByCode.get(b.hotel); if (!h) return err(400, 'invalid_hotel', 'ホテルが正しくありません'); }
  const q = { id: ++inqId, code: `Q-${randomBytes(5).toString('hex').toUpperCase()}`, category: b.category, name: b.name, email: String(b.email).toLowerCase(), reservationCode: b.reservationCode ?? null,
    hotelCode: h?.code ?? null, hotelName: h?.name ?? null, body: b.body, status: 'open', note: null, closedAt: null, createdAt: new Date().toISOString() };
  inquiries.push(q);
  return { status: 201, body: { inquiry: { code: q.code, createdAt: q.createdAt } } };
}

// ---------- 認証 ----------
const tokens = new Map(); // token → { user, role, operator }
function who(user) {
  if (E.MOCK_HQ_USER && user === E.MOCK_HQ_USER) return { role: 'hq', operator: null };
  const op = user.toUpperCase();
  return hotels.some((h) => h.operator === op) ? { role: 'partner', operator: op } : null;
}
function cognito(body) {
  const u = body?.AuthParameters?.USERNAME ?? '', p = body?.AuthParameters?.PASSWORD ?? '';
  const w = who(u);
  const okPass = w && (w.role === 'hq' ? p === E.MOCK_HQ_PASS : p === E.MOCK_OP_PASS);
  if (!okPass) return { status: 400, body: { __type: 'NotAuthorizedException', message: 'Incorrect username or password.' } };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = `${b64({ alg: 'none' })}.${b64({ username: u, n: randomBytes(6).toString('hex') })}.x`;
  tokens.set(token, { user: u, ...w });
  return { status: 200, body: { AuthenticationResult: { AccessToken: token } } };
}
const allowed = (p, h) => p.role === 'hq' || h.operator === p.operator;

// ---------- 管理の API ----------
const err = (status, code, message) => ({ status, body: { error: { code, message } } });
function adminApi(p, method, url, body) {
  const q = Object.fromEntries(url.searchParams);
  const P = url.pathname;
  const hotelOf = (code) => { const h = hotelByCode.get(code); return h && allowed(p, h) ? h : null; };
  if (method === 'GET' && P === '/api/admin/me') {
    return { status: 200, body: { role: p.role, operator: p.operator, partnerPortal: true, hotels: hotels.filter((h) => allowed(p, h)).map((h) => h.code) } };
  }
  if (method === 'GET' && P === '/api/admin/reservations') {
    const h = hotelOf(q.hotel); if (!h) return err(404, 'not_found', 'ホテルが見つかりません');
    const list = reservations.filter((r) => r.hotelId === h.id && (!q.date || (r.checkIn <= q.date && r.checkOut > q.date))).map(view);
    return { status: 200, body: { reservations: list.slice(0, Number(q.limit) || 500) } };
  }
  let m;
  if (method === 'POST' && (m = P.match(/^\/api\/admin\/reservations\/([A-Z0-9]+)\/cancel$/))) {
    const r = reservations.find((x) => x.code === m[1]);
    if (!r || !allowed(p, hotels[r.hotelId - 1])) return err(404, 'not_found', '予約が見つかりません');
    cancel(r);
    return { status: 200, body: { reservation: view(r) } };
  }
  if (P === '/api/admin/inventory') {
    const id = Number(method === 'GET' ? q.roomTypeId : body?.roomTypeId);
    const rt = rtById.get(id);
    if (!rt || !allowed(p, rt.hotel)) return err(404, 'not_found', '部屋タイプが見つかりません');
    if (method === 'GET') {
      const out = [];
      for (let d = q.from; d < q.to && d < LAST; d = addDays(d, 1)) out.push({ date: d, ...invRow(id, d) });
      return { status: 200, body: { inventory: out } };
    }
    if (method === 'PUT') {
      const row = invRow(id, body.date);
      if (body.total !== undefined && body.total < row.booked) return err(409, 'below_booked', '予約済みの室数より少なくはできません');
      if (body.total !== undefined) row.total = body.total;
      if (body.price !== undefined) row.price = body.price;
      return { status: 200, body: { inventory: { date: body.date, ...row } } };
    }
  }
  if (P === '/api/admin/messages') {
    if (method === 'GET') {
      const mine = messages.filter((x) => allowed(p, hotelByCode.get(x.hotelCode)));
      const list = mine.filter((x) => !q.status || x.status === q.status).sort((a, b) => b.id - a.id).slice(0, Number(q.limit) || 50);
      return { status: 200, body: { messages: list, counts: { open: mine.filter((x) => x.status === 'open').length, closed: mine.filter((x) => x.status === 'closed').length } } };
    }
    if (method === 'POST') {
      const h = hotelOf(body?.hotel); if (!h) return err(404, 'not_found', '施設が見つかりません');
      if (!body.sender || !body.subject || !body.body) return err(400, 'invalid', '入力が足りません');
      const msg = { id: ++msgId, hotelCode: h.code, hotelName: h.name, sender: body.sender, subject: body.subject, body: body.body, status: 'open', note: null, closedAt: null, createdAt: new Date().toISOString() };
      messages.push(msg);
      return { status: 201, body: { message: msg } };
    }
  }
  if (method === 'GET' && P === '/api/admin/inquiries') {
    // 本部は全部、事業者は自社の施設あてだけ（施設なしは本部だけ）。新しい順・limit は 50 まで
    const mine = inquiries.filter((x) => p.role === 'hq' || (x.hotelCode && allowed(p, hotelByCode.get(x.hotelCode))));
    const limit = Number(q.limit ?? 20), offset = Number(q.offset ?? 0);
    if (!(limit >= 1 && limit <= 50)) return err(400, 'invalid_limit', 'limit は1〜50です');
    const list = mine.filter((x) => !q.status || x.status === q.status).sort((a, b) => b.id - a.id).slice(offset, offset + limit);
    return { status: 200, body: { inquiries: list, counts: { open: mine.filter((x) => x.status === 'open').length, closed: mine.filter((x) => x.status === 'closed').length } } };
  }
  if (method === 'PUT' && (m = P.match(/^\/api\/admin\/inquiries\/(\d+)$/))) {
    const x = inquiries.find((y) => y.id === Number(m[1]));
    if (!x || !(p.role === 'hq' || (x.hotelCode && allowed(p, hotelByCode.get(x.hotelCode))))) return err(404, 'not_found', 'お問い合わせが見つかりません');
    x.status = body.status; x.closedAt = body.status === 'closed' ? new Date().toISOString() : null;
    return { status: 200, body: { inquiry: { id: x.id, status: x.status, note: x.note, closedAt: x.closedAt } } };
  }
  if (method === 'PUT' && (m = P.match(/^\/api\/admin\/messages\/(\d+)$/))) {
    if (p.role !== 'hq') return err(404, 'not_found', '見つかりません');
    const msg = messages.find((x) => x.id === Number(m[1])); if (!msg) return err(404, 'not_found', '連絡が見つかりません');
    msg.status = body.status; msg.note = body.note ?? msg.note; msg.closedAt = body.status === 'closed' ? new Date().toISOString() : null;
    return { status: 200, body: { message: msg } };
  }
  if (method === 'GET' && P === '/api/admin/dashboard') {
    const h = hotelOf(q.hotel); if (!h) return err(404, 'not_found', 'ホテルが見つかりません');
    const daily = [];
    for (let d = q.from; d < q.to; d = addDays(d, 1)) {
      const r = sales.get(`${h.id}|${d}`);
      if (r) daily.push({ date: d, gross: r.gross, refunds: r.refunds, net: r.gross - r.refunds, bookings: r.bookings, cancels: r.cancels });
    }
    let sold = 0, avail = 0;
    for (const rt of h.roomTypes) for (let d = q.stayFrom; d < q.stayTo; d = addDays(d, 1)) { if (d >= LAST) break; const r = invRow(rt.id, d); sold += r.booked; avail += r.total; }
    const occ = avail ? sold / avail : 0;
    let rev = 0, rn = 0;
    for (const r of reservations) {
      if (r.hotelId !== h.id || r.status === 'cancelled') continue;
      const n = Math.max(0, nightsBetween(r.checkIn < q.stayFrom ? q.stayFrom : r.checkIn, r.checkOut > q.stayTo ? q.stayTo : r.checkOut));
      rev += (r.amount * n) / r.nights; rn += n;
    }
    const made = reservations.filter((r) => r.hotelId === h.id && jstDate(r.createdAt) >= q.from && jstDate(r.createdAt) < q.to);
    const round = (x) => Math.round(x * 1000) / 1000;
    const adr = rn ? Math.round(rev / rn) : 0;
    const mine = pending.filter((e) => e.hotelId === h.id);
    return {
      status: 200,
      body: {
        hotel: { code: h.code, name: h.name },
        range: { from: q.from, to: q.to, stayFrom: q.stayFrom, stayTo: q.stayTo },
        kpi: { netSales: daily.reduce((s, r) => s + r.net, 0), bookings: daily.reduce((s, r) => s + r.bookings, 0), occupancy: round(occ), averageDailyRate: adr, revPar: Math.round(adr * occ), cancelRate: made.length ? round(made.filter((r) => r.status === 'cancelled').length / made.length) : 0 },
        dailySales: daily,
        campaigns: [],
        pipeline: { pendingEvents: mine.length, oldestPendingSeconds: mine.length ? Math.round((Date.now() - mine[0].at) / 1000) : null, lastProcessedAt: null, delayed: false },
      },
    };
  }
  return err(404, 'not_found', '見つかりません');
}

// ---------- サーバー ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png', '.woff2': 'font/woff2' };
function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
const handler = (edge) => async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let raw = '';
  for await (const c of req) raw += c;
  let body;
  try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
  if (url.pathname === '/__cognito' && req.method === 'POST') { const r = cognito(body); return send(res, r.status, r.body); }
  const auth = req.headers.authorization ?? '';
  // 入口：/api/admin に Bearer が付いた要求だけ Basic なしで通す（edge-auth.js と同じ例外）
  const bearer = url.pathname.startsWith('/api/admin/') && auth.startsWith('Bearer ');
  if (edge && !bearer && auth !== EDGE) { res.writeHead(401, { 'www-authenticate': 'Basic realm="team"' }); return res.end('401'); }
  // MOCK_EDGE_WRITE_FAIL=1：画面（入口）からの判定の対象の書き込み（在庫の保存・連絡の送信・お客様の予約・お問い合わせ）だけ 503（環境の不調のまね。API 直の後片付けは通す）
  if (edge && process.env.MOCK_EDGE_WRITE_FAIL === '1' && ((req.method === 'PUT' && url.pathname === '/api/admin/inventory') || (req.method === 'POST' && ['/api/admin/messages', '/api/reservations', '/api/inquiries'].includes(url.pathname)))) {
    return send(res, 503, { error: { code: 'unavailable', message: '一時的に使えません' } });
  }
  if (url.pathname.startsWith('/api/admin/')) {
    const p = tokens.get(auth.slice(7));
    if (!p) return send(res, 401, { error: { code: 'unauthorized', message: 'ログインしてください' } });
    const r = adminApi(p, req.method, url, body);
    return send(res, r.status, r.body);
  }
  if (url.pathname === '/api/auth-config') return send(res, 200, { mode: 'cognito', region: 'ap-northeast-1', clientId: 'mock-client' });
  if (url.pathname === '/api/hotels') return send(res, 200, { hotels: hotels.map((h) => ({ code: h.code, name: h.name, city: h.city, roomTypes: h.roomTypes.map(({ id, code, name, capacity }) => ({ id, code, name, capacity })), rating: null, reviewCount: 0 })) });
  if (url.pathname === '/api/sale') return send(res, 200, { sale: null });
  if (url.pathname === '/api/reservations' && req.method === 'POST') { const r = reserve(body ?? {}); return send(res, r.status, r.body); }
  if (url.pathname === '/api/health') return send(res, 200, { status: 'ok' });
  if (url.pathname === '/api/availability') { const r = availability(Object.fromEntries(url.searchParams)); return send(res, r.status, r.body); }
  if (url.pathname === '/api/campaigns') return send(res, 200, { campaigns: [] });
  if (/^\/api\/hotels\/[A-Z0-9-]+\/reviews$/.test(url.pathname)) return send(res, 200, { reviews: [], stats: { count: 0, scoreSum: 0, cleanliness: 0, location: 0, staff: 0, facilities: 0, comfort: 0, value: 0, dist: [0, 0, 0, 0, 0] } });
  if (url.pathname === '/api/inquiries' && req.method === 'POST') { const r = postInquiry(body); return send(res, r.status, r.body); }
  if (url.pathname.startsWith('/api/')) return send(res, 404, { error: { code: 'not_found', message: '見つかりません' } });
  // 画面（SPA）：ファイルがあれば返し、無ければ index.html
  const f = path.join(DIST, decodeURIComponent(url.pathname));
  if (f.startsWith(DIST) && fs.existsSync(f) && fs.statSync(f).isFile()) return send(res, 200, fs.readFileSync(f), TYPES[path.extname(f)] ?? 'application/octet-stream');
  return send(res, 200, fs.readFileSync(path.join(DIST, 'index.html')), TYPES['.html']);
};
// PORT＝ALB 直のまね（運営の IP から。入口のパスワードなし）・PORT+1＝CloudFront の入口のまね（Basic 認証）。中身（データ）は同じ
http.createServer(handler(false)).listen(PORT, '127.0.0.1', () => {
  http.createServer(handler(true)).listen(PORT + 1, '127.0.0.1', () => console.log(`mock-team http://127.0.0.1:${PORT} ・入口 http://127.0.0.1:${PORT + 1}`));
});
