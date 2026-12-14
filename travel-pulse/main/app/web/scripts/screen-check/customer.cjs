// お客様画面（②＋段階1）の写真を撮り、崩れと動きを点検する。使い方は README.md
// 実際に1件予約する（ローカルの Docker の DB にだけ入る）
const { chromium } = require('playwright-core');
const { checkHover } = require('./hover.cjs');
const path = require('node:path');
const fs = require('node:fs');

// 手元の Docker 専用。予約を入れたり料金を変えたりするので、AWS など他の宛先では動かさない
// 宛先は 127.0.0.1 のまま、名前だけ tp.test にして開く（下の host-resolver-rules）。127.0.0.1・localhost で開くと
// ブラウザが「安全な画面」（HTTPS 扱い）にし、AWS の HTTP の環境では使えない機能（crypto.randomUUID 等）が動いてしまう。
// 11/30：これで予約画面が AWS でだけ失敗するのを見逃した。AWS と同じ「HTTP の画面」で予約の流れを通す
const BASE = 'http://tp.test:8080';
const LOCAL_ONLY = ['--host-resolver-rules=MAP tp.test 127.0.0.1'];
const API = 'http://127.0.0.1:8080'; // 点検の準備に Node から直接呼ぶ API（ブラウザの名前の読み替えが効かないため。画面の確認ではない）
const out = process.argv[2] || 'out';
fs.mkdirSync(out, { recursive: true });
// 点検に使う宿泊日：負荷試験で埋まっていない先の日付（今日＋100日）。ただし販売期間（2027-03-31 の宿泊まで）を越えない
const DAY0 = Math.min(Date.now() + 100 * 86400000, Date.parse('2027-03-20T00:00:00Z'));
const d = (n) => new Date(DAY0 + (n - 100) * 86400000).toISOString().slice(0, 10);

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true, args: LOCAL_ONLY });
  const problems = [];
  let expectErrors = false; // わざと誤った条件で開く検査の間は、通信エラーを問題として数えない
  async function page(opts = {}) {
    const ctx = await browser.newContext({ viewport: opts.mobile ? { width: 390, height: 844 } : { width: 1366, height: 900 }, colorScheme: opts.dark ? 'dark' : 'light', locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
    const p = await ctx.newPage();
    p.on('console', (m) => { if (m.type() === 'error' && !expectErrors) problems.push(`console: ${m.text()}`); });
    p.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    p.on('response', (r) => { if (r.status() >= 400 && !expectErrors && !r.url().includes('/api/admin')) problems.push(`HTTP ${r.status()} ${r.url()}`); });
    return p;
  }
  const shot = async (p, name, full = true) => {
    await p.waitForLoadState('networkidle').catch(() => {});
    if (full) {
      // 遅延読み込みの写真を出すため、いったん下まで送ってから戻す
      await p.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 80)); } scrollTo(0, 0); });
      await p.waitForLoadState('networkidle').catch(() => {});
    }
    await p.waitForTimeout(500);
    // 表示していない写真・横スクロールの先にあってまだ読み込まない写真（遅延読み込み）は除く
    const blank = await p.evaluate(() => [...document.images].filter((i) => {
      const r = i.getBoundingClientRect();
      return i.offsetParent !== null && r.left < innerWidth && r.right > 0 && (!i.complete || i.naturalWidth === 0);
    }).length);
    if (full && blank) problems.push(`${name}: 読み込まれていない画像 ${blank}件`);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 0) problems.push(`${name}: 横に ${overflow}px はみ出し`);
    const broken = await p.evaluate(() => [...document.images].filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src));
    if (broken.length) problems.push(`${name}: 表示されない画像 ${broken.length}件`);
    await p.screenshot({ path: path.join(out, `${name}.png`), fullPage: full });
  };

  let p = await page();
  await p.goto(`${BASE}/`); await shot(p, '01-top');
  // 「HTTP の画面」で開けているか（安全な画面扱いだと、AWS でだけ動かない機能を見逃す）
  if (await p.evaluate(() => isSecureContext)) problems.push('点検の前提：画面が安全な画面（HTTPS 扱い）で開いている。AWS と同じ HTTP の画面で開く（BASE・LOCAL_ONLY）');
  // トップから検索（負荷試験で埋まっていない先の日付）
  await p.locator('.searchbox input[type=date]').nth(0).fill(d(100));
  await p.locator('.searchbox input[type=date]').nth(1).fill(d(102));
  await p.click('.searchbox__submit');
  await p.waitForSelector('.hotel-card:not(.hotel-card--skeleton)'); await shot(p, '02-results');
  await p.click('.hotel-card__price .btn >> nth=0');
  await p.waitForSelector('.room-card:not(.room-card--skeleton)'); await shot(p, '03-hotel');
  await p.click('.gallery__item--main'); await p.waitForSelector('.viewer'); await shot(p, '04-viewer', false);
  await p.keyboard.press('ArrowRight'); await p.keyboard.press('Escape');
  if (await p.locator('.viewer').count()) problems.push('写真の拡大が Esc で閉じない');
  await p.click('.room-card__price button >> nth=0');
  await p.waitForSelector('.steps'); await shot(p, '05-book-input');
  await p.fill('input[autocomplete=name]', '撮影 太郎');
  await p.fill('input[autocomplete=email]', 'shot@example.com');
  await p.fill('input[autocomplete=tel]', 'abc-defg');
  if (await p.$eval('input[autocomplete=tel]', (e) => e.checkValidity())) problems.push('電話番号に文字を入れても弾かれない');
  await p.fill('input[autocomplete=tel]', '090-0000-0000');
  if (!(await p.$eval('input[autocomplete=tel]', (e) => e.checkValidity()))) problems.push('正しい電話番号が弾かれる');
  await p.click('button[type=submit]');
  await p.waitForSelector('.confirm-list'); await shot(p, '06-book-confirm');
  await p.check('.check input');
  await p.click('text=予約を確定する');
  await p.waitForSelector('.done__code'); await shot(p, '07-book-done');
  const code = (await p.textContent('.done__code strong')).trim();
  await p.click('text=予約の確認・キャンセル >> nth=-1');
  await p.fill('input[placeholder^="例：AB"]', code);
  await p.fill('input[type=email]', 'shot@example.com');
  await p.click('form button[type=submit]');
  await p.waitForSelector('.reservation'); await shot(p, '08-lookup');
  await p.goto(`${BASE}/sale`); await p.waitForSelector('.sale-card'); await shot(p, '09-sale');
  // 「戻る」で前の画面に戻れるか
  await p.goBack(); await p.waitForTimeout(400);
  if (new URL(p.url()).pathname !== '/lookup') problems.push(`「戻る」が効かない: ${p.url()}`);

  p = await page({ mobile: true });
  await p.goto(`${BASE}/`); await shot(p, '10-top-mobile');
  await p.goto(`${BASE}/hotels/TP-OKINAWA?checkIn=${d(100)}&checkOut=${d(101)}&guests=2`);
  await p.waitForSelector('.room-card:not(.room-card--skeleton)'); await shot(p, '11-hotel-mobile');

  p = await page({ dark: true });
  await p.goto(`${BASE}/search?checkIn=${d(100)}&checkOut=${d(101)}&guests=2`);
  await p.waitForSelector('.hotel-card:not(.hotel-card--skeleton)'); await shot(p, '12-results-dark');

  // ---------- 段階1：エリア階層・絞り込み・口コミ・ヘルプ ----------
  p = await page();
  const q = `checkIn=${d(100)}&checkOut=${d(101)}&guests=2`;
  // トップで同じ写真を何度も使わない（人気の行き先・宿のタイプ・評価の高い宿）
  await p.goto(`${BASE}/`); await p.waitForSelector('.dest-card');
  const srcs = await p.$$eval('.place-card img, .kind-card img, .dest-card img', (els) => els.map((e) => e.getAttribute('src')));
  const dup = srcs.filter((s, i) => srcs.indexOf(s) !== i);
  if (dup.length) problems.push(`トップで同じ写真が重複している（${dup.length}枚）`);
  await p.goto(`${BASE}/areas`); await p.waitForSelector('.region'); await shot(p, '13-areas');
  await p.click('.japan-map__link[href="/areas/kanto"]'); await p.waitForSelector('.area-hotel');
  if (new URL(p.url()).pathname !== '/areas/kanto') problems.push('地図の「関東」を押しても関東のページに行かない');
  await p.goto(`${BASE}/areas/tokyo?${q}`); await p.waitForSelector('.area-hotel'); await shot(p, '14-area-tokyo');
  const crumbs = (await p.locator('.crumbs li').allTextContents()).join('›');
  if (!crumbs.includes('関東') || !crumbs.includes('東京')) problems.push(`パンくずに階層が出ない（${crumbs}）`);
  // 敵対的レビュー（11/28）の指摘：地方のページの検索窓に「すべてのエリア」と出ない／北海道・沖縄で同じ名前が並ばない
  await p.goto(`${BASE}/areas/kanto?${q}`); await p.waitForSelector('.searchbox select');
  if ((await p.inputValue('.searchbox select')) !== 'kanto') problems.push('地方（関東）のページで、検索窓の行き先が関東になっていない');
  await p.goto(`${BASE}/areas/hokkaido?${q}`); await p.waitForSelector('.area-hotel');
  const hkChips = await p.locator('.chips--links a').allTextContents();
  if (!hkChips.some((t) => t.startsWith('札幌')) || !hkChips.some((t) => t.startsWith('ニセコ'))) problems.push(`北海道のページに札幌・ニセコが出ない（${hkChips.join('/')}）`);
  await p.goto(`${BASE}/hotels/TP-SAPPORO?${q}`); await p.waitForSelector('.crumbs li');
  const sc = (await p.locator('.crumbs li').allTextContents()).map((t) => t.trim());
  if (sc.some((t, i) => i > 0 && t === sc[i - 1])) problems.push(`パンくずに同じ名前が続く（${sc.join(' › ')}）`);
  // 日付が誤っていて全ホテルの空室を確認できないときは、エラーだけ（「見つかりませんでした」を重ねない）
  expectErrors = true;
  await p.goto(`${BASE}/search?checkIn=2020-01-01&checkOut=2020-01-02&guests=2`); await p.waitForSelector('.error');
  if (!(await p.textContent('.results .error')).startsWith('空室を確認できませんでした') || (await p.locator('.results .empty').count())) problems.push('全件失敗のときの表示が「一部…」「見つかりません」になっている');
  await p.goto(`${BASE}/`); expectErrors = false;
  // エリアで検索したら、そのエリアのホテルだけ
  await p.goto(`${BASE}/search?area=tokyo&${q}`); await p.waitForSelector('.hotel-card:not(.hotel-card--skeleton)');
  const areasShown = await p.locator('.hotel-card__area').allTextContents();
  if (!areasShown.length || areasShown.some((t) => !t.startsWith('東京'))) problems.push(`東京で検索して東京以外が出る（${areasShown.join('/')}）`);
  // 以前の URL（行き先が都道府県名）も読み替える
  await p.goto(`${BASE}/search?area=${encodeURIComponent('東京')}&${q}`); await p.waitForSelector('.results__title');
  if (!(await p.textContent('.results__title')).startsWith('東京')) problems.push('以前の URL（area=東京）が読み替えられない');
  // 種類で絞り込み
  await p.goto(`${BASE}/search?${q}`); await p.waitForSelector('.hotel-card:not(.hotel-card--skeleton)');
  await p.locator('.filters .check', { hasText: '旅館' }).click(); await p.waitForTimeout(200);
  const kindsShown = await p.locator('.hotel-card .kind-tag').allTextContents();
  if (!kindsShown.length || kindsShown.some((t) => t !== '旅館')) problems.push(`「旅館」で絞り込んで旅館以外が出る（${kindsShown.join('/')}）`);
  await shot(p, '15-results-ryokan');
  // ホテル詳細の口コミ
  await p.goto(`${BASE}/hotels/TP-HAKONE?${q}`); await p.waitForSelector('#reviews .review');
  if ((await p.locator('#reviews .review').count()) < 4) problems.push('口コミが4件未満');
  await p.locator('#reviews .chips button').nth(1).click();
  const t1 = await p.locator('#reviews .chips button').nth(1).textContent();
  const typesShown = await p.locator('#reviews .review__head .muted').allTextContents();
  if (typesShown.some((x) => !x.startsWith(t1))) problems.push('口コミを旅行の種類で絞り込めない');
  await shot(p, '16-hotel-hakone');
  // ヘルプの検索・規約などのページ
  await p.goto(`${BASE}/help`); await p.fill('.help-hero__search input', 'キャンセル'); await p.waitForTimeout(150);
  if (!(await p.locator('.faq__item').count())) problems.push('ヘルプで「キャンセル」が見つからない');
  await shot(p, '17-help');
  await p.fill('.help-hero__search input', 'zzzz'); await p.waitForTimeout(150);
  if (!(await p.locator('.empty').count())) problems.push('ヘルプで該当なしのとき案内が出ない');
  for (const path of ['/terms', '/privacy', '/company']) {
    await p.goto(`${BASE}${path}`); await p.waitForSelector('.doc h1');
  }
  // 全ホテルのページ：掲載情報があり、写真が全部表示される（写真の付け忘れ・名前の打ち間違いを見つける）
  const hotels = await (await p.request.get(`${API}/api/hotels`)).json();
  // 大人1名で開く：定員1名の部屋（シングル）も含め、全部屋タイプが並ぶ
  const q1 = `checkIn=${d(100)}&checkOut=${d(101)}&guests=1`;
  for (const h of hotels.hotels) {
    await p.goto(`${BASE}/hotels/${h.code}?${q1}`);
    await p.waitForSelector('.room-card:not(.room-card--skeleton), .empty');
    if (await p.locator('text=ホテルが見つかりません').count()) { problems.push(`${h.code}: 掲載情報がない`); continue; }
    const shownRooms = await p.locator('.room-card:not(.room-card--skeleton)').count();
    if (shownRooms !== h.roomTypes.length) problems.push(`${h.code}: 部屋タイプ ${h.roomTypes.length} 件のうち ${shownRooms} 件しか並ばない`);
    if ((await p.locator('.room-card .room-specs').count()) < shownRooms) problems.push(`${h.code}: 部屋の説明が無い部屋タイプがある`);
    // 写真の拡大表示で、館内と客室の写真を1枚ずつ全部めくって確かめる（ギャラリーの先頭5枚だけでなく）
    await p.click('.gallery__item--main'); await p.waitForSelector('.viewer');
    const total = Number((await p.textContent('.viewer__count')).split('/')[1]);
    let bad = 0;
    for (let i = 0; i < total; i++) {
      const ok = await p.$eval('.viewer img', (img) => (img.complete ? img.naturalWidth > 0 : new Promise((r) => { img.onload = () => r(true); img.onerror = () => r(false); })));
      if (!ok) bad++;
      await p.keyboard.press('ArrowRight');
    }
    await p.keyboard.press('Escape');
    if (bad) problems.push(`${h.code}: 表示されない写真 ${bad}枚（全${total}枚中）`);
    if (total < 4) problems.push(`${h.code}: 写真が ${total} 枚しかない`);
  }

  // ---------- 段階2：口コミの投稿・お問い合わせ・お気に入り ----------
  {
    // 今日泊まる予約を作り、スタッフがチェックイン（口コミはチェックイン済みの予約だけ書ける）
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 33 * 3600e3).toISOString().slice(0, 10);
    const hs = (await (await p.request.get(`${API}/api/hotels`)).json()).hotels;
    const naha = hs.find((h) => h.code === 'TP-NAHA');
    const email = `review${Date.now()}@example.com`;
    let code = '';
    for (const rtp of naha.roomTypes) {
      const r = await p.request.post(`${API}/api/reservations`, { data: { roomTypeId: rtp.id, checkIn: today, checkOut: tomorrow, guests: 1, name: '口コミ 太郎', email, phone: '090-0000-0000' } });
      if (r.status() === 201) { code = (await r.json()).reservation.code; break; }
    }
    if (!code) problems.push('（点検の前提）口コミ用の予約を作れない');
    const ci = await p.request.post(`${API}/api/admin/reservations/${code}/checkin`, { headers: { authorization: `Bearer ${process.env.ADMIN_DEV_TOKEN || ''}` } });
    if (ci.status() !== 200) problems.push(`（点検の前提）チェックインできない（${ci.status()}）`);
    // 予約確認からの導線
    await p.goto(`${BASE}/lookup`); await p.fill('input[placeholder^="例：AB"]', code); await p.fill('input[type=email]', email); await p.click('form button[type=submit]');
    await p.waitForSelector('.reservation');
    if (!(await p.locator('.reservation >> text=口コミを書く').count())) problems.push('チェックイン済みの予約確認に「口コミを書く」が出ない');
    await p.click('.reservation >> text=口コミを書く'); await p.waitForSelector('.review-form');
    if ((await p.inputValue('.review-form input[placeholder^="例：AB"]')) !== code) problems.push('口コミの画面に予約番号が引き継がれない');
    const xss = '<img src=x onerror="window.__xss=1">夜景がきれいでした';
    await p.fill('.review-form input[type=email]', email);
    await p.fill('.review-form input[placeholder^="例：眺め"]', '国際通りの散策に便利');
    await p.locator('.review-form textarea').nth(0).fill(xss);
    await checkHover(p, problems, p.locator('.review-form .chips button', { hasText: '家族' }), '旅行の種類の選択肢');
    await p.locator('.review-form .chips button', { hasText: '出張' }).click();
    await shot(p, '21-review-form');
    await p.click('.review-form button[type=submit]'); await p.waitForSelector('.done');
    await shot(p, '22-review-done', false);
    // ホテルのページに「投稿」の印つきで出る。HTML は文字として表示され、実行されない
    await p.goto(`${BASE}/hotels/TP-NAHA?${q}#reviews`); await p.waitForSelector('.review__new');
    const first = await p.locator('#reviews .review').first().textContent();
    if (!first.includes('国際通りの散策に便利') || !first.includes('<img src=x')) problems.push('投稿した口コミが先頭に文字のまま出ない');
    if (await p.evaluate(() => window.__xss)) problems.push('口コミの HTML が実行された（XSS）');
    await shot(p, '23-hotel-posted-review');
    // 同じ予約から2件目は断られる（理由を表示）
    await p.goto(`${BASE}/reviews/new?code=${code}`); await p.fill('.review-form input[type=email]', email);
    await p.fill('.review-form input[placeholder^="例：眺め"]', '2回目'); await p.locator('.review-form textarea').nth(0).fill('2回目');
    expectErrors = true; // 409 はわざと起こすので問題として数えない
    await p.click('.review-form button[type=submit]'); await p.waitForSelector('.review-form .error');
    expectErrors = false;
    if (!(await p.textContent('.review-form .error')).includes('投稿済み')) problems.push('2件目の口コミで「投稿済み」と出ない');
    // お問い合わせ → 受付番号
    await p.goto(`${BASE}/contact?hotel=TP-NAHA`); await p.waitForSelector('form');
    await p.fill('input[autocomplete=name]', '問合 花子'); await p.fill('input[autocomplete=email]', 'contact@example.com');
    await p.locator('form textarea').fill('チェックインの前に荷物を預けられますか？');
    await shot(p, '24-contact');
    await p.click('form button[type=submit]'); await p.waitForSelector('.done__code');
    if (!/^Q-[A-Z2-9]{10}$/.test((await p.textContent('.done__code strong')).trim())) problems.push('お問い合わせの受付番号が正しく出ない');
    // お気に入り：ハート → ヘッダーの件数 → 一覧 → 外す
    await p.goto(`${BASE}/search?${q}`); await p.waitForSelector('.hotel-card .fav-btn');
    const favName = (await p.locator('.hotel-card__name a').first().textContent()).trim();
    await checkHover(p, problems, p.locator('.hotel-card .fav-btn').first(), 'お気に入りのハート', 3);
    await p.locator('.hotel-card .fav-btn').first().click();
    if ((await p.textContent('.site-nav__count')).trim() !== '1') problems.push('お気に入りの件数がヘッダーに出ない');
    await p.goto(`${BASE}/favorites`); await p.waitForSelector('.area-hotel');
    if (!(await p.textContent('.area-hotel__name')).includes(favName)) problems.push('お気に入りの一覧に追加したホテルが出ない');
    await shot(p, '25-favorites');
    await p.locator('.fav-wrap__btn').first().click(); await p.waitForSelector('.empty');
    if (await p.locator('.site-nav__count').count()) problems.push('お気に入りを外しても件数が残る');
  }

  // スマホ：絞り込みは下から出るパネル
  p = await page({ mobile: true });
  await p.goto(`${BASE}/search?${q}`); await p.waitForSelector('.hotel-card:not(.hotel-card--skeleton)');
  if (await p.locator('.filters').isVisible()) problems.push('スマホで絞り込みが最初から開いている');
  await p.click('.filters-toggle'); await shot(p, '18-filters-mobile', false);
  await p.click('.filters__done');
  if (await p.locator('.filters').isVisible()) problems.push('スマホの絞り込みを閉じられない');
  await p.click('.filters-toggle'); await p.keyboard.press('Escape'); await p.waitForTimeout(150);
  if (await p.locator('.filters').isVisible()) problems.push('スマホの絞り込みが Esc で閉じない');
  await p.goto(`${BASE}/areas`); await p.waitForSelector('.region'); await shot(p, '19-areas-mobile');
  p = await page({ dark: true });
  await p.goto(`${BASE}/hotels/TP-ISHIGAKI?${q}`); await p.waitForSelector('#reviews .review'); await shot(p, '20-hotel-dark');

  await browser.close();
  console.log(problems.length ? `問題 ${problems.length} 件:\n- ${problems.join('\n- ')}` : '問題なし');
  process.exitCode = problems.length ? 1 : 0; // 問題があれば失敗で終わる（出力を目で見なくても分かるように）
})().catch((e) => { console.error(e); process.exit(1); });
