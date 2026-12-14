// AWS に載せたアプリを画面で確かめる（イメージを置き換えたら流す）。使い方は README.md の「AWS」
// お客様11画面×（スマホ3倍・PC）・予約→予約確認を画面で通す・管理画面に Cognito でログインして5画面。データは予約が1件増えるだけ
// BASE・ADMIN_USER・ADMIN_PASS は環境変数（表示しない）。11/30：AWS の HTTP の画面でだけ予約できない不具合をこれで見つけた
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');
const BASE = process.env.BASE;
if (!/^https?:\/\/tp-[a-z0-9]+-\d+\.ap-northeast-1\.elb\.amazonaws\.com$/.test(BASE || '')) { console.error('BASE には terraform output url の値（http://tp-…elb.amazonaws.com）を入れる'); process.exit(2); }
if (!process.env.ADMIN_USER || !process.env.ADMIN_PASS) { console.error('ADMIN_USER・ADMIN_PASS（使い捨ての管理ユーザー）を入れる'); process.exit(2); }
const out = process.argv[2] || 'out-aws';
fs.mkdirSync(out, { recursive: true });
const DAY0 = Date.now() + 45 * 86400000;
const d = (n) => new Date(DAY0 + n * 86400000).toISOString().slice(0, 10);
const q = `checkIn=${d(0)}&checkOut=${d(2)}&guests=2`;
// need：中身が出ているか（見出しだけ出て一覧が0件の空ページを OK にしない）
const PAGES = [
  { go: '/', need: '.dest-card' }, { go: `/search?${q}`, need: '.hotel-card:not(.hotel-card--skeleton)' },
  { go: `/hotels/TP-OKINAWA?${q}`, need: '.room-card:not(.room-card--skeleton)' }, { go: '/areas', need: '.region' },
  { go: `/areas/kanto?${q}`, need: '.area-hotel:not(.area-hotel--skeleton)' }, { go: '/sale', need: '.sale-card' },
  { go: '/favorites' }, { go: '/lookup', need: 'form' }, { go: '/help' }, { go: '/contact', need: 'form' }, { go: '/reviews/new', need: 'form' },
];
// 管理画面：ページごとの見出し（ログイン画面・「ページが見つかりません」に戻っても見出しはあるので、名前で照合する）
const ADMIN = { dashboard: '経営ダッシュボード', reservations: '予約一覧', inventory: '在庫・料金', reviews: '口コミ', inquiries: 'お問い合わせ' };
const DEVICES = {
  phone3x: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  pc: { viewport: { width: 1366, height: 900 } },
};
const problems = [];
const rows = [];

function watch(p, tag) {
  const errs = [];
  p.on('pageerror', (e) => errs.push(`例外: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error') errs.push(`console: ${m.text().slice(0, 120)}`); });
  p.on('response', (r) => { if (r.status() >= 500) errs.push(`${r.status()} ${r.url()}`); });
  // 画面を移るときに読み込み途中の通信をブラウザが取り消す（net::ERR_ABORTED）のは失敗ではない
  p.on('requestfailed', (r) => { const t = r.failure()?.errorText || ''; if (!t.includes('ERR_ABORTED')) errs.push(`通信失敗 ${t} ${r.url()}`); });
  let kb = 0;
  p.on('response', async (r) => { if (r.request().resourceType() === 'image') { const b = await r.body().catch(() => null); if (b) kb += b.length / 1024; } });
  // 同じページで画面を移るときは reset（前の画面のエラーを次の画面に数えない）
  return { errs, kb: () => Math.round(kb), reset: () => { errs.length = 0; kb = 0; } };
}
async function inspect(p, need) {
  return p.evaluate((need) => {
    const imgs = [...document.querySelectorAll('img')].filter((i) => { const r = i.getBoundingClientRect(); return i.offsetParent !== null && r.right > 0 && r.left < innerWidth && r.top < document.body.scrollHeight; });
    return {
      h1: document.querySelector('h1')?.textContent?.trim() || '',
      broken: imgs.filter((i) => i.complete && (i.naturalWidth === 0 || i.dataset.fallback)).length,
      pending: imgs.filter((i) => !i.complete).length, // 下まで送って待った後も読み込み途中
      content: need ? document.querySelectorAll(need).length : -1,
      login: !!document.querySelector('.auth-card'),
      imgs: imgs.length,
      overflow: document.documentElement.scrollWidth - innerWidth,
      alerts: [...document.querySelectorAll('[role=alert], .error')].map((e) => e.textContent.trim()).filter(Boolean),
      boundary: /問題が発生|表示できませんでした/.test(document.body.innerText),
    };
  }, need);
}
function judge(tag, w, s, opts = {}) {
  const bad = [];
  if (w.errs.length) bad.push(`エラー ${w.errs.length}件（${w.errs[0]}）`);
  if (s.broken) bad.push(`読めない写真 ${s.broken}枚`);
  if (s.pending) bad.push(`読み込みが終わらない写真 ${s.pending}枚`);
  if (s.content === 0) bad.push('中身が空（一覧・部屋・フォームが0件）');
  if (s.login) bad.push('ログイン画面が出ている');
  if (opts.h1 && s.h1 !== opts.h1) bad.push(`見出しが「${opts.h1}」でない（${s.h1}）`);
  if (s.overflow > 1) bad.push(`横にはみ出し ${s.overflow}px`);
  if (s.boundary) bad.push('エラー画面が出ている');
  if (!s.h1) bad.push('見出しが無い');
  if (s.alerts.length && !opts.allowAlerts) bad.push(`警告表示: ${s.alerts[0]}`);
  for (const b of bad) problems.push(`${tag}: ${b}`);
  rows.push(`| ${tag} | ${s.h1.slice(0, 24)} | ${s.imgs} | ${w.kb()} | ${bad.length ? 'NG' : 'OK'} |`);
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
  for (const [dev, opt] of Object.entries(DEVICES)) {
    for (const { go: pg, need } of PAGES) {
      const ctx = await browser.newContext({ ...opt, locale: 'ja-JP' });
      const p = await ctx.newPage();
      const w = watch(p);
      await p.goto(BASE + pg, { waitUntil: 'networkidle' });
      await p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 100)); } scrollTo(0, 0); });
      await p.waitForTimeout(1200);
      if (pg === '/' && dev === 'pc') console.log(`画面の扱い: ${(await p.evaluate(() => isSecureContext)) ? '安全な画面（HTTPS）' : 'HTTP の画面'}`);
      const name = pg.split('?')[0].replace(/\//g, '_') || '_';
      judge(`${dev} ${pg.split('?')[0]}`, w, await inspect(p, need));
      await p.screenshot({ path: path.join(out, `${dev}${name}.png`), fullPage: false });
      await ctx.close();
    }
  }

  // 予約の流れ（PC）：部屋を選ぶ→入力→確認→確定→予約確認で引ける
  try {
    const ctx = await browser.newContext({ ...DEVICES.pc, locale: 'ja-JP' });
    const p = await ctx.newPage();
    const w = watch(p);
    await p.goto(`${BASE}/hotels/TP-OKINAWA?${q}`);
    await p.waitForSelector('.room-card:not(.room-card--skeleton)');
    await p.click('.room-card__price button >> nth=0');
    await p.waitForSelector('.steps');
    await p.fill('input[autocomplete=name]', '点検 太郎');
    await p.fill('input[type=email]', 'aws-smoke@example.com');
    await p.fill('input[type=tel]', '090-0000-0000');
    await p.click('form button[type=submit]');
    await p.check('label.check input');
    await p.click('text=予約を確定する');
    await p.waitForSelector('.done__code strong', { timeout: 15000 });
    const code = (await p.textContent('.done__code strong')).trim();
    await p.screenshot({ path: path.join(out, 'flow-book-done.png') });
    await p.goto(`${BASE}/lookup`);
    await p.fill('input[placeholder^="例：AB"]', code);
    await p.fill('input[type=email]', 'aws-smoke@example.com');
    await p.click('form button[type=submit]');
    await p.waitForSelector('.reservation__code', { timeout: 15000 });
    const found = (await p.textContent('.reservation__code')).trim();
    await p.screenshot({ path: path.join(out, 'flow-lookup.png') });
    if (found !== code) problems.push(`予約の流れ: 予約番号 ${code} を予約確認で引けない`);
    const s = await inspect(p);
    judge('pc 予約→予約確認', w, s);
    console.log(`予約の流れ: 予約 ${code} → 予約確認で ${found === code ? '見つかった' : '見つからない'}`);
    await ctx.close();
  } catch (e) { problems.push(`予約の流れが途中で止まった: ${e.message.split(String.fromCharCode(10))[0]}`); }

  // 管理画面（Cognito でログイン）
  for (const [dev, opt] of Object.entries(DEVICES)) {
    const ctx = await browser.newContext({ ...opt, locale: 'ja-JP' });
    const p = await ctx.newPage();
    const w = watch(p);
    await p.goto(`${BASE}/admin`);
    await p.fill('input[autocomplete=username]', process.env.ADMIN_USER);
    await p.fill('input[autocomplete=current-password]', process.env.ADMIN_PASS);
    await p.click('button[type=submit]');
    // ログインしても URL は /admin のまま（ダッシュボードが出る）。ログインの枠が消えたかで判断する
    const ok = await p.waitForSelector('.auth-card', { state: 'detached', timeout: 15000 }).then(() => true, () => false);
    if (!ok) { problems.push(`${dev} 管理画面: ログインできない（${(await inspect(p)).alerts.join(' / ')}）`); await ctx.close(); continue; }
    await p.waitForLoadState('networkidle');
    judge(`${dev} ログイン直後`, w, await inspect(p), { h1: ADMIN.dashboard });
    for (const [pg, h1] of Object.entries(ADMIN)) {
      w.reset();
      await p.goto(`${BASE}/admin/${pg}`, { waitUntil: 'networkidle' });
      await p.waitForTimeout(1000);
      judge(`${dev} /admin/${pg}`, w, await inspect(p), { h1 });
      await p.screenshot({ path: path.join(out, `${dev}_admin_${pg}.png`) });
    }
    await ctx.close();
  }
  } finally { await browser.close(); }
  const table = ['| 端末・画面 | 見出し | 写真 | 写真の通信(KB) | 判定 |', '|---|---|---|---|---|', ...rows].join('\n');
  fs.writeFileSync(path.join(out, 'report.md'), table + '\n' + problems.map((x) => `- ${x}`).join('\n') + '\n');
  console.log(table);
  for (const x of problems) console.log(' -', x);
  console.log(problems.length ? `問題 ${problems.length}件` : '問題なし');
  process.exitCode = problems.length ? 1 : 0;
})().catch((e) => { console.error('台本が止まった:', e.message); process.exitCode = 2; });
