// ③管理画面の写真を撮り、崩れと動きを点検する。使い方は README.md
// 管理者トークンは環境変数から読むだけで表示しない。在庫の料金を1日だけ変えて元に戻す（ローカルの DB のみ）
const { chromium } = require('playwright-core');
const { checkHover } = require('./hover.cjs');
const path = require('node:path');
const fs = require('node:fs');

// 手元の Docker 専用。予約を入れたり料金を変えたりするので、AWS など他の宛先では動かさない
const BASE = 'http://127.0.0.1:8080';
const out = process.argv[2] || 'out';
fs.mkdirSync(out, { recursive: true });

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const problems = [];
  let expectErrors = false; // わざと失敗させる操作の間は、通信エラーを問題として数えない
  async function page(opts = {}) {
    const ctx = await browser.newContext({ viewport: opts.mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, colorScheme: opts.dark ? 'dark' : 'light', locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
    const p = await ctx.newPage();
    p.on('console', (m) => { if (m.type() === 'error' && !expectErrors) problems.push(`console: ${m.text()}`); });
    p.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    p.on('response', (r) => { if (r.status() >= 400 && !expectErrors) problems.push(`HTTP ${r.status()} ${r.url()}`); });
    return p;
  }
  // 保存の完了は通知ではなく応答で待つ（前の操作の通知が残っていると、保存前に先へ進んでしまう）
  const saved = (p, part, action) => Promise.all([p.waitForResponse((r) => r.url().includes(part) && r.request().method() !== 'GET'), action()]);
  const shot = async (p, name, full = false) => {
    await p.waitForTimeout(600);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 0) problems.push(`${name}: 横に ${overflow}px はみ出し`);
    await p.screenshot({ path: path.join(out, `${name}.png`), fullPage: full });
  };
  // 見た目の崩れの検査：ロゴが1行か・指標カードに1枚だけ余る段がないか・グラフの文字が読める大きさか
  async function layoutChecks(p, name) {
    const r = await p.evaluate(() => {
      const t = document.querySelector('.sidebar .brand-text');
      const lh = t ? parseFloat(getComputedStyle(t).lineHeight) || 24 : 0;
      const tops = [...document.querySelectorAll('.kpis .kpi')].map((e) => Math.round(e.getBoundingClientRect().top));
      const rows = [...new Set(tops)].map((y) => tops.filter((x) => x === y).length);
      const svg = document.querySelector('.chart svg');
      const scale = svg ? svg.getBoundingClientRect().width / svg.viewBox.baseVal.width : 1;
      const vt = [...document.querySelectorAll('.kpis .kpi')].map((e) => [Math.round(e.getBoundingClientRect().top), Math.round(e.querySelector('.kpi__value').getBoundingClientRect().top)]);
      const misaligned = vt.some(([t, v]) => vt.some(([t2, v2]) => t2 === t && v2 !== v));
      return { misaligned, brandH: t ? t.getBoundingClientRect().height : 0, lh, rows, scale };
    });
    if (r.brandH > r.lh * 1.5) problems.push(`${name}: ロゴが2行に折り返している`);
    if (r.rows.length > 1 && r.rows[r.rows.length - 1] < r.rows[0]) problems.push(`${name}: 指標カードの最後の段が欠けている（${r.rows.join('/')}）`);
    if (r.misaligned) problems.push(`${name}: 同じ段の指標カードで数字の高さがそろっていない`);
    if (12 * r.scale < 10) problems.push(`${name}: グラフの文字が ${(12 * r.scale).toFixed(1)}px と小さすぎる`);
  }
  async function login(p) {
    await p.goto(`${BASE}/admin`);
    await p.locator('.auth-card input').first().fill(process.env.ADMIN_DEV_TOKEN || '');
    await p.click('.auth-card button');
    await p.waitForSelector('.kpi__value:not(:has(.kpi__skeleton))');
  }

  let p = await page();
  await login(p);
  // 濃紺のサイドバーの枠なしボタン（置き場所ごとの色が共通のホバーに上書きされないこと）
  await checkHover(p, problems, p.locator('.sidebar >> text=ログアウト'), 'サイドバーの「ログアウト」');
  await p.waitForSelector('.chart svg'); await layoutChecks(p, '01'); await shot(p, '01-dashboard', true);
  await p.hover('.chart svg g:nth-last-of-type(2)').catch(() => {}); await shot(p, '02-dashboard-hover');

  await p.click('.sidebar__nav >> text=予約一覧');
  await p.waitForSelector('tbody tr.clickable'); await shot(p, '03-reservations');
  const before = await p.locator('tbody tr.clickable').count();
  if (before !== 25) problems.push(`1ページの件数が25件でない: ${before}`);
  await p.click('.pager button[aria-label="次のページ"]'); await p.waitForTimeout(200);
  if ((await p.textContent('.pager__num')).trim().split('/')[0].trim() !== '2') problems.push('ページ送りが効かない');
  await p.click('.th-sort >> text=金額'); await p.waitForTimeout(200);
  const amounts = await p.locator('tbody tr.clickable td.num').allTextContents();
  const nums = amounts.map((t) => Number(t.replace(/[^\d]/g, '')));
  if (nums.some((n, i) => i > 0 && nums[i - 1] < n)) problems.push('金額の並べ替え（高い順）が正しくない');
  await p.fill('.search-field input', '負荷'); await p.waitForTimeout(200);
  // キーボードだけで詳細を開ける（予約番号のボタンで Enter）
  const kbOpen = p.locator('tbody tr.clickable .link-button').first();
  if (await kbOpen.count()) { await kbOpen.focus(); await p.keyboard.press('Enter'); }
  if (!(await p.waitForSelector('.drawer', { timeout: 2000 }).catch(() => null))) {
    problems.push('キーボード（Enter）で予約の詳細が開かない');
    await p.locator('tbody tr.clickable').first().click();
  }
  await p.waitForSelector('.drawer'); await shot(p, '04-reservation-drawer');
  // サーバーの決まりと同じ：宿泊日より前の予約にチェックインのボタンは出さない（押すと 409 になる）
  if ((await p.textContent('.drawer')).includes('チェックインは宿泊日') && (await p.locator('.drawer >> text=チェックインする').count())) problems.push('宿泊日前の予約にチェックインのボタンが出ている');
  // 検索欄で押した Esc（文字を消す操作）では詳細パネルを閉じない
  await p.focus('.search-field input'); await p.keyboard.press('Escape'); await p.waitForTimeout(150);
  await p.fill('.search-field input', '負荷'); await p.waitForTimeout(150);
  if (!(await p.locator('.drawer').count())) {
    problems.push('検索欄の Esc で詳細パネルまで閉じた');
    await p.locator('tbody tr.clickable').first().click(); await p.waitForSelector('.drawer');
  }
  // 取り消せる予約（宿泊日がまだ先）を選ぶ。最初の行が過去の宿泊だと取消ボタンが出ない（12/4：日付が過ぎて点検が止まった）
  if (!(await p.locator('.drawer >> text=予約を取り消す').count())) {
    const rows = p.locator('tbody tr.clickable');
    const n = Math.min(await rows.count(), 30);
    for (let i = 1; i < n && !(await p.locator('.drawer >> text=予約を取り消す').count()); i++) { await rows.nth(i).click(); await p.waitForTimeout(150); }
    if (!(await p.locator('.drawer >> text=予約を取り消す').count())) throw new Error('取り消せる予約が「負荷」の検索結果の先頭30件に無い（手元のデータを確かめる）');
  }
  await p.click('.drawer >> text=予約を取り消す'); await p.waitForSelector('.modal'); await shot(p, '05-confirm-dialog');
  // Tab はダイアログの中だけを回る（後ろの表のボタンへ出ない）
  for (let i = 0; i < 4; i++) await p.keyboard.press('Tab');
  if (!(await p.evaluate(() => !!document.activeElement?.closest('.modal__box')))) problems.push('Tab で確認ダイアログの外へ出られる');
  await p.keyboard.press('Escape'); await p.waitForTimeout(200);
  if (!(await p.locator(".drawer").count())) problems.push("Esc 1回で下の詳細パネルまで閉じた");
  if (await p.locator('.modal').count()) problems.push('確認ダイアログが Esc で閉じない');
  // 詳細を開いたままホテルを替えたら、前のホテルの予約の詳細は閉じる（開いたままだと別ホテルの予約を操作できた）
  if (await p.locator('.drawer').count()) {
    await p.selectOption('.sidebar__hotel select', { index: 1 }); await p.waitForTimeout(400);
    if (await p.locator('.drawer').count()) problems.push('ホテルを替えても前のホテルの予約の詳細が開いたまま');
    await p.selectOption('.sidebar__hotel select', { index: 0 }); await p.waitForTimeout(300);
  } else problems.push('（点検の前提）詳細パネルが開いていない');
  await p.keyboard.press('Escape');

  await p.click('.sidebar__nav >> text=在庫・料金');
  await p.waitForSelector('.calendar__cell:not(:disabled)'); await shot(p, '06-inventory');

  // 素早い切り替えで古い応答に上書きされない：1つ目の部屋タイプの応答だけ1.5秒遅らせ、来月へ送った直後に2つ目へ切り替える
  {
    const hotelCode = await p.inputValue('.sidebar__hotel select');
    const ids = await p.evaluate(async (c) => (await (await fetch('/api/hotels')).json()).hotels.find((h) => h.code === c).roomTypes.map((r) => String(r.id)), hotelCode);
    const got = { [ids[0]]: {}, [ids[1]]: {} };
    const re = /\/api\/admin\/inventory\?/;
    await p.route(re, async (route) => {
      const id = new URL(route.request().url()).searchParams.get('roomTypeId');
      if (id === ids[0]) await new Promise((r) => setTimeout(r, 1500));
      const resp = await route.fetch();
      const body = await resp.json();
      if (got[id]) for (const x of body.inventory) got[id][x.date] = `${x.total - x.booked}/${x.price}`;
      await route.fulfill({ response: resp, json: body });
    });
    await p.click('button[aria-label="次の月"]');   // 1つ目の部屋タイプの来月（遅い）
    await p.click('.tabs button:nth-child(2)');      // すぐ2つ目へ（速い）
    await p.waitForTimeout(2500);                    // 遅い応答も届き終わるまで待つ
    await p.unroute(re);
    const labels = await p.$$eval('.calendar__cell:not(:disabled)', (els) => els.map((e) => e.getAttribute('aria-label')));
    const shownMap = Object.fromEntries(labels.map((l) => { const m = l.match(/^(\S+) 残り(\d+)室 料金(\d+)円/); return m ? [m[1], `${m[2]}/${m[3]}`] : [l, '']; }));
    const dates = Object.keys(got[ids[1]]);
    const differ = dates.some((d) => got[ids[0]][d] !== undefined && got[ids[0]][d] !== got[ids[1]][d]);
    if (!dates.length || !differ) problems.push('（点検の前提）2つの部屋タイプで在庫・料金の違う日が無く、上書きを見分けられない');
    const wrong = dates.filter((d) => shownMap[d] !== got[ids[1]][d]);
    if (wrong.length) problems.push(`部屋タイプを素早く切り替えると、前の部屋タイプの在庫・料金が表示される（${wrong.length}日）`);
    await p.click('.tabs button:nth-child(1)'); await p.click('button[aria-label="前の月"]');
    await p.waitForSelector('.calendar__cell:not(:disabled)');
  }
  // 来月に送って、空いている日の料金を変えて保存 → 元に戻す
  await p.click('button[aria-label="次の月"]');
  await p.waitForSelector('.calendar__cell:not(:disabled) .calendar__price');
  const cell = p.locator('.calendar__cell:not(:disabled)').nth(10);
  await cell.click(); await p.waitForSelector('.inv-editor form');
  const priceInput = p.locator('.inv-editor input').nth(1);
  const orig = await priceInput.inputValue();
  await priceInput.fill(String(Number(orig) + 1000));
  await p.click('.inv-editor >> text=変更を保存'); await p.waitForSelector('.toast'); await shot(p, '07-inventory-edit');
  const shown = await cell.locator('.calendar__price').textContent();
  if (Number(shown.replace(/[^\d]/g, '')) !== Number(orig) + 1000) problems.push(`料金の変更がカレンダーに反映されない（${shown}）`);
  await p.locator('.inv-editor input').nth(1).fill(orig);
  await p.click('.inv-editor >> text=変更を保存'); await p.waitForTimeout(800);
  // 不正な室数・空欄・0円は保存の前に止める（空欄は数値0になり、黙って0円・0室で保存されていた）
  const inputs = p.locator('.inv-editor input');
  const saveBtn = p.locator('.inv-editor button[type=submit]');
  const origTotal = await inputs.nth(0).inputValue();
  for (const [idx, v, what] of [[0, '-1', '室数 -1'], [0, '', '室数の空欄'], [1, '', '料金の空欄'], [1, '0', '料金 0円']]) {
    await inputs.nth(0).fill(origTotal); await inputs.nth(1).fill(orig);
    await inputs.nth(idx).fill(v);
    if (!(await p.locator('.inv-editor .error').count()) || !(await saveBtn.isDisabled())) problems.push(`${what} を入れても保存の前に止まらない`);
  }
  // 1円単位の料金（9,980円など）は保存できる（以前は100円単位でブラウザが止めていた）
  await inputs.nth(0).fill(origTotal); await inputs.nth(1).fill('9980');
  if (!(await inputs.nth(1).evaluate((e) => e.checkValidity())) || (await saveBtn.isDisabled())) problems.push('9,980円のような1円単位の料金が保存できない');
  await inputs.nth(1).fill(orig);

  // ---------- 段階2：口コミの管理・受信箱・まとめて変更 ----------
  {
    const H = { authorization: `Bearer ${process.env.ADMIN_DEV_TOKEN || ''}` };
    let hotelCode = await p.inputValue('.sidebar__hotel select');
    const hs = (await (await p.request.get(`${BASE}/api/hotels`)).json()).hotels;
    // 口コミを1件用意（今日の予約 → チェックイン → 投稿）
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 33 * 3600e3).toISOString().slice(0, 10);
    const email = `adm${Date.now()}@example.com`;
    let code = '';
    // 選択中のホテルが今日満室（手元の負荷試験の予約が残っている等）でも止まらないよう、空いているホテルを順に試す
    const order = [hs.find((h) => h.code === hotelCode), ...hs.filter((h) => h.code !== hotelCode)];
    for (const h of order) {
      for (const rtp of h.roomTypes) {
        const r = await p.request.post(`${BASE}/api/reservations`, { data: { roomTypeId: rtp.id, checkIn: today, checkOut: tomorrow, guests: 1, name: '管理 確認', email, phone: '090-0000-0000' } });
        if (r.status() === 201) { code = (await r.json()).reservation.code; break; }
      }
      if (code) {
        if (h.code !== hotelCode) { hotelCode = h.code; await p.selectOption('.sidebar__hotel select', hotelCode); await p.waitForTimeout(400); }
        break;
      }
    }
    // この先は用意した口コミが前提なので、続けずに理由を出して止める（30秒待って分かりにくく落ちるのを避ける）
    if (!code) {
      if (problems.length) console.log(`中断の前に見つかった問題 ${problems.length} 件:\n- ${problems.join('\n- ')}`); // 中断で消さない
      throw new Error('（点検の前提）口コミ用の予約を作れない：今日どのホテルも満室。中断します');
    }
    const ci = await p.request.post(`${BASE}/api/admin/reservations/${code}/checkin`, { headers: H });
    if (ci.status() !== 200) problems.push(`（点検の前提）チェックインできない（${ci.status()}）`);
    const title = `点検の口コミ ${Date.now() % 100000}`;
    const posted = await p.request.post(`${BASE}/api/reviews`, { data: { code, email, score: 3, scores: { cleanliness: 3, location: 4, staff: 2, facilities: 3, comfort: 3, value: 2 }, travelerType: 'solo', title, good: 'よかった', bad: '接客が残念' } });
    if (posted.status() !== 201) problems.push(`（点検の前提）口コミを用意できない（${posted.status()}）`);
    await p.click('.sidebar__nav >> text=口コミ'); await p.waitForSelector('.admin-review');
    const item = p.locator('.admin-review', { hasText: title });
    if (!(await item.count())) problems.push('投稿した口コミが管理画面に出ない');
    await shot(p, '11-reviews', true);
    // 返信 → お客様の API に出る
    await item.locator('text=返信する').click(); await item.locator('textarea').fill('ご意見ありがとうございます。改善いたします。');
    // 前の操作の通知が残っていることがあるので、通知ではなく保存の応答そのものを待つ
    await Promise.all([p.waitForResponse((r) => r.url().includes('/reply') && r.request().method() === 'PUT'), item.locator('text=返信を保存').click()]);
    // 続けて2回直す（通知が3件続く）→ 成功の通知は2件までしか重ならない（積み上がると入力欄や保存ボタンを覆う）
    for (let i = 0; i < 2; i++) {
      await item.locator('text=返信を直す').click();
      await saved(p, '/reply', () => item.locator('text=返信を保存').click());
    }
    if ((await p.locator('.toast--ok').count()) > 2) problems.push('成功の通知が3件以上積み上がる（入力欄を覆う）');
    const pub = await (await p.request.get(`${BASE}/api/hotels/${hotelCode}/reviews`)).json();
    if (!pub.reviews.some((r) => r.title === title && r.reply === 'ご意見ありがとうございます。改善いたします。')) problems.push('返信がお客様側に出ない');
    // 非表示（確認ダイアログ）→「非表示」タブへ移る → 再表示
    await p.locator('.admin-review', { hasText: title }).locator('text=非表示にする').click(); await p.waitForSelector('.modal');
    await saved(p, '/hide', () => p.click('.modal >> text=非表示にする')); await p.waitForTimeout(300);
    if (await p.locator('.admin-review', { hasText: title }).count()) problems.push('非表示にしても「表示中」に残る');
    const pub2 = await (await p.request.get(`${BASE}/api/hotels/${hotelCode}/reviews`)).json();
    if (pub2.reviews.some((r) => r.title === title)) problems.push('非表示にした口コミがお客様側に出る');
    await p.click('.tabs button:has-text("非表示")'); await p.waitForSelector('.admin-review.is-hidden');
    await saved(p, '/show', () => p.locator('.admin-review', { hasText: title }).locator('text=再表示する').click());
    // 受信箱：お問い合わせを1件入れる → 左メニューの件数 → 対応済みにする
    const inq = await p.request.post(`${BASE}/api/inquiries`, { data: { category: 'facility', name: '点検 花子', email: 'inbox@example.com', hotel: hotelCode, body: '駐車場は予約が必要ですか？\n大きい車です。' } });
    const inqCode = (await inq.json()).inquiry.code;
    await p.click('.sidebar__nav >> text=お問い合わせ'); await p.waitForSelector('.inbox__item');
    if (!(await p.locator('.sidebar__badge').count())) problems.push('未対応のお問い合わせの件数が左メニューに出ない');
    const before = Number((await p.textContent('.tabs button:has-text("未対応") .tabs__count')).trim());
    await p.locator('.inbox__item', { hasText: '点検 花子' }).first().click(); await p.waitForSelector('.inbox__code');
    if ((await p.textContent('.inbox__code')).trim() !== inqCode) problems.push('受信箱で選んだお問い合わせの受付番号が違う');
    await checkHover(p, problems, p.locator('.inbox__item.is-selected'), '受信箱で選んだお問い合わせ');
    await shot(p, '12-inbox');
    // メモだけ保存：状態は「未対応」のまま、メモが残る。空にして保存すると消える
    const memoOf = async () => (await (await p.request.get(`${BASE}/api/admin/inquiries?status=open&limit=50`, { headers: H })).json()).inquiries.find((i) => i.code === inqCode)?.note ?? null;
    await p.locator('.inbox__detail textarea').fill('折り返し待ち');
    await saved(p, '/api/admin/inquiries/', () => p.click('.inbox__detail >> text=メモだけ保存'));
    if ((await memoOf()) !== '折り返し待ち') problems.push('「メモだけ保存」でメモが残らない／状態が変わった');
    await p.locator('.inbox__detail textarea').fill('');
    await saved(p, '/api/admin/inquiries/', () => p.click('.inbox__detail >> text=メモだけ保存'));
    if ((await memoOf()) !== null) problems.push('対応メモを空にして保存しても消えない');
    await p.locator('.inbox__detail textarea').fill('電話で回答済み');
    await saved(p, '/api/admin/inquiries/', () => p.click('.inbox__detail >> text=対応済みにする')); await p.waitForTimeout(300);
    const after = Number((await p.textContent('.tabs button:has-text("未対応") .tabs__count')).trim());
    if (after !== before - 1) problems.push(`対応済みにしても未対応の件数が減らない（${before}→${after}）`);
    // まとめて変更：来月の金・土だけ料金を変える → 金土だけ変わる → 元に戻す
    await p.goto(`${BASE}/admin/inventory`); await p.waitForSelector('.calendar__cell:not(:disabled)');
    await p.click('button[aria-label="次の月"]'); await p.waitForSelector('.calendar__cell:not(:disabled) .calendar__price');
    const read = async () => Object.fromEntries((await p.$$eval('.calendar__cell:not(:disabled)', (els) => els.map((e) => e.getAttribute('aria-label'))))
      .map((l) => l.match(/^(\S+) 残り\d+室 料金(\d+)円/)).filter(Boolean).map((m) => [m[1], Number(m[2])]));
    const orig = await read();
    const dates = Object.keys(orig).sort();
    const dow = (d) => new Date(`${d}T00:00:00Z`).getUTCDay();
    const fri = dates.find((d) => dow(d) === 5), sat = dates.find((d) => dow(d) === 6);
    const bulk = async (price, fill) => {
      await p.click('.bulk-open'); await p.waitForSelector('.bulk');
      await p.locator('.bulk input[type=date]').nth(0).fill(dates[0]);
      await p.locator('.bulk input[type=date]').nth(1).fill(dates[dates.length - 1]);
      await fill();
      await p.locator('.bulk input[type=number]').nth(1).fill(String(price));
      await saved(p, '/inventory/bulk', () => p.click('.bulk button[type=submit]')); await p.waitForTimeout(600);
    };
    await bulk(12345, () => p.click('.bulk >> text=金・土だけ'));
    await shot(p, '13-inventory-bulk');
    // 枠なしボタンと主ボタンのホバー：読めること、主ボタンはホバーで色が変わること（ホバーの効き目を消していない）
    await p.click('.bulk-open'); await p.waitForSelector('.bulk');
    await checkHover(p, problems, p.locator('.bulk >> text=金・土だけ'), '「金・土だけ」ボタン');
    await p.locator('.bulk input[type=number]').nth(1).fill('9999'); // 入力がないと「変更する」は押せない（送信はしない）
    const submit = p.locator('.bulk button[type=submit]');
    await p.mouse.move(0, 0); await p.waitForTimeout(250);
    const bg0 = await submit.evaluate((e) => getComputedStyle(e).backgroundColor);
    await checkHover(p, problems, submit, '「変更する」ボタン');
    if ((await submit.evaluate((e) => getComputedStyle(e).backgroundColor)) === bg0) problems.push('主ボタンにマウスを乗せても色が変わらない');
    await p.keyboard.press('Escape'); await p.waitForTimeout(200);
    const changed = await read();
    const wrong = dates.filter((d) => ([5, 6].includes(dow(d)) ? changed[d] !== 12345 : changed[d] !== orig[d]));
    if (wrong.length) problems.push(`まとめて変更で、金・土以外が変わった／金・土が変わらない（${wrong.slice(0, 3).join(',')}）`);
    // 元に戻す（金と土の元の料金が同じなら1回、違えば曜日ごと）
    if (orig[fri] === orig[sat]) await bulk(orig[fri], () => p.click('.bulk >> text=金・土だけ'));
    else {
      await bulk(orig[fri], async () => { for (const w of ['日', '月', '火', '水', '木', '土']) await p.locator('.bulk__days .check', { hasText: w }).locator('input').uncheck(); });
      await bulk(orig[sat], async () => { for (const w of ['日', '月', '火', '水', '木', '金']) await p.locator('.bulk__days .check', { hasText: w }).locator('input').uncheck(); });
    }
    const back = await read();
    if (dates.some((d) => back[d] !== orig[d])) problems.push('まとめて変更を元に戻せない');
    // 予約済みより少ない室数になる日があれば、何も変えずに止める（今月＝予約がある月）
    await p.click('button[aria-label="前の月"]'); await p.waitForSelector('.calendar__cell:not(:disabled)');
    const now0 = await p.$$eval('.calendar__cell:not(:disabled)', (els) => els.map((e) => e.getAttribute('aria-label')));
    await p.click('.bulk-open'); await p.waitForSelector('.bulk');
    await p.locator('.bulk input[type=number]').nth(0).fill('0');
    expectErrors = true; // 409 はわざと起こす
    await p.click('.bulk button[type=submit]'); await p.waitForSelector('.bulk .error');
    expectErrors = false;
    if (!(await p.textContent('.bulk .error')).includes('何も変更していません')) problems.push('予約済みを下回る一括変更で、止まった理由が出ない');
    await shot(p, '14-inventory-bulk-error', false);
    await p.keyboard.press('Escape'); await p.waitForTimeout(200);
    if (await p.locator('.bulk').count()) problems.push('まとめて変更の画面が Esc で閉じない');
    const now1 = await p.$$eval('.calendar__cell:not(:disabled)', (els) => els.map((e) => e.getAttribute('aria-label')));
    if (JSON.stringify(now0) !== JSON.stringify(now1)) problems.push('止まったはずの一括変更で在庫が変わった');
  }

  p = await page({ mobile: true });
  await login(p); await p.waitForSelector('.chart svg'); await layoutChecks(p, '08'); await shot(p, '08-dashboard-mobile', true);
  const kpiOverflow = await p.$$eval('.kpi__value', (els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
  if (kpiOverflow.length) problems.push(`スマホで指標の数字がカードからはみ出す（${kpiOverflow.join('・')}）`);
  await p.click('.sidebar__toggle'); await shot(p, '09-menu-mobile');

  p = await page({ dark: true });
  await login(p);
  await p.click('.sidebar__nav >> text=在庫・料金'); await p.waitForSelector('.calendar__cell:not(:disabled)'); await shot(p, '10-inventory-dark');

  // 管理画面は1施設ずつ（12/9 藤原さん）：左の一覧に「全施設」は無い。全施設を選んでいた古い記憶（tp-admin-hotel=ALL）からも1施設に戻る
  {
    p = await page();
    await login(p);
    const opts = (await p.locator('.sidebar__hotel select option').allTextContents()).map((x) => x.trim());
    if (opts.some((x) => x.includes('全施設'))) problems.push(`左の一覧に「全施設」が残っている（${opts.slice(0, 3).join('・')}）`);
    await p.evaluate(() => localStorage.setItem('tp-admin-hotel', 'ALL'));
    await p.reload();
    await p.waitForSelector('.kpi__value:not(:has(.kpi__skeleton))', { timeout: 15000 }).catch(() => {});
    const v = await p.inputValue('.sidebar__hotel select');
    if (!/^TP-/.test(v)) problems.push(`古い記憶（ALL）から1施設に戻らない（${v}）`);
  }

  await browser.close();
  console.log(problems.length ? `問題 ${problems.length} 件:\n- ${problems.join('\n- ')}` : '問題なし');
  process.exitCode = problems.length ? 1 : 0; // 問題があれば失敗で終わる（出力を目で見なくても分かるように）
})().catch((e) => { console.error(e); process.exit(1); });
