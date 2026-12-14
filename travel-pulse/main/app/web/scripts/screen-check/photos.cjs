// 写真の重さと粗さを点検する（⑤）。使い方は README.md。データは変えない
// 端末：スマホ（2倍・3倍密度・横持ち667）・タブレット（幅744・820、2倍）・PC（等倍・2倍）。段組みの変わり目（640／720／900px）の両側を測る。各ページをスクロールして遅延読み込みの写真も読ませ、
//  ・粗い：読んだのが軽い版（元より小さい）なのに、表示に必要な画素（枠の幅×画素密度。枠いっぱいに切り抜く写真は高さで決まる幅）に足りない
//  ・取りすぎ：必要な画素の1.6倍を超え、かつ 800px より大きい版を読んでいる（スマホで元の写真を読む等）
//  ・ページごとに読み込んだ写真の通信量を表にする（report.md）
// 幅は実際に読んだファイル（currentSrc）を開き直して測る。srcset があると img.naturalWidth は表示幅に換算された値になり、
// ファイルの幅ではない（最初の版はこれを使い、スマホで元の写真を読んでも見逃した）。2倍のスマホだけでは3倍の端末の取りすぎを見逃した
// 始めに make-small.cjs --check（軽い版の作り忘れ）も流す。予約確認は API の応答をブラウザの中で差し替えて出す（データは変えない）
const { chromium } = require('playwright-core');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const BASE = 'http://127.0.0.1:8080'; // 手元の Docker 専用
const out = process.argv[2] || 'out';
fs.mkdirSync(out, { recursive: true });
const ORIG = JSON.parse(fs.readFileSync(path.join(__dirname, '../../src/assets/photos/widths.json'), 'utf8')).w; // 元の写真の幅
const DAY0 = Math.min(Date.now() + 100 * 86400000, Date.parse('2027-03-20T00:00:00Z'));
const d = (n) => new Date(DAY0 + (n - 100) * 86400000).toISOString().slice(0, 10);
const q = `checkIn=${d(100)}&checkOut=${d(102)}&guests=2`;
const PAGES = [
  { name: 'top', go: '/' },
  { name: 'search', go: `/search?${q}` },
  { name: 'hotel', go: `/hotels/TP-OKINAWA?${q}` },
  { name: 'areas-kanto', go: `/areas/kanto?${q}` },
  { name: 'sale', go: '/sale' },
  { name: 'favorites', go: '/favorites', fav: ['TP-OKINAWA', 'TP-GINZA', 'TP-HAKONE'] },
  { name: 'book', go: () => bookUrl },
  { name: 'viewer', go: `/hotels/TP-OKINAWA?${q}`, act: (p) => p.click('.gallery__item >> nth=0') },
  { name: 'lookup', go: '/lookup', act: async (p) => {
    await p.route('**/api/reservations/lookup', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reservation: {
      code: 'ABCDEFGHJK', hotelCode: 'TP-OKINAWA', hotelName: '点検用ホテル', roomTypeName: '点検用のお部屋', checkIn: d(100), checkOut: d(102),
      nights: 2, guests: 2, guestName: '点検 太郎', email: 'x@example.com', phone: '0000000000', totalAmount: 50000, status: 'checked_in', campaignCode: null, createdAt: d(90) } }) }));
    await p.fill('input[placeholder^="例：AB"]', 'ABCDEFGHJK'); await p.fill('input[type=email]', 'x@example.com'); await p.click('form button[type=submit]');
    await p.waitForSelector('.reservation__photo');
  } },
];
const DEVICES = {
  phone2x: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  phone3x: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  phoneLand: { viewport: { width: 667, height: 375 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, // 641〜720px（宿カードが2列）
  tabletMini: { viewport: { width: 744, height: 1133 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, // 721〜820px
  tablet: { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  pc: { viewport: { width: 1366, height: 900 } },
  pc2x: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 },
};
let bookUrl = '';

(async () => {
  const problems = [];
  const chk = spawnSync(process.execPath, [path.join(__dirname, '../photos/make-small.cjs'), '--check'], { encoding: 'utf8' });
  if (chk.status !== 0) problems.push(`軽い版の作り忘れ・古い版：\n${chk.stdout.trim()}`);

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  { // 予約画面の URL（部屋の id）を取る
    const p = await browser.newPage();
    await p.goto(`${BASE}/hotels/TP-OKINAWA?${q}`);
    await p.waitForSelector('.room-card:not(.room-card--skeleton)');
    await p.click('.room-card__price button >> nth=0');
    await p.waitForSelector('.steps');
    bookUrl = new URL(p.url()).pathname + new URL(p.url()).search;
    await p.close();
  }
  const rows = [];
  for (const [dev, opt] of Object.entries(DEVICES)) {
    for (const pg of PAGES) {
      const ctx = await browser.newContext({ ...opt, locale: 'ja-JP' });
      const p = await ctx.newPage();
      if (pg.fav) await p.addInitScript((f) => { try { localStorage.setItem('tp-favorites', JSON.stringify(f)); } catch {} }, pg.fav);
      let bytes = 0, count = 0, acted = false;
      const fetchedAfterAct = new Set();
      p.on('response', async (r) => {
        if (r.request().resourceType() !== 'image' || !/\.webp(\?|$)/.test(r.url())) return;
        const b = await r.body().catch(() => null);
        if (b) { bytes += b.length; count++; if (acted) fetchedAfterAct.add(r.url()); }
      });
      await p.goto(`${BASE}${typeof pg.go === 'function' ? pg.go() : pg.go}`);
      await p.waitForTimeout(800);
      if (pg.act) { acted = true; await pg.act(p); await p.waitForTimeout(800); }
      else await p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 500) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); } scrollTo(0, 0); });
      await p.waitForTimeout(1000);
      const { imgs, skipped } = await p.evaluate(async (onlyViewer) => {
        // 横スクロールの奥（画面の横幅の外）にある写真は、遅延読み込みでまだ読まれないので数えない
        const shown = [...document.querySelectorAll(onlyViewer ? '.viewer img' : 'img')].filter((i) => { const r = i.getBoundingClientRect(); return i.offsetParent !== null && r.right > 0 && r.left < innerWidth; });
        const list = shown.filter((i) => i.complete && i.naturalWidth > 0 && !i.dataset.fallback);
        const skipped = shown.length - list.length; // 読めていない・代わりの絵（測れない）
        const real = async (url) => { const t = new Image(); t.src = url; await t.decode().catch(() => {}); return [t.naturalWidth, t.naturalHeight]; };
        return { skipped, imgs: await Promise.all(list.map(async (i) => {
          const [w, h] = await real(i.currentSrc);
          const r = i.getBoundingClientRect();
          // 枠いっぱいに切り抜く写真は、枠の高さに合わせると横に広がる
          const cover = getComputedStyle(i).objectFit === 'cover' && h ? Math.max(r.width, r.height * (w / h)) : r.width;
          return { w, need: Math.round(cover * devicePixelRatio), url: i.currentSrc, cls: i.className || i.parentElement?.className || '' };
        })) };
      }, pg.name === 'viewer');
      if (!imgs.length) problems.push(`${dev}/${pg.name}: 写真が1枚も表示されていない（点検の前提が崩れている）`);
      if (skipped) problems.push(`${dev}/${pg.name}: 表示中なのに読めていない・代わりの絵の写真 ${skipped}枚（測れない）`);
      const orig = (u) => ORIG[(u.match(/\/([a-z0-9-]+?)-[\w-]{8}\.webp/) || [])[1]];
      // ファイル名の形が変わると元の幅が引けず、粗さの判定が黙って全部飛ぶ
      if (imgs.length && !imgs.some((i) => orig(i.url))) problems.push(`${dev}/${pg.name}: 写真のファイル名から元の幅を引けない（点検の前提が崩れている。例 ${imgs[0].url}）`);
      const blurry = imgs.filter((i) => orig(i.url) && i.w < orig(i.url) && i.w < i.need * 0.9);
      // 操作のある画面（写真ビューア）は、前の画面で読み込み済みの写真をブラウザが使い回す（通信は増えない）ので、操作の後に読んだものだけ数える
      const heavy = imgs.filter((i) => i.w > 800 && i.w > i.need * 1.6 && (!pg.act || fetchedAfterAct.has(i.url)));
      if (blurry.length) problems.push(`${dev}/${pg.name}: 軽い版で粗い ${blurry.length}枚（例：ファイル幅${blurry[0].w}px／必要${blurry[0].need}px ${blurry[0].cls}）`);
      if (heavy.length) problems.push(`${dev}/${pg.name}: 大きすぎる写真 ${heavy.length}枚（例：ファイル幅${heavy[0].w}px／必要${heavy[0].need}px ${heavy[0].cls}）`);
      rows.push({ dev, page: pg.name, count, kb: Math.round(bytes / 1024), maxW: Math.max(0, ...imgs.map((i) => i.w)) });
      await p.screenshot({ path: path.join(out, `${dev}-${pg.name}.png`) });
      await ctx.close();
    }
  }
  await browser.close();
  const table = ['| 端末 | ページ | 写真の数 | 通信量(KB) | 最大の幅 |', '|---|---|---|---|---|', ...rows.map((r) => `| ${r.dev} | ${r.page} | ${r.count} | ${r.kb} | ${r.maxW} |`)].join('\n');
  fs.writeFileSync(path.join(out, 'report.md'), table + '\n');
  console.log(table);
  for (const x of problems) console.log(' -', x);
  console.log(problems.length ? `問題 ${problems.length}件` : '問題なし');
  process.exitCode = problems.length ? 1 : 0;
})();
