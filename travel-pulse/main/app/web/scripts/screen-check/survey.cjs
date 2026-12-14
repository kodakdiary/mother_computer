// 全画面を「PC・スマホ」×「明るい・ダーク」の4通りで撮り、見た目の問題を自動で数える（④仕上げの棚卸し）。使い方は README.md
// 見るだけでデータは変えない（予約は確認画面の手前まで。管理画面は開くだけ）。
// 見ていること：横のはみ出し／文字と背景のコントラスト／指で押せる大きさ（スマホ）／小さすぎる文字／ダークで白く光る固定色の箱
const { chromium } = require('playwright-core');
const path = require('node:path');
const fs = require('node:fs');

// 手元の Docker 専用（AWS など他の宛先では動かさない）
const BASE = 'http://127.0.0.1:8080';
const out = process.argv[2] || 'out';
const only = process.argv[3] || ''; // 名前の一部で絞る（例: "inbox"）。直しながら一部だけ見直すとき用
fs.mkdirSync(out, { recursive: true });
const DAY0 = Math.min(Date.now() + 100 * 86400000, Date.parse('2027-03-20T00:00:00Z'));
const d = (n) => new Date(DAY0 + (n - 100) * 86400000).toISOString().slice(0, 10);
const q = `checkIn=${d(100)}&checkOut=${d(102)}&guests=2`;

// 基準：WCAG 2.2 AA（文字 4.5・大きい文字 3）、押せる大きさ 24px（2.5.8）。文字は日本語なので 12px 未満を問題とする
const MIN_TAP = 24;
const MIN_FONT = 12;

// 画面の一覧。go は URL、prep はそのあと必要な操作（クリック等）
const CUSTOMER = [
  { name: 'top', go: '/' },
  { name: 'results', go: `/search?${q}`, wait: '.hotel-card:not(.hotel-card--skeleton)' },
  { name: 'hotel', go: `/hotels/TP-OKINAWA?${q}`, wait: '.room-card:not(.room-card--skeleton)' },
  { name: 'hotel-unknown', go: `/hotels/TP-NOPE?${q}`, expectErrors: true },
  { name: 'areas', go: `/areas?${q}`, wait: '.japan-map' },
  { name: 'area-kanto', go: `/areas/kanto?${q}`, wait: '.area-hotel' },
  { name: 'book-input', go: `/hotels/TP-OKINAWA?${q}`, wait: '.room-card:not(.room-card--skeleton)',
    prep: async (p) => { await p.click('.room-card__price button >> nth=0'); await p.waitForSelector('.steps'); } },
  { name: 'book-confirm', go: `/hotels/TP-OKINAWA?${q}`, wait: '.room-card:not(.room-card--skeleton)',
    prep: async (p) => {
      await p.click('.room-card__price button >> nth=0'); await p.waitForSelector('.steps');
      await p.fill('input[autocomplete=name]', '点検 太郎'); await p.fill('input[autocomplete=email]', 'survey@example.com');
      await p.fill('input[autocomplete=tel]', '090-0000-0000'); await p.click('button[type=submit]'); await p.waitForSelector('.confirm-list');
    } },
  { name: 'lookup', go: '/lookup' },
  { name: 'sale', go: '/sale', wait: '.sale-card' },
  { name: 'help', go: '/help' },
  { name: 'terms', go: '/terms' },
  { name: 'company', go: '/company' },
  { name: 'contact', go: '/contact' },
  { name: 'review-new', go: '/reviews/new' },
  { name: 'favorites-empty', go: '/favorites' },
  { name: 'favorites', go: '/favorites', fav: ['TP-OKINAWA', 'TP-SAPPORO', 'TP-HAKONE'], wait: '.hotel-card, .area-hotel, article' },
  { name: 'not-found', go: '/no-such-page' },
];
const ADMIN = [
  { name: 'admin-dashboard', go: '/admin/dashboard', wait: '.kpi__value:not(:has(.kpi__skeleton))' },
  { name: 'admin-reservations', go: '/admin/reservations', wait: 'table tbody tr' },
  { name: 'admin-reservation-detail', go: '/admin/reservations', wait: 'table tbody tr',
    prep: async (p) => { await p.locator('table tbody tr').first().click(); await p.waitForTimeout(400); }, detail: '[role=dialog], .drawer' },
  { name: 'admin-inventory', go: '/admin/inventory', wait: '.cal, table, .calendar' },
  { name: 'admin-bulk', go: '/admin/inventory', wait: '.cal, table, .calendar',
    prep: async (p) => { await p.getByRole('button', { name: 'まとめて変更' }).click(); await p.waitForTimeout(400); } },
  { name: 'admin-reviews', go: '/admin/reviews' },
  { name: 'admin-inbox', go: '/admin/inquiries' },
  { name: 'admin-inbox-detail', go: '/admin/inquiries', wait: '.inbox__item',
    prep: async (p) => { await p.locator('.inbox__item').first().click(); await p.waitForTimeout(400); }, detail: '.inbox__detail' },
];
const VARIANTS = [
  { key: 'pc', mobile: false, dark: false },
  { key: 'pc-dark', mobile: false, dark: true },
  { key: 'sp', mobile: true, dark: false },
  { key: 'sp-dark', mobile: true, dark: true },
];

// 画面の中で実行する検査。結果は { kind, msg } の配列
function inspect({ mobile, dark, MIN_TAP, MIN_FONT }) {
  const res = [];
  const rgb = (s) => {
    const n = (s.match(/[\d.]+/g) || []).map(Number);
    if (s.startsWith('color(srgb')) return [n[0] * 255, n[1] * 255, n[2] * 255, n.length > 3 ? n[3] : 1];
    return [n[0], n[1], n[2], n.length > 3 ? n[3] : 1];
  };
  const lum = ([r, g, b]) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const mix = (top, a, under) => top.slice(0, 3).map((v, i) => v * a + under[i] * (1 - a));
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && el.closest('[aria-hidden=true], [hidden]') === null;
  };
  const label = (el) => {
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    const t = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 20);
    return `${el.tagName.toLowerCase()}${cls}${t ? `「${t}」` : ''}`;
  };
  // 実際に見えている背景色（半透明は下の色と重ねる）。写真や模様の上なら null（測れない）
  const bgOf = (el) => {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.backgroundImage !== 'none' && !cs.backgroundImage.startsWith('linear-gradient') ) return null;
      if (n.tagName === 'IMG' || n.tagName === 'PICTURE') return null;
      const c = rgb(cs.backgroundColor);
      if (c[3] > 0) { layers.push(c); if (c[3] >= 0.99) break; }
    }
    let base = [255, 255, 255];
    if (!layers.length || layers[layers.length - 1][3] < 0.99) base = rgb(getComputedStyle(document.body).backgroundColor);
    for (let i = layers.length - 1; i >= 0; i--) base = mix(layers[i], layers[i][3], base);
    return base;
  };
  // 文字の上に写真が重なる（ヒーロー画像の上の文字など）場合は測らない
  const overImage = (el) => {
    const r = el.getBoundingClientRect();
    const x = r.left + Math.min(r.width / 2, 8), y = r.top + r.height / 2;
    if (y < 0 || y > innerHeight) return false;
    return document.elementsFromPoint(x, y).some((e) => e.tagName === 'IMG' && !el.contains(e));
  };

  const all = [...document.body.querySelectorAll('*')];
  // 1) 横のはみ出し（スクロールする箱の中は除く）
  const vw = document.documentElement.clientWidth;
  for (const el of all) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.right <= vw + 1 && r.left >= -1) continue;
    let clipped = false;
    for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
      const ox = getComputedStyle(n).overflowX;
      if (ox !== 'visible') { clipped = true; break; }
    }
    if (!clipped && getComputedStyle(el).position !== 'fixed') res.push({ kind: 'はみ出し', msg: `${label(el)} が画面の外へ（右端 ${Math.round(r.right)}px／幅 ${vw}px）` });
  }
  // 2) 文字のコントラストと大きさ
  for (const el of all) {
    const own = [...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim());
    const isField = /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && el.type !== 'checkbox' && el.type !== 'radio' && el.type !== 'hidden';
    if (!own && !isField) continue;
    if (!visible(el) || el.closest('svg')) continue;
    if (el.matches(':disabled') || el.closest('[aria-disabled=true], .sr-only, .visually-hidden')) continue;
    const cs = getComputedStyle(el);
    const size = parseFloat(cs.fontSize);
    if (size < MIN_FONT) res.push({ kind: '小さい文字', msg: `${label(el)} ${size}px` });
    if (overImage(el)) continue;
    const bg = bgOf(el);
    if (!bg) continue;
    let op = 1;
    for (let n = el; n; n = n.parentElement) op *= parseFloat(getComputedStyle(n).opacity);
    const c = rgb(cs.color);
    const fg = mix(c, c[3] * op, bg);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
    const min = large ? 3 : 4.5;
    if (ratio < min) res.push({ kind: 'コントラスト', msg: `${label(el)} ${ratio.toFixed(2)}（基準 ${min}）` });
  }
  // 3) 指で押せる大きさ（スマホのみ）。文中のリンクは WCAG の例外なので除く
  if (mobile) {
    for (const el of document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [role=button], summary')) {
      if (!visible(el) || el.matches(':disabled')) continue;
      if (el.type === 'checkbox' || el.type === 'radio') {
        const lab = el.closest('label');
        if (lab) { const r = lab.getBoundingClientRect(); if (r.height >= MIN_TAP && r.width >= MIN_TAP) continue; }
      }
      if (el.tagName === 'A' && getComputedStyle(el).display === 'inline' && el.parentElement && /^(P|LI|DD|SPAN|TD)$/.test(el.parentElement.tagName)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < MIN_TAP || r.height < MIN_TAP) res.push({ kind: '押しにくい', msg: `${label(el)} ${Math.round(r.width)}×${Math.round(r.height)}px` });
    }
  }
  // 4) ダークで白く光る箱（明るい背景の固定色が切り替わっていない）
  if (dark) {
    // 主ボタン等の色（--brand）は、ダークでは「明るい青に濃い文字」が意図どおりなので除く
    const probe = document.createElement('i'); probe.style.color = 'var(--brand)'; document.body.append(probe);
    const brand = rgb(getComputedStyle(probe).color); probe.remove();
    for (const el of all) {
      if (!visible(el)) continue;
      const c = rgb(getComputedStyle(el).backgroundColor);
      if (c[3] < 0.5) continue;
      if (c.slice(0, 3).every((v, i) => Math.abs(v - brand[i]) < 3)) continue;
      const r = el.getBoundingClientRect();
      if (r.width * r.height < 600) continue;
      if (lum(c) > 0.6) res.push({ kind: 'ダークで白い', msg: `${label(el)} 背景 rgb(${c.slice(0, 3).map(Math.round).join(',')}) ${Math.round(r.width)}×${Math.round(r.height)}` });
    }
  }
  return res;
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const report = []; // { screen, variant, kind, msg }
  const errors = [];
  for (const v of VARIANTS) {
    const ctx = await browser.newContext({ viewport: v.mobile ? { width: 390, height: 844 } : { width: 1366, height: 900 }, colorScheme: v.dark ? 'dark' : 'light', locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
    let expect = false;
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errors.push(`[${v.key}] pageerror: ${e.message}`));
    p.on('response', (r) => { if (r.status() >= 400 && !expect) errors.push(`[${v.key}] HTTP ${r.status()} ${r.url()}`); });
    // 管理画面のログイン（トークンは環境変数から読むだけ）
    let loggedIn = false;
    for (const s of [...CUSTOMER, ...ADMIN]) {
      if (only && !s.name.includes(only)) continue;
      const isAdmin = s.name.startsWith('admin-');
      try {
        if (isAdmin && !loggedIn) {
          await p.goto(`${BASE}/admin`);
          await p.locator('.auth-card input').first().fill(process.env.ADMIN_DEV_TOKEN || '');
          await p.click('.auth-card button');
          await p.waitForSelector('.kpi__value:not(:has(.kpi__skeleton))');
          loggedIn = true;
        }
        expect = !!s.expectErrors;
        await p.evaluate((fav) => { try { localStorage.setItem('tp-favorites', JSON.stringify(fav || [])); } catch {} }, s.fav).catch(() => {});
        await p.goto(`${BASE}${s.go}`);
        if (s.wait) await p.waitForSelector(s.wait, { timeout: 10000 });
        await p.waitForLoadState('networkidle').catch(() => {});
        if (s.prep) await s.prep(p);
        // 一覧を押したら詳細が画面内に見えること（スマホで詳細が一覧の下に回り、押しても反応が無いように見えた）
        let detailHidden = null;
        if (s.detail) {
          detailHidden = await p.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (!el) return '詳細が開かない';
            const r = el.getBoundingClientRect();
            return r.top < innerHeight - 80 && r.bottom > 80 ? null : `一覧を押しても詳細が画面の外（上端 ${Math.round(r.top)}px／画面の高さ ${innerHeight}px）`;
          }, s.detail);
        }
        // 遅延読み込みの写真を出すため、いったん下まで送ってから戻す
        await p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 700) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 60)); } scrollTo(0, 0); });
        await p.waitForTimeout(500);
        const found = await p.evaluate(inspect, { mobile: v.mobile, dark: v.dark, MIN_TAP, MIN_FONT });
        if (detailHidden) found.push({ kind: '詳細が見えない', msg: detailHidden });
        const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        if (overflow > 0) found.push({ kind: 'はみ出し', msg: `ページ全体が横に ${overflow}px はみ出し` });
        for (const f of found) report.push({ screen: s.name, variant: v.key, ...f });
        await p.screenshot({ path: path.join(out, `${s.name}--${v.key}.png`), fullPage: true });
      } catch (e) {
        report.push({ screen: s.name, variant: v.key, kind: '開けない', msg: e.message.split('\n')[0] });
      }
      expect = false;
    }
    await ctx.close();
  }
  await browser.close();

  // 同じ画面・同じ種類・同じ内容は1行にまとめ、どの表示で出たかを並べる
  const key = (r) => `${r.screen}\t${r.kind}\t${r.msg.replace(/\d+(\.\d+)?/g, '#')}`;
  const groups = new Map();
  for (const r of report) {
    const k = key(r);
    if (!groups.has(k)) groups.set(k, { ...r, variants: new Set(), n: 0 });
    const g = groups.get(k); g.variants.add(r.variant); g.n++;
    // 数字を伏せてまとめるので、いちばん悪い値（比・px・寸法の最初の数字が最小のもの）を表示に残す（悪い方が隠れないように）
    const first = (m) => { const x = m.replace(/^[^」]*」/, '').match(/\d+(\.\d+)?/); return x ? Number(x[0]) : Infinity; };
    if (first(r.msg) < first(g.msg)) g.msg = r.msg;
  }
  const rows = [...groups.values()].sort((a, b) => a.screen.localeCompare(b.screen) || a.kind.localeCompare(b.kind));
  const byKind = {};
  for (const g of rows) byKind[g.kind] = (byKind[g.kind] || 0) + 1;
  const lines = ['# 棚卸し結果', '', `画面 ${CUSTOMER.length + ADMIN.length} × 表示 ${VARIANTS.length}。種類別（まとめた後の行数）: ${JSON.stringify(byKind)}`, ''];
  let cur = '';
  for (const g of rows) {
    if (g.screen !== cur) { lines.push('', `## ${g.screen}`); cur = g.screen; }
    lines.push(`- [${g.kind}] ${g.msg}${g.n > 1 ? '（最悪値）' : ''}（${[...g.variants].join(', ')}${g.n > g.variants.size ? `、${g.n}か所` : ''}）`);
  }
  if (errors.length) lines.push('', '## 通信・画面のエラー', ...[...new Set(errors)].map((e) => `- ${e}`));
  fs.writeFileSync(path.join(out, 'report.md'), lines.join('\n') + '\n');
  console.log(`種類別: ${JSON.stringify(byKind)}／エラー ${new Set(errors).size}件 → ${path.join(out, 'report.md')}`);
  process.exitCode = rows.length || errors.length ? 1 : 0;
})();
