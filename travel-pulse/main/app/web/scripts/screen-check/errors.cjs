// 空・エラー時の表示を点検する（④）。使い方は README.md
// ブラウザの中で通信をわざと失敗させる（サーバーやデータは変えない）：
//   ・API に届かない（回線切れ）／API が 503 を HTML で返す（API が止まり手前の nginx・ALB が返す形）
//   ・API が壊れたデータを返す（描画中の例外 → ページ全体が真っ白にならないか）
//   ・写真が読み込めない（代わりの絵が出るか）
// 期待：真っ白にならない・英語のブラウザのメッセージ（Failed to fetch）を出さない・どの画面にも案内の文が出る
const { chromium } = require('playwright-core');
const path = require('node:path');
const fs = require('node:fs');

const BASE = 'http://127.0.0.1:8080'; // 手元の Docker 専用
const out = process.argv[2] || 'out';
fs.mkdirSync(out, { recursive: true });
const DAY0 = Math.min(Date.now() + 100 * 86400000, Date.parse('2027-03-20T00:00:00Z'));
const d = (n) => new Date(DAY0 + (n - 100) * 86400000).toISOString().slice(0, 10);
const q = `checkIn=${d(100)}&checkOut=${d(102)}&guests=2`;
const OFFLINE = '通信できませんでした';
const UNAVAILABLE = 'ただいまサービスを利用できません';
const CRASH = '表示できませんでした';
// ブラウザの英語のメッセージ・JavaScript の内部エラー（Cannot read properties of undefined 等）
const ENGLISH = /Failed to fetch|NetworkError|Load failed|undefined|\[object[^\]]*\]|Cannot read|is not a function|is not iterable|TypeError/i;

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const problems = [];
  const newPage = async (mobile = false) => {
    const ctx = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 900 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
    const p = await ctx.newPage();
    p.pageErrors = [];
    p.on('pageerror', (e) => p.pageErrors.push(e.message));
    return p;
  };
  // 画面の状態をまとめて調べる
  const state = (p) => p.evaluate(() => {
    const main = document.querySelector('main') || document.body;
    const alerts = [...document.querySelectorAll('[role=alert], .error')].filter((e) => e.offsetParent !== null).map((e) => e.innerText.trim()).filter(Boolean);
    return { text: main.innerText.trim(), alerts, root: document.getElementById('root')?.innerText.trim().length ?? 0 };
  });
  const shot = (p, name) => p.screenshot({ path: path.join(out, `${name}.png`), fullPage: true });

  // ---- 前準備：予約画面の URL（部屋の id）を通信が正常なうちに取る ----
  let bookUrl = '';
  {
    const p = await newPage();
    await p.goto(`${BASE}/hotels/TP-OKINAWA?${q}`);
    await p.waitForSelector('.room-card:not(.room-card--skeleton)');
    await p.click('.room-card__price button >> nth=0');
    await p.waitForSelector('.steps');
    bookUrl = new URL(p.url()).pathname + new URL(p.url()).search;
    await p.context().close();
  }

  // 失敗のさせ方
  const MODES = {
    offline: { expect: OFFLINE, install: (p) => p.route('**/api/**', (r) => r.abort('internetdisconnected')) },
    down503: { expect: UNAVAILABLE, install: (p) => p.route('**/api/**', (r) => r.fulfill({ status: 503, contentType: 'text/html', body: '<html><body>503 Service Temporarily Unavailable</body></html>' })) },
    // 成功の番号で HTML が返る（ホテルの Wi-Fi のログイン画面・経路の設定ミスで index.html）。以前は {} を正常として渡し英語の内部エラー・管理画面が真っ白
    html200: { expect: UNAVAILABLE, install: (p) => p.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body>Wi-Fi にログインしてください</body></html>' })) },
  };
  // お客様画面：開いてから必要な操作。needsApi=true の画面は案内（role=alert）が出ること
  const CUSTOMER = [
    { name: 'search', go: `/search?${q}`, needsApi: true },
    { name: 'hotel', go: `/hotels/TP-OKINAWA?${q}`, needsApi: true },
    { name: 'book', go: () => bookUrl, needsApi: true },
    { name: 'sale', go: '/sale', needsApi: true },
    { name: 'areas', go: `/areas/kanto?${q}`, needsApi: true },
    { name: 'favorites', go: '/favorites', fav: ['TP-OKINAWA'], needsApi: true },
    { name: 'lookup', go: '/lookup', needsApi: true, act: async (p) => {
      await p.fill('input[placeholder^="例：AB"]', 'ABCDEFGHJK'); await p.fill('input[type=email]', 'x@example.com'); await p.click('form button[type=submit]');
    } },
    { name: 'contact', go: '/contact', needsApi: true, act: async (p) => {
      await p.selectOption('select >> nth=0', { index: 1 }).catch(() => {});
      await p.fill('input[autocomplete=name]', '点検 太郎'); await p.fill('input[type=email]', 'x@example.com');
      await p.fill('textarea', '点検のためのお問い合わせです。'); await p.click('form button[type=submit]');
    } },
    { name: 'top', go: '/', needsApi: false },
  ];
  for (const [mode, m] of Object.entries(MODES)) {
    for (const s of CUSTOMER) {
      const p = await newPage();
      if (s.fav) await p.addInitScript((f) => { try { localStorage.setItem('tp-favorites', JSON.stringify(f)); } catch {} }, s.fav);
      await m.install(p);
      const label = `${mode}/${s.name}`;
      try {
        await p.goto(`${BASE}${typeof s.go === 'function' ? s.go() : s.go}`);
        await p.waitForTimeout(800);
        if (s.act) { await s.act(p); await p.waitForTimeout(800); }
        const st = await state(p);
        if (st.root < 50) problems.push(`${label}: 画面が真っ白`);
        if (ENGLISH.test(st.text)) problems.push(`${label}: 英語・内部の文字が見える（${st.text.match(ENGLISH)[0]}）`);
        if (s.needsApi && !st.alerts.length) problems.push(`${label}: 失敗したのに案内（エラーの文）が出ない`);
        if (s.needsApi && st.alerts.length && !st.alerts.some((a) => a.includes(m.expect) || a.includes('読み込めませんでした'))) problems.push(`${label}: 案内が分かりにくい（「${st.alerts[0].slice(0, 40)}」）`);
        if (st.text.includes(CRASH)) problems.push(`${label}: 通信の失敗で「表示できませんでした」（描画が壊れた）`);
        if (p.pageErrors.length) problems.push(`${label}: 画面のエラー ${p.pageErrors[0]}`);
        await shot(p, `${mode}-${s.name}`);
      } catch (e) {
        problems.push(`${label}: 点検できない（${e.message.split('\n')[0]}）`);
      }
      await p.context().close();
    }
  }

  // ---- 管理画面：ログイン後に API を止める ----
  for (const [mode, m] of Object.entries(MODES)) {
    const p = await newPage();
    await p.goto(`${BASE}/admin`);
    await p.locator('.auth-card input').first().fill(process.env.ADMIN_DEV_TOKEN || '');
    await p.click('.auth-card button');
    await p.waitForSelector('.kpi__value:not(:has(.kpi__skeleton))');
    await m.install(p);
    for (const page of ['dashboard', 'reservations', 'inventory', 'reviews', 'inquiries']) {
      const label = `${mode}/admin-${page}`;
      try {
        await p.goto(`${BASE}/admin/${page}`);
        await p.waitForTimeout(1000);
        const st = await state(p);
        const toast = await p.locator('.toast--error').allInnerTexts();
        const all = [...st.alerts, ...toast];
        if (st.root < 50 || !(await p.locator('.sidebar').count())) problems.push(`${label}: 画面が真っ白（サイドバーが消えた）`);
        if (ENGLISH.test(st.text + toast.join(''))) problems.push(`${label}: 英語・内部の文字が見える（${(st.text + toast.join('')).match(ENGLISH)[0]}）`);
        if (!all.length) problems.push(`${label}: 失敗したのに案内が出ない`);
        else if (!all.some((a) => a.includes(m.expect) || a.includes('読み込めませんでした'))) problems.push(`${label}: 案内が分かりにくい（「${all[0].slice(0, 40)}」）`);
        if (await p.locator('.auth-card').count()) problems.push(`${label}: 通信の失敗でログアウトされた`);
        if (p.pageErrors.length) problems.push(`${label}: 画面のエラー ${p.pageErrors[0]}`);
        await shot(p, `${mode}-admin-${page}`);
      } catch (e) {
        problems.push(`${label}: 点検できない（${e.message.split('\n')[0]}）`);
      }
    }
    await p.context().close();
  }

  // ---- 壊れたデータ：描画中の例外でページ全体が消えないか ----
  // ホテル一覧が配列でない・部屋の情報が欠けている、をそれぞれ返す。受け皿が働けば「表示できませんでした」が出る
  const BROKEN = [
    // 欠けた項目は表示を省くだけで描画は続く（受け皿は出なくてよい）
    { name: 'hotels-partial', url: '**/api/hotels', body: { hotels: [{ code: 'TP-OKINAWA' }] }, go: `/areas/kanto?${q}`, crash: false },
    // 描画中に例外が出る → 受け皿が出ること
    { name: 'availability-null', url: '**/api/availability?**', body: { hotel: null, nights: 2, rooms: [{}] }, go: `/hotels/TP-OKINAWA?${q}`, crash: true },
  ];
  let boundarySeen = false;
  for (const b of BROKEN) {
    const p = await newPage();
    await p.route(b.url, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b.body) }));
    const label = `broken/${b.name}`;
    await p.goto(`${BASE}${b.go}`);
    await p.waitForTimeout(1200);
    const st = await state(p);
    if (st.root < 50) problems.push(`${label}: 壊れたデータで画面が真っ白`);
    if (st.text.includes(CRASH)) boundarySeen = true;
    if (b.crash && !st.text.includes(CRASH)) problems.push(`${label}: 描画が壊れるデータなのに受け皿（表示できませんでした）が出ない`);
    if (ENGLISH.test(st.text)) problems.push(`${label}: 英語・内部の文字が見える（${st.text.match(ENGLISH)[0]}）`);
    if (p.pageErrors.length) problems.push(`${label}: 受け皿の外で画面のエラー ${p.pageErrors[0]}`);
    await shot(p, `broken-${b.name}`); // 受け皿の画面（元に戻す前）
    // 受け皿の画面から、別のページへ移れば元に戻ること
    if (st.text.includes(CRASH)) {
      await p.unroute(b.url);
      // 同じページのまま条件だけ変わる（戻る・進む）でも戻ること
      await p.evaluate((qs) => { history.pushState(null, '', `${location.pathname}?${qs}`); dispatchEvent(new PopStateEvent('popstate')); }, q.replace('guests=2', 'guests=1'));
      await p.waitForTimeout(800);
      if ((await state(p)).text.includes(CRASH)) problems.push(`${label}: 検索条件が変わっても「表示できませんでした」のまま`);
      await p.click('header a[href="/help"], .site-nav a[href="/help"]').catch(() => {});
      await p.waitForTimeout(600);
      if ((await state(p)).text.includes(CRASH)) problems.push(`${label}: 別のページへ移っても「表示できませんでした」のまま`);
    }
    await p.context().close();
  }
  if (!boundarySeen) problems.push('壊れたデータでも受け皿（表示できませんでした）が一度も出なかった：点検のデータが例外を起こしていない可能性');

  // ---- 写真が読めない：代わりの絵 ----
  {
    const p = await newPage(true);
    await p.route(/\.(webp|jpg|jpeg|png)(\?.*)?$/, (r) => r.abort());
    await p.goto(`${BASE}/`);
    await p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 80)); } scrollTo(0, 0); });
    await p.waitForTimeout(800);
    const r = await p.evaluate(() => {
      const imgs = [...document.images].filter((i) => i.offsetParent !== null && i.complete);
      return { total: imgs.length, broken: imgs.filter((i) => i.naturalWidth === 0).length, replaced: imgs.filter((i) => i.dataset.fallback).length };
    });
    if (!r.total) problems.push('images: 写真が1枚も無い（点検の前提が崩れている）');
    if (r.broken) problems.push(`images: 写真が読めないとき壊れた画像の印のまま ${r.broken}/${r.total}枚`);
    if (r.replaced === 0) problems.push('images: 代わりの絵に差し替わっていない');
    await shot(p, 'images-blocked');
    await p.context().close();
  }
  // 写真ビューア：同じ img の src だけが替わる。2枚目・3枚目の失敗も代わりの絵になること
  {
    const p = await newPage();
    await p.route(/\.(webp|jpg|jpeg|png)(\?.*)?$/, (r) => r.abort());
    await p.goto(`${BASE}/hotels/TP-OKINAWA?${q}`);
    await p.click('.gallery__item >> nth=0');
    await p.waitForSelector('.viewer img');
    for (let i = 1; i <= 3; i++) {
      await p.click('.viewer__nav--next'); await p.waitForTimeout(400);
      const r = await p.evaluate(() => { const img = document.querySelector('.viewer img'); return { done: img.complete, w: img.naturalWidth }; });
      if (r.done && r.w === 0) { problems.push(`viewer: 写真ビューアの${i + 1}枚目が壊れた画像の印のまま`); break; }
    }
    await shot(p, 'viewer-blocked');
    await p.context().close();
  }

  await browser.close();
  for (const x of problems) console.log(' -', x);
  console.log(problems.length ? `問題 ${problems.length}件` : '問題なし');
  process.exitCode = problems.length ? 1 : 0;
})();
