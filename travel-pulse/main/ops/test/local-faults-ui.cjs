// 課題台帳（docs/contest-ledger.md）の「確かめ方＝手元」のうち、画面で見る行を実際に起こして OK/NG を出す。運営専用。
//
// 対象：L-07 L-16 L-17 L-23 L-29（API で起こせる行は local-faults-api.cjs）
// 各行について「起こし方 → 期待する症状 → 結果」を出し、最後に OK / NG / 確かめられず の数を出す。
// OK＝台帳に書いたとおりの症状が起きた（＝弱点が今も残っている）。NG＝台帳の記述と違う動き（直った・台帳が古い・環境が違う）。
// ブラウザの動かし方は app/web/scripts/screen-check/ と同じ（playwright-core＋インストール済みの Edge、依存には入れない）。
//
// ■ 準備（1回だけ。作業用フォルダに playwright-core を入れる。Edge 1.45 以上の時計の機能を使う）
//   npm install --prefix /tmp/screen-check playwright-core
// ■ 起動（人が了承してから。Docker を起動する）
//   cd app && docker compose up -d --build --wait
// ■ 実行（リポジトリの根から。管理画面のトークンは app/.env の ADMIN_DEV_TOKEN を環境変数で渡す。画面にもログにも出さない）
//   NODE_PATH=/tmp/screen-check/node_modules node --env-file=app/.env ops/test/local-faults-ui.cjs [写真の保存先]
//   NODE_PATH=/tmp/screen-check/node_modules node --env-file=app/.env ops/test/local-faults-ui.cjs /tmp/faults-ui --only=L-07,L-29
//   （PowerShell なら  $env:NODE_PATH='C:\tmp\screen-check\node_modules'; node --env-file=app/.env ops/test/local-faults-ui.cjs C:\tmp\faults-ui ）
// ■ 終了コード：0＝全部 OK／1＝NG か確かめられずがある／2＝使い方・前提の誤り
// ■ 所要時間の目安：2〜3分（L-29 は自動更新を1回待つので15秒ほどかかる）
// ■ 宛先：手元の画面（http://127.0.0.1:8080）に固定。予約や料金を本当に変えるので AWS などには向けない。
//
// ■ データ
//   ・L-07：タイムセールを2つ作る（受付は最長8分で終わり、お客様の一覧から消える。DB には残る）。受付中のほうで1件予約し、最後に取消
//   ・L-16：先の日に1件予約し、その日の料金を+1000円にする → 最後に料金を戻し、予約を取消
//   ・L-23：今日泊の予約を1件作ってチェックインし、口コミ（1点）を投稿 → 最後に口コミを非表示。予約はチェックイン済みのまま残る（API で取り消せない）
//   ・L-17・L-29：データは変えない（ブラウザの中で通信を数える・失敗させるだけ）
//   ・後片付け：手元の DB を初めからにしたいときは `cd app && docker compose down -v`（全データが消える）
'use strict';

const path = require('node:path');
const fs = require('node:fs');

const BASE = 'http://127.0.0.1:8080'; // 手元の Docker 専用
const TOKEN = process.env.ADMIN_DEV_TOKEN || '';
const LAST_NIGHT = '2027-03-31'; // 見本データ（app/api/src/seed.ts の TO の前日）

const args = process.argv.slice(2);
const out = args.find((a) => !a.startsWith('--')) || 'out-faults-ui';
const listArg = (name) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : null;
};
const ONLY = listArg('only');
const SKIP = listArg('skip') ?? [];

let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch {
  console.error('playwright-core が見つからない。`npm install --prefix /tmp/screen-check playwright-core` のあと NODE_PATH=/tmp/screen-check/node_modules を付けて実行する');
  process.exit(2);
}
if (TOKEN.length < 16) {
  console.error('環境変数 ADMIN_DEV_TOKEN が無い（node --env-file=app/.env で渡す）');
  process.exit(2);
}
fs.mkdirSync(out, { recursive: true });

// ---------- 小道具 ----------
const todayJst = (now = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(now);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const TODAY = todayJst();
const far = (k) => {
  const d = addDays(TODAY, 40 + k * 2);
  return d < LAST_NIGHT ? d : addDays(LAST_NIGHT, -(k * 2 + 2));
};
const stamp = Date.now().toString(36).toUpperCase();
const rnd = () => Math.random().toString(36).slice(2, 8);
const qs = (o) => new URLSearchParams(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]))).toString();
const sc = (r) => `${r.status}${r.code && r.code !== 'ok' ? ` ${r.code}` : ''}`;
const digits = (s) => Number(String(s ?? '').replace(/[^\d]/g, '')) || 0;

// 画面と同じ入口（nginx 経由の /api）を呼ぶ。トークンは送るだけで出さない
async function call(method, p, { json, admin = false } = {}) {
  const headers = {};
  if (json !== undefined) headers['content-type'] = 'application/json';
  if (admin) headers.authorization = `Bearer ${TOKEN}`;
  try {
    const res = await fetch(BASE + p, { method, headers, body: json === undefined ? undefined : JSON.stringify(json), signal: AbortSignal.timeout(20_000) });
    const body = await res.json().catch(() => null);
    return { status: res.status, body, code: res.ok ? 'ok' : body?.error?.code ?? `http_${res.status}` };
  } catch (e) {
    return { status: 0, body: null, code: `通信失敗:${e.name}` };
  }
}

const cleanup = { reservations: [], prices: [], reviews: [] };
let hotels = [];
async function findRoom(checkIn, checkOut, need, onlyHotel) {
  for (const h of hotels) {
    if (onlyHotel && h.code !== onlyHotel) continue;
    const r = await call('GET', `/api/availability?${qs({ hotel: h.code, checkIn, checkOut, guests: 1 })}`);
    for (const room of r.body?.rooms ?? []) if (room.available >= need) return { hotel: h.code, roomTypeId: room.roomTypeId, name: room.name };
  }
  return null;
}
async function book(roomTypeId, checkIn, checkOut, { campaignCode, tag = 'x' } = {}) {
  const email = `ops-ui-${tag}-${stamp}-${rnd()}@example.com`.toLowerCase();
  const r = await call('POST', '/api/reservations', { json: { roomTypeId, checkIn, checkOut, guests: 1, name: '運営 再現テスト', email, phone: '090-0000-0000', ...(campaignCode ? { campaignCode } : {}) } });
  if (r.status === 201) cleanup.reservations.push({ code: r.body.reservation.code, checkedIn: false });
  // code はサーバーのエラー名（成功は ok）のまま残す。予約番号は resCode（12/3：予約番号で上書きしてエラー名が消え、L-07 を誤って NG にした）
  return { ...r, email, resCode: r.body?.reservation?.code, amount: r.body?.reservation?.totalAmount };
}
async function getInv(roomTypeId, date) {
  const r = await call('GET', `/api/admin/inventory?${qs({ roomTypeId, from: date, to: addDays(date, 1) })}`, { admin: true });
  return r.status === 200 ? r.body.inventory[0] ?? null : null;
}

// ---------- ブラウザ ----------
let browser;
async function newPage({ clockAt } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  if (clockAt !== undefined) {
    if (!ctx.clock) throw new Error('この playwright-core には時計の機能（clock）が無い。1.45 以上に上げる');
    // Date.now と new Date だけをずらす（タイマーは普通に動く）＝利用者の PC の時計がずれている状態
    await ctx.clock.setFixedTime(new Date(clockAt));
  }
  return ctx.newPage();
}
const shot = (p, name) => p.screenshot({ path: path.join(out, `${name}.png`), fullPage: true }).catch(() => {});
async function adminLogin(p) {
  await p.goto(`${BASE}/admin`);
  await p.locator('.auth-card input').first().fill(TOKEN);
  await p.click('.auth-card button');
}

// ---------- 行ごとの確かめ ----------
const CHECKS = [
  {
    id: 'L-07',
    title: 'タイムセールのカウントダウンは利用者の PC の時計で表示（12/10 から予約の API は期間を見ない＝仕込み sale-button）',
    how: 'セールを2つ作る（A＝5分後に開始、B＝1分前に開始）。ブラウザの時計を「6分進める」「10分遅らせる」「ずらさない」の3通りで /sale を開く。A・B をサーバーへ申し込む',
    expect: '時計を進めると開始前の A が「受付中」で押せる。遅らせると受付中の B が「開始前」で押せない。ずらさなければ A は開始前・B は受付中。サーバーは A・B とも 201（12/10 から reserveCampaignSlot は期間を見ない＝docs/contest-register.md の sale-button。根拠: Sale.tsx の OtherCard の started = startsAt <= Date.now()）',
    async run() {
      const d = far(5);
      const room = await findRoom(d, addDays(d, 1), 2);
      if (!room) return { skip: `${d} に空いている部屋が無い` };
      const now = Date.now();
      const mk = (code, title, startsIn) => call('POST', '/api/admin/campaigns', {
        admin: true,
        json: { code, title, roomTypeId: room.roomTypeId, stayDate: d, price: 5000, quota: 1,
          startsAt: new Date(now + startsIn).toISOString(), endsAt: new Date(now + 8 * 60_000).toISOString() },
      });
      const A = { code: `OPS-CLOCK-A-${stamp}`, title: `運営の再現テスト 時計A ${stamp}` };
      const B = { code: `OPS-CLOCK-B-${stamp}`, title: `運営の再現テスト 時計B ${stamp}` };
      const ca = await mk(A.code, A.title, 5 * 60_000);
      const cb = await mk(B.code, B.title, -60_000);
      if (ca.status !== 201 || cb.status !== 201) return { skip: `セールを作れない（${sc(ca)} / ${sc(cb)}）` };

      const look = async (clockAt, name) => {
        const p = await newPage(clockAt === undefined ? {} : { clockAt });
        await p.goto(`${BASE}/sale`);
        await p.waitForSelector('.sale-card', { timeout: 15_000 });
        const state = async (t) => {
          const card = p.locator('.sale-card', { hasText: t });
          if (!(await card.count())) return { label: '（カードが無い）', enabled: null };
          return { label: (await card.locator('.sale-card__state').textContent()).trim(), enabled: await card.locator('button').isEnabled() };
        };
        const r = { a: await state(A.title), b: await state(B.title) };
        await shot(p, name);
        await p.context().close();
        return r;
      };
      const fwd = await look(now + 6 * 60_000, 'L-07-clock-forward');
      const back = await look(now - 10 * 60_000, 'L-07-clock-back');
      const real = await look(undefined, 'L-07-clock-real');
      const srvA = await book(room.roomTypeId, d, addDays(d, 1), { campaignCode: A.code, tag: 'l07a' });
      const srvB = await book(room.roomTypeId, d, addDays(d, 1), { campaignCode: B.code, tag: 'l07b' });
      const ok = fwd.a.label === '受付中' && fwd.a.enabled === true
        && back.b.label === '開始前' && back.b.enabled === false
        && real.a.label === '開始前' && real.a.enabled === false && real.b.label === '受付中' && real.b.enabled === true
        && srvA.status === 201 && srvB.status === 201;
      const f = (s) => `${s.label}・${s.enabled === null ? '-' : s.enabled ? '押せる' : '押せない'}`;
      return {
        ok,
        detail: `時計+6分: A ${f(fwd.a)}／時計-10分: B ${f(back.b)}／ずらさない: A ${f(real.a)}・B ${f(real.b)}\n`
          + `    サーバー: A へ申し込み ${sc(srvA)}、B へ申し込み ${sc(srvB)}（予約は最後に取消）`,
      };
    },
  },
  {
    id: 'L-16',
    title: '在庫画面の「売上の目安」は予約済み室数×今の料金',
    how: '先の日に1件予約（その時の料金で入る）→ その日の料金を+1000円 → 管理画面の在庫・料金でその日を開き「この日の売上」を読む',
    expect: '表示＝予約済み室数×新しい料金。今の予約は元の料金で入っているのに、表示は1室あたり+1000円で数える（根拠: Inventory.tsx の sales: booked * price と「今の料金で計算」の表示）',
    async run() {
      // 来月の15日（画面は今月で開くので「次の月」を1回押す）
      const nm = new Date(`${TODAY.slice(0, 7)}-01T00:00:00Z`);
      nm.setUTCMonth(nm.getUTCMonth() + 1);
      const d = `${nm.toISOString().slice(0, 7)}-15`;
      if (d > LAST_NIGHT) return { skip: `来月（${d}）は見本データの在庫の範囲外` };
      const room = await findRoom(d, addDays(d, 1), 1);
      if (!room) return { skip: `${d} に空いている部屋が無い` };
      const before = await getInv(room.roomTypeId, d);
      const bk = await book(room.roomTypeId, d, addDays(d, 1), { tag: 'l16' });
      if (bk.status !== 201) return { skip: `予約できない（${sc(bk)}）` };
      cleanup.prices.push({ roomTypeId: room.roomTypeId, date: d, price: before.price });
      const put = await call('PUT', '/api/admin/inventory', { admin: true, json: { roomTypeId: room.roomTypeId, date: d, price: before.price + 1000 } });
      const now = await getInv(room.roomTypeId, d);

      const p = await newPage();
      await adminLogin(p);
      await p.waitForSelector('.sidebar__hotel select');
      await p.selectOption('.sidebar__hotel select', room.hotel);
      await p.click('.sidebar__nav >> text=在庫・料金');
      await p.waitForSelector('.tabs button');
      await p.getByRole('tab', { name: room.name, exact: true }).click();
      await p.click('button[aria-label="次の月"]');
      const cell = p.locator(`.calendar__cell[aria-label^="${d} "]`);
      await cell.waitFor({ timeout: 15_000 });
      await cell.click();
      await p.waitForSelector('.inv-editor form');
      const shownText = await p.locator('.inv-editor dt', { hasText: 'この日の売上' }).locator('xpath=following-sibling::dd[1]').textContent();
      await shot(p, 'L-16-inventory');
      await p.context().close();
      const shown = digits(shownText);
      const expectShown = now.booked * now.price;
      const ok = put.status === 200 && shown === expectShown && bk.amount === before.price;
      return {
        ok,
        detail: `${room.hotel}/${room.name} ${d}：予約の金額 ${bk.amount}円（元の料金 ${before.price}円）→ 料金を ${now.price}円へ（${sc(put)}）\n`
          + `    画面の「この日の売上」${shownText?.trim()}＝予約済み ${now.booked}室×${now.price}円 ${shown === expectShown ? 'と一致' : `と不一致（${expectShown}）`}。今回の予約は元の料金で入っているので、表示はこの1室だけで1000円多い`,
      };
    },
  },
  {
    id: 'L-17',
    title: '検索結果はホテルごとに空室 API を1回ずつ呼ぶ（同時6件まで）',
    how: 'エリアを選ばずに検索結果（/search）を開き、ブラウザが出した /api/availability の数と同時に走った最大数を数える。続けて、3軒分の空室 API をブラウザの中で失敗させて開く（負荷で一部が失敗した状態の模擬）',
    expect: `検索1回で /api/availability がホテルの数（${'{'}hotels{'}'}）だけ呼ばれ、同時は最大6。一部が失敗すると「一部のホテルの空室を確認できませんでした」が出る（根拠: Results.tsx の mapLimit(…, PARALLEL=6, …) でホテルごとに api('/api/availability')）`,
    async run() {
      const d = far(6);
      const url = `${BASE}/search?${qs({ checkIn: d, checkOut: addDays(d, 1), guests: 2 })}`;
      const p = await newPage();
      let n = 0, inflight = 0, maxInflight = 0;
      const isAvail = (r) => r.url().includes('/api/availability');
      p.on('request', (r) => { if (isAvail(r)) { n++; inflight++; maxInflight = Math.max(maxInflight, inflight); } });
      const done = (r) => { if (isAvail(r)) inflight--; };
      p.on('requestfinished', done);
      p.on('requestfailed', done);
      await p.goto(url);
      await p.waitForSelector('.hotel-card:not(.hotel-card--skeleton), .empty, .error', { timeout: 30_000 });
      await p.waitForTimeout(1500); // 残りの応答が届き終わるのを待つ
      await shot(p, 'L-17-search');
      await p.context().close();

      // 模擬：3軒だけ失敗させる（API が 503 を返す形）
      const fail = new Set(hotels.slice(0, 3).map((h) => h.code));
      const p2 = await newPage();
      await p2.route(/\/api\/availability\?/, (route) => {
        const h = new URL(route.request().url()).searchParams.get('hotel');
        if (fail.has(h)) return route.fulfill({ status: 503, contentType: 'text/html', body: '<html><body>503 Service Temporarily Unavailable</body></html>' });
        return route.continue();
      });
      await p2.goto(url);
      await p2.waitForSelector('.hotel-card:not(.hotel-card--skeleton), .empty, .error', { timeout: 30_000 });
      await p2.waitForTimeout(1500);
      const partial = await p2.locator('[role=alert]', { hasText: '一部のホテルの空室を確認できませんでした' }).count();
      await shot(p2, 'L-17-search-partial-fail');
      await p2.context().close();
      const ok = n === hotels.length && maxInflight <= 6 && maxInflight >= 2 && partial > 0;
      return { ok, detail: `検索1回で /api/availability ${n} 回（ホテル ${hotels.length} 軒）、同時に最大 ${maxInflight} 本／3軒を失敗させると「一部のホテルの空室を確認できませんでした」${partial ? 'が出た' : 'が出ない'}` };
    },
  },
  {
    id: 'L-23',
    title: '（12/9 修正済みの確かめ）一覧とホテル詳細の点数・件数がどちらも DB の口コミから出る',
    how: '今日泊の予約→チェックイン→1点の口コミを投稿。その前後で、検索結果のカードとホテル詳細の見出しの点数（評価・件数）を読み比べる',
    expect: '検索結果のカードもホテル詳細も件数が1増える（根拠: Results.tsx は /api/hotels の rating・reviewCount、Hotel.tsx は /api/hotels/:code/reviews の集計。どちらも DB の reviews）。直る前は一覧だけ変わらなかった',
    async run() {
      // 今日空いているホテル（口コミはチェックイン済みの予約しか書けない）
      const room = await findRoom(TODAY, addDays(TODAY, 1), 1);
      if (!room) return { skip: '今日空いている部屋が無い' };
      const H = room.hotel;
      const d = far(7);
      const q = qs({ checkIn: d, checkOut: addDays(d, 1), guests: 1 });
      const read = async (tag) => {
        const p = await newPage();
        await p.goto(`${BASE}/search?${q}`);
        await p.waitForSelector('.hotel-card:not(.hotel-card--skeleton)', { timeout: 30_000 });
        const card = p.locator(`article.hotel-card:has(a[href^="/hotels/${H}?"]) .score`).first();
        const list = (await card.count()) ? await card.getAttribute('aria-label') : null;
        await p.goto(`${BASE}/hotels/${H}?${q}`);
        await p.waitForResponse((r) => r.url().includes(`/api/hotels/${H}/reviews`), { timeout: 15_000 }).catch(() => {});
        await p.waitForTimeout(800);
        const detail = await p.locator('.hotel-head .score').first().getAttribute('aria-label').catch(() => null);
        await shot(p, `L-23-hotel-${tag}`);
        await p.context().close();
        return { list, detail };
      };
      const count = (label) => digits((label ?? '').match(/（([\d,]+)件）/)?.[1]);
      const before = await read('before');
      if (!before.list) return { skip: `検索結果に ${H} のカードが出ない` };
      const bk = await book(room.roomTypeId, TODAY, addDays(TODAY, 1), { tag: 'l23' });
      const ci = bk.status === 201 ? await call('POST', `/api/admin/reservations/${bk.resCode}/checkin`, { admin: true }) : bk;
      if (ci.status !== 200) return { skip: `チェックイン済みの予約を用意できない（${sc(ci)}）` };
      cleanup.reservations.find((r) => r.code === bk.resCode).checkedIn = true;
      const rv = await call('POST', '/api/reviews', { json: { code: bk.resCode, email: bk.email, score: 1,
        scores: { cleanliness: 1, location: 1, staff: 1, facilities: 1, comfort: 1, value: 1 },
        travelerType: 'solo', title: '運営の再現テスト', good: '運営の再現テストの投稿です（後で非表示にします）' } });
      if (rv.status !== 201) return { skip: `口コミを投稿できない（${sc(rv)}）` };
      cleanup.reviews.push(rv.body.review.id);
      const after = await read('after');
      const ok = count(after.list) === count(before.list) + 1 && count(after.detail) === count(before.detail) + 1;
      return { ok, detail: `${H}：検索結果 前「${before.list}」→ 後「${after.list}」／ホテル詳細 前「${before.detail}」→ 後「${after.detail}」` };
    },
  },
  {
    id: 'L-29',
    title: 'ダッシュボードの読み込みに失敗すると「読み込み中…」とスケルトンが残る',
    how: '管理画面にログインしたあと、ブラウザの中で /api/admin/dashboard だけを 503（API が止まった形）にして開き直し、自動更新を1回待つ（約12秒）',
    expect: 'エラーの案内（role=alert）が出るのに、見出しの「読み込み中…」と指標カードの灰色の枠（.kpi__skeleton）が消えない。「再読み込み」ボタンは無い（根拠: Dashboard.tsx は data が無い間 読み込み中…・kpi__skeleton・chart-skeleton を出し、失敗では data が入らない）',
    async run() {
      const p = await newPage();
      await adminLogin(p);
      await p.waitForSelector('.kpi__value:not(:has(.kpi__skeleton))', { timeout: 20_000 });
      await p.route(/\/api\/admin\/dashboard\?/, (r) => r.fulfill({ status: 503, contentType: 'text/html', body: '<html><body>503 Service Temporarily Unavailable</body></html>' }));
      await p.reload();
      if (await p.locator('.auth-card input').count()) { await p.locator('.auth-card input').first().fill(TOKEN); await p.click('.auth-card button'); }
      await p.waitForSelector('[role=alert]', { timeout: 15_000 }).catch(() => {});
      await p.waitForTimeout(12_000);
      // 案内はページの p.error（Dashboard.tsx）だけを数える。共通のお知らせ欄（shared.tsx の role=alert）は数えない
      const r = await p.evaluate(() => ({
        alert: [...document.querySelectorAll('p.error[role=alert]')].filter((e) => e.offsetParent !== null).map((e) => e.innerText.trim()).filter(Boolean).join(' / '),
        loading: document.body.innerText.includes('読み込み中…'),
        kpiSkel: document.querySelectorAll('.kpi__skeleton').length,
        chartSkel: document.querySelectorAll('.chart-skeleton').length,
        reload: [...document.querySelectorAll('button')].some((b) => b.innerText.includes('再読み込み')),
      }));
      await shot(p, 'L-29-dashboard-fail');
      await p.context().close();
      const ok = !!r.alert && r.loading && r.kpiSkel > 0 && !r.reload;
      return { ok, detail: `案内「${r.alert || 'なし'}」／「読み込み中…」${r.loading ? 'あり' : 'なし'}／灰色の枠 指標 ${r.kpiSkel}・グラフ ${r.chartSkel}／再読み込みボタン ${r.reload ? 'あり' : 'なし'}` };
    },
  },
];

// ---------- 後片付け ----------
let cleaned = false;
async function doCleanup() {
  if (cleaned) return;
  cleaned = true;
  console.log('\n==== 後片付け ====');
  for (const p of cleanup.prices) {
    const r = await call('PUT', '/api/admin/inventory', { admin: true, json: { roomTypeId: p.roomTypeId, date: p.date, price: p.price } });
    console.log(`料金を戻す 部屋タイプ ${p.roomTypeId} ${p.date} → ${p.price}円: ${sc(r)}`);
  }
  for (const r of cleanup.reservations.filter((x) => !x.checkedIn)) {
    const c = await call('POST', `/api/admin/reservations/${r.code}/cancel`, { admin: true });
    console.log(`予約 ${r.code} をスタッフ取消: ${sc(c)}`);
  }
  const kept = cleanup.reservations.filter((x) => x.checkedIn).map((x) => x.code);
  if (kept.length) console.log(`チェックイン済みのため残した予約: ${kept.join(', ')}`);
  for (const id of cleanup.reviews) {
    const h = await call('POST', `/api/admin/reviews/${id}/hide`, { admin: true });
    console.log(`口コミ ${id} を非表示: ${sc(h)}`);
  }
}
process.on('SIGINT', () => {
  console.log('\n中断：後片付けをしてから終わる');
  doCleanup().finally(() => process.exit(1));
});

(async () => {
  const health = await call('GET', '/api/health');
  if (health.status !== 200) { console.error(`画面（${BASE}）経由で API に届かない（${sc(health)}）。docker compose が起動しているか確かめる`); process.exit(2); }
  const auth = await call('GET', `/api/admin/reservations?${qs({ hotel: 'TP-TOKYO', limit: 1 })}`, { admin: true });
  if (auth.status !== 200) { console.error(`管理 API に入れない（${sc(auth)}）。ADMIN_DEV_TOKEN が app/.env の値と同じか確かめる`); process.exit(2); }
  hotels = (await call('GET', '/api/hotels')).body?.hotels ?? [];
  if (!hotels.length) { console.error('ホテルの一覧が空'); process.exit(2); }
  for (const c of CHECKS) c.expect = c.expect.replace('{hotels}', `${hotels.length}`);
  console.log(`手元の画面（${BASE}）で課題台帳の手元の行を起こす。今日（日本時間）= ${TODAY}、写真は ${path.resolve(out)}`);

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const results = [];
  try {
    for (const c of CHECKS.filter((x) => (!ONLY || ONLY.includes(x.id)) && !SKIP.includes(x.id))) {
      console.log(`\n[${c.id}] ${c.title}\n  起こし方: ${c.how}\n  期待: ${c.expect}`);
      let res;
      try {
        res = await c.run();
      } catch (e) {
        res = { ok: false, detail: `スクリプトの例外: ${e.message.split('\n')[0]}` };
      }
      const v = res.skip ? '確かめられず' : res.ok ? 'OK' : 'NG';
      console.log(`  結果: ${v} — ${res.skip ?? res.detail}`);
      results.push({ id: c.id, v });
    }
  } finally {
    await browser.close().catch(() => {});
    await doCleanup();
  }
  const n = (v) => results.filter((r) => r.v === v).length;
  console.log('\n==== まとめ ====');
  for (const r of results) console.log(`${r.id}  ${r.v}`);
  console.log(`OK ${n('OK')} / NG ${n('NG')} / 確かめられず ${n('確かめられず')}`);
  process.exit(n('NG') + n('確かめられず') > 0 ? 1 : 0);
})().catch(async (e) => {
  console.error(`止まった: ${e.message}`);
  await browser?.close().catch(() => {});
  await doCleanup().catch(() => {});
  process.exit(2);
});
