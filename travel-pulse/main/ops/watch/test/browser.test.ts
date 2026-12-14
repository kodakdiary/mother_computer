// 画面の確かめ方（src/browser.ts）を、偽の ALB（画面と /api を1つの口で返す）と本物のブラウザで確かめる。
// ブラウザが要るので、手元で WATCH_BROWSER_CHANNEL=msedge（または chrome）を付けたときだけ流す（CI では飛ばす）
//   WATCH_BROWSER_CHANNEL=msedge node --test ops/watch/test/browser.test.ts
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { bannerState, checkSalePages, desktopUserAgent } from '../src/browser.ts';

const skip = !process.env.WATCH_BROWSER_CHANNEL;
const HOST = 'tp-team3-123456789.ap-northeast-1.elb.amazonaws.com';

// /api/sale のお部屋（箱根2つ・東京ベイ1つ）。見張りはこの題と値段で枠を探す
const ITEMS = [
  { title: '【数量限定】箱根 露天風呂付き客室 30%OFF', hotelCode: 'TP-HAKONE', price: 60500 },
  { title: '箱根 和室 冬割', hotelCode: 'TP-HAKONE', price: 30000 },
  { title: '【数量限定】東京ベイ スイート 半額', hotelCode: 'TP-TOKYO', price: 25000 },
];
function page(): string {
  // 本物の画面（app/web/src/components/sale.tsx・pages/Hotel.tsx・pages/Sale.tsx）と同じ文言・役割で、/api/sale を読んでから描く。自動操作の印も API に送る。
  // セールのページは、対象のお部屋の欄（押せる・押せない・完売）と、その外の単発のセール（数えない）。
  // mode：'renamed'＝ボタンを言い換えたリンクに・'gone'＝ボタンを消した（枠は残る）・'moved'＝題も値段も出さない（作りを変えた）
  return `<!doctype html><html><body><div id=root>loading</div><script>
fetch('/api/sale?wd=' + String(navigator.webdriver)).then(r=>r.json()).then(s=>{
  const t = s.state==='before'?'タイムセール 12/16(水) 21:00〜12/17(木) 23:59':s.state==='during'?'タイムセール開催中 〜12/17 23:59':'タイムセールは終了しました';
  const top = '<div class="sale-top" role="region" aria-label="タイムセールのお知らせ"><strong>'+t+'</strong></div>';
  const yen = (n) => '¥' + n.toLocaleString('ja-JP');
  const head = (i) => s.mode === 'moved' ? '<h2>おすすめ</h2>' : '<h2>' + s.items[i].title + '</h2><p>' + yen(s.items[i].price) + '</p>';
  // 'reworded'＝文言に「予約」を含まないボタン（押すと予約の画面へ）。その前に押しても何も起きないボタン（「詳しく」）を置く（GPT ⑭：文言でなく押した結果で決める）
  const go = "location.href='/book?campaign=C0&guests=2'";
  const btn = (on, text) => s.mode === 'gone' ? '' : s.mode === 'renamed' ? '<a href="/book" role="button"' + (on ? '' : ' aria-disabled="true"') + '>今すぐ予約</a>'
    : s.mode === 'reworded' ? '<button type="button">詳しく</button><button type="button"' + (on ? '' : ' disabled') + ' onclick="' + go + '">特価で申し込む</button>'
    : '<button' + (on ? '' : ' disabled') + '>' + text + '</button>';
  if (location.pathname === '/book') {
    document.getElementById('root').innerHTML = top + '<main><h1>お客様情報の入力</h1><aside class="summary"><div class="summary__total"><span>合計（税込）</span><span>' + yen(s.items[0].price) + '</span></div></aside></main>';
    return;
  }
  if (location.pathname === '/sale') {
    document.getElementById('root').innerHTML = top + '<section aria-label="冬の旅 タイムセールの対象のお部屋">'
     + '<article class="sale-card">' + head(0) + btn(s.button, s.button ? 'このセールで予約する' : '開始までお待ちください') + '</article>'
     + '<article class="sale-card">' + head(2) + btn(s.button, 'このセールで予約する') + '</article>'
     + '<article class="sale-card">' + head(1) + '<button disabled>完売しました</button></article></section>'
     + '<section><article class="sale-card"><h2>単発のセール</h2><button>このセールで予約する</button></article></section>';
    return;
  }
  document.getElementById('root').innerHTML = top
   + '<div class="room-card"><div class="room-deal">' + head(0) + (s.button ? btn(true, 'セール価格で予約') : '') + '</div><div class="room-deal">' + head(1) + '<span class="soldout">完売</span></div>'
   + '<div class="room-card__price"><button>この部屋を予約</button></div></div>';
});</script></body></html>`;
}
const serve = (body: object) => http.createServer((q, r) => {
  if (q.url!.startsWith('/api/')) { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ items: ITEMS, ...body })); return; }
  r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(page());
}).listen(0, '127.0.0.1');

for (const [state, button] of [['before', true], ['during', false], ['after', true]] as const) {
  test(`ALB の名前のまま VPC の中の住所へつなぎ、帯（${state}）・ボタン（${button ? 'あり' : 'なし'}）を数える。ふつうの Chrome に見える・入口の印を付ける`, { skip }, async () => {
    const seen: { url: string; host: string; ua: string; edge: string }[] = [];
    const alb = http.createServer((q, r) => {
      seen.push({ url: q.url!, host: String(q.headers.host), ua: String(q.headers['user-agent']), edge: String(q.headers['x-tp-edge'] ?? '') });
      if (q.url!.startsWith('/api/')) { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ state, button, items: ITEMS })); return; }
      r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(page());
    }).listen(0, '127.0.0.1');
    await new Promise((ok) => alb.once('listening', ok));
    const port = (alb.address() as AddressInfo).port;
    try {
      let shotBytes = 0;
      const r = await checkSalePages({ host: HOST, address: '127.0.0.1', port, edgeHeader: { name: 'x-tp-edge', value: 'test-secret' }, hotel: 'TP-HAKONE', shot: async (kind, j) => { shotBytes = j.length; return `${kind}.jpg`; } });
      assert.deepEqual(r.errors, []);
      const p = r.hotel!;
      assert.equal(p.kind, 'hotel');
      assert.equal(p.url, '/hotels/TP-HAKONE');
      assert.equal(p.banner, state);
      assert.equal(p.buttons, button ? 1 : 0);
      assert.equal(p.bookable, button ? 1 : 0);
      assert.equal(p.deals, 2);
      assert.equal(p.soldOut, 1);
      assert.equal(p.shot, 'hotel.jpg');
      assert.ok(shotBytes > 1000);
      assert.ok((p.requests ?? 0) >= 2);
      // セールのページ：対象のお部屋の欄だけ数える。押せないボタン（開始までお待ちください・完売しました）は bookable に入れない
      const l = r.list!;
      assert.equal(l.kind, 'list');
      assert.equal(l.url, '/sale');
      assert.equal(l.banner, state);
      assert.equal(l.deals, 3);
      assert.equal(l.buttons, 3, '枠の中のボタン・リンクは文言に関係なく全部数える');
      assert.equal(l.bookable, button ? 2 : 0);
      assert.equal(l.soldOut, 1);
      assert.equal(l.shot, 'list.jpg');
      assert.ok(seen.length >= 2);
      for (const s of seen) {
        assert.equal(s.host, `${HOST}:${port}`, 'Host が ALB の名前でない');
        assert.ok(!/Headless/i.test(s.ua) && /Chrome\/\d+\.0\.0\.0 Safari/.test(s.ua), s.ua);
        assert.equal(s.edge, 'test-secret');
      }
      assert.ok(seen.some((s) => s.url === '/api/sale?wd=undefined'), JSON.stringify(seen.map((s) => s.url)));
    } finally {
      alb.close();
    }
  });
}

test('押して確かめる（GPT ⑭）：文言に「予約」が無いボタンでも、押して予約の画面に着けば booking・値段も確かめる。何も起きないボタンは stay（開き直して次を押す）', { skip }, async () => {
  const items = ITEMS.map((x, i) => ({ ...x, code: `C${i}` }));
  const alb = serve({ state: 'during', button: true, mode: 'reworded', items });
  await new Promise((ok) => alb.once('listening', ok));
  const port = (alb.address() as AddressInfo).port;
  try {
    const r = await checkSalePages({ host: HOST, address: '127.0.0.1', port, edgeHeader: null, hotel: 'TP-HAKONE', probe: true, shot: async (kind, _j, suffix) => `${kind}${suffix ? '-' + suffix : ''}.jpg` });
    assert.deepEqual(r.errors, []);
    for (const k of ['hotel', 'list'] as const) {
      const p = r[k]!;
      assert.equal(p.bookable, 0, `${k}: 文言の手がかりは無い`);
      assert.equal(p.probe?.status, 'booking', `${k} ${JSON.stringify(p.probe)}`);
      assert.deepEqual(p.probe!.tried.map((o) => o.kind), ['stay', 'booking']);
      assert.equal(p.click?.status, 'ok', JSON.stringify(p.click));
    }
    // 押さない設定（確認の時間の外）なら押さない
    const n = await checkSalePages({ host: HOST, address: '127.0.0.1', port, edgeHeader: null, hotel: 'TP-HAKONE', shot: async (kind) => `${kind}.jpg` });
    assert.equal(n.list!.probe, undefined);
  } finally {
    alb.close();
  }
});

test('開けたが測れていないページ（/api/sale が 503・ページ本体が 500）は problems に理由を残し、失敗として返す（判定の証拠にしない）', { skip }, async () => {
  const alb = http.createServer((q, r) => {
    if (q.url!.startsWith('/api/')) { r.writeHead(503, { 'content-type': 'application/json' }); r.end('{}'); return; }
    if (q.url === '/sale') { r.writeHead(500, { 'content-type': 'text/html; charset=utf-8' }); r.end('<!doctype html><p>error</p>'); return; }
    r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(page());
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => alb.once('listening', ok));
  const port = (alb.address() as AddressInfo).port;
  try {
    const r = await checkSalePages({ host: HOST, address: '127.0.0.1', port, edgeHeader: null, hotel: 'TP-HAKONE', shot: async (kind) => `${kind}.jpg` });
    assert.match(r.hotel!.problems!.join(), /API の失敗 \/api\/sale 503/);
    assert.match(r.list!.problems!.join(), /ページの応答が 500/);
    assert.equal(r.hotel!.shot, 'hotel.jpg', '写しは撮る');
    assert.deepEqual(r.errors.map((e) => e.step), ['sale_page', 'sale_list']);
  } finally {
    alb.close();
  }
});

for (const [mode, want] of [
  ['renamed', { hotel: [2, 1, 1], list: [3, 3, 2] }],   // 言い換えたリンクも数える（開催中・直した版＝押せる）
  ['gone', { hotel: [2, 0, 0], list: [3, 1, 0] }],      // ボタンを消した：枠は見つかる（候補は0）
  ['moved', { hotel: [0, 0, 0], list: [0, 0, 0] }],     // 題も値段も無い：枠が見つからない
] as const) {
  test(`開催中のページの形（${mode}）：題と値段で枠を探し、枠の中の「予約」を含むボタン・リンクを数える`, { skip }, async () => {
    const alb = serve({ state: 'during', button: true, mode });
    await new Promise((ok) => alb.once('listening', ok));
    const port = (alb.address() as AddressInfo).port;
    try {
      const r = await checkSalePages({ host: HOST, address: '127.0.0.1', port, edgeHeader: null, hotel: 'TP-HAKONE', shot: async (kind) => `${kind}.jpg` });
      assert.deepEqual(r.errors, []);
      for (const k of ['hotel', 'list'] as const) {
        const p = r[k]!;
        assert.deepEqual([p.deals, p.buttons, p.bookable], want[k], `${k} ${JSON.stringify(p)}`);
      }
    } finally {
      alb.close();
    }
  });
}

test('帯の文言から状態を読む', () => {
  assert.equal(bannerState('タイムセール 12/16(水) 21:00〜12/17(木) 23:59'), 'before');
  assert.equal(bannerState('タイムセール開催中 〜12/17 23:59'), 'during');
  assert.equal(bannerState('タイムセールは終了しました'), 'after');
  assert.equal(bannerState(''), null);
  assert.equal(bannerState(null), null);
});

test('UA はふつうのデスクトップの Chrome（中の版に合わせる・Headless と出さない）', () => {
  assert.equal(desktopUserAgent('140.0.7339.16'), 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36');
});
