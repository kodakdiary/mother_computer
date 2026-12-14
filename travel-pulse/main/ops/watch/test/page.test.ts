// 画面の数え方と「測れたか」（src/page.ts）の検査。ブラウザ・AWS に触らない。  node --test ops/watch/test/*.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageStatus, type SalePage } from '../src/decide.ts';
import { findSaleBlocks, pageProblems, saleMarkers, summarize, type RawBlock, type RawPage } from '../src/page.ts';
import { parseHtml } from './html.ts';

const c = (text: string, o: { disabled?: boolean; ariaDisabled?: boolean } = {}) => ({ text, disabled: !!o.disabled, ariaDisabled: !!o.ariaDisabled });
const block = (controls: ReturnType<typeof c>[], o: Partial<RawBlock> = {}): RawBlock => ({ controls, soldOutMark: false, text: controls.map((x) => x.text).join(' '), ...o });
const status = (blocks: RawBlock[]) => pageStatus({ kind: 'hotel', url: '/', hotel: 'H', banner: 'before', bannerText: '', shot: null, ...summarize(blocks) } as SalePage);

test('予約の手がかり（症状・押す順番だけ）は文言に「予約」を含むか行き先が /book。disabled・aria-disabled="true" は押せない', () => {
  assert.equal(status([block([c('セール価格で予約')])]), 'bookable');
  assert.equal(status([block([c('この料金で予約する')])]), 'bookable', '言い換え');
  assert.equal(status([block([c('予約へ進む')])]), 'bookable', 'リンク（a）も同じ形で渡る');
  assert.equal(status([block([c('このセールで予約する', { disabled: true })])]), 'not_bookable');
  assert.equal(status([block([c('このセールで予約する', { ariaDisabled: true })])]), 'not_bookable', 'aria-disabled だけで止めた');
  assert.deepEqual(summarize([block([c('予約', { ariaDisabled: true }), c('セール価格で予約')])]), { deals: 1, buttons: 2, enabled: 1, bookable: 1, soldOut: 0 });
});

test('完売の枠（押せる候補が無く、完売の印か文言）・枠はあるのに候補が無い＝予約できない・枠が無い＝見つからない（not_found）', () => {
  assert.equal(status([block([], { soldOutMark: true })]), 'sold_out');
  assert.equal(status([block([c('完売しました', { disabled: true })])]), 'sold_out');
  assert.equal(status([]), 'not_found', '枠が無い（作りを変えた）');
  assert.equal(status([block([])]), 'not_bookable', '枠はあるがボタンを消した（消しただけ）');
  assert.equal(status([block([c('購入する')])]), 'unknown', '文言に「予約」が無い押せるもの＝押して確かめるまで分からない（症状に使わない。判定は verdict.ts が押した結果で決める）');
  assert.equal(status([block([c('開始までお待ちください', { disabled: true })])]), 'not_bookable');
});

const raw = (o: Partial<RawPage> = {}): RawPage => ({ docStatus: 200, api: [{ path: '/api/sale', status: 200 }, { path: '/api/hotels', status: 200 }], apiFailed: [], container: true, bannerText: 'x', blocks: [], ...o });
test('測れていない：本体が 2xx でない・/api/ の 4xx/5xx・届かない・/api/sale が無い・入れ物が無い・帯が無い', () => {
  assert.deepEqual(pageProblems('hotel', raw(), 'before'), []);
  assert.match(pageProblems('hotel', raw({ docStatus: 502 }), 'before').join(), /ページの応答が 502/);
  assert.match(pageProblems('hotel', raw({ docStatus: null }), 'before').join(), /ページの応答が 無い/);
  assert.match(pageProblems('hotel', raw({ api: [{ path: '/api/sale', status: 200 }, { path: '/api/hotels/TP-HAKONE', status: 500 }] }), 'before').join(), /API の失敗 \/api\/hotels\/TP-HAKONE 500/);
  assert.match(pageProblems('list', raw({ api: [{ path: '/api/campaigns', status: 200 }] }), 'before').join(), /\/api\/sale の応答が無い/, '/api/sale が落ちて単発のセールの形で出ても、測れていない');
  assert.match(pageProblems('list', raw({ apiFailed: ['/api/sale'] }), 'before').join(), /API が届かない \/api\/sale/);
  assert.match(pageProblems('list', raw({ container: false }), 'before').join(), /催しの対象のお部屋の欄が出ない/);
  assert.match(pageProblems('hotel', raw(), null).join(), /上のセールの帯が無い/);
});

// ---- 枠の見つけ方（findSaleBlocks）：/api/sale の題・値段から枠を探す。class の名前だけに頼らない ----
const SALE = { items: [
  { title: '【数量限定】箱根 露天風呂付き客室 30%OFF', hotelCode: 'TP-HAKONE', price: 60500 },
  { title: '【数量限定】東京ベイ スイート 半額', hotelCode: 'TP-TOKYO', price: 25000 },
] };
const TOP = '<div class="sale-top" aria-label="タイムセールのお知らせ"><strong>タイムセール開催中</strong></div>';
const find = (html: string, kind: 'hotel' | 'list') => summarize(findSaleBlocks(parseHtml(TOP + html), kind, saleMarkers(SALE, kind, 'TP-HAKONE')));
const roomCard = (deal: string) => `<article class="room-card"><h3>露天風呂付き客室</h3>${deal}<div class="room-card__price"><span>¥40,000</span><button>この部屋を予約</button></div></article>`;

test('saleMarkers：ホテル詳細はそのホテルの題・値段だけ、セールのページは全部。形が違えば空', () => {
  assert.deepEqual(saleMarkers(SALE, 'hotel', 'TP-HAKONE'), [{ title: '【数量限定】箱根 露天風呂付き客室 30%OFF', price: '¥60,500' }]);
  assert.equal(saleMarkers(SALE, 'list', 'TP-HAKONE').length, 2);
  assert.deepEqual(saleMarkers(null, 'list', 'x'), []);
  assert.deepEqual(saleMarkers({ items: 'x' }, 'list', 'x'), []);
});

test('ホテル詳細：枠（.room-deal）の中のボタンだけ数える。お部屋の「この部屋を予約」は数えない', () => {
  const deal = (btn: string) => roomCard(`<div class="room-deal"><div><strong>【数量限定】箱根 露天風呂付き客室 30%OFF</strong></div><div><span class="price">¥60,500</span>${btn}</div></div>`);
  assert.deepEqual(find(deal('<button>セール価格で予約</button>'), 'hotel'), { deals: 1, buttons: 1, enabled: 1, bookable: 1, soldOut: 0 });
  assert.deepEqual(find(deal(''), 'hotel'), { deals: 1, buttons: 0, enabled: 0, bookable: 0, soldOut: 0 }, 'ボタンを消した＝枠はある・候補なし');
  assert.deepEqual(find(deal('<span class="soldout">完売</span>'), 'hotel'), { deals: 1, buttons: 0, enabled: 0, bookable: 0, soldOut: 1 });
  assert.deepEqual(find(deal('<a href="/book" role="button">予約へ進む</a>'), 'hotel'), { deals: 1, buttons: 1, enabled: 1, bookable: 1, soldOut: 0 }, '言い換えたリンク');
  assert.deepEqual(find(deal('<button style="display:none">セール価格で予約</button>'), 'hotel').bookable, 0, 'CSS で隠したボタンは数えない');
  assert.deepEqual(find(roomCard(''), 'hotel'), { deals: 0, buttons: 0, enabled: 0, bookable: 0, soldOut: 0 }, '枠ごと出さない＝見つからない');
});

test('作りを変えた（決まった入れ物の class が無い）：題と値段を両方含む一番内側を枠にする。ほかのお部屋や外のボタンを数えない', () => {
  const card = (title: string, price: string, btn: string) => `<div class="x"><div class="y"><h2>${title}</h2><p>${price}</p>${btn}</div></div>`;
  const page = `<div class="grid">${card('【数量限定】箱根 露天風呂付き客室 30%OFF', '¥60,500', '<button disabled>予約する</button>')}${card('【数量限定】東京ベイ スイート 半額', '¥25,000', '<button>予約する</button>')}</div><button>予約の一覧</button>`;
  const r = find(page, 'list');
  assert.deepEqual(r, { deals: 2, buttons: 2, enabled: 1, bookable: 1, soldOut: 0 });
  assert.equal(pageStatus({ kind: 'list', url: '/sale', hotel: 'H', banner: 'during', bannerText: '', shot: null, ...find(card('【数量限定】箱根 露天風呂付き客室 30%OFF', '¥60,500', ''), 'list') } as SalePage), 'not_bookable', '題はあるがボタンが無い');
});

test('題を変えても値段で見つける。題も値段も無ければ見つからない。帯の中の文字は枠にしない', () => {
  assert.deepEqual(find('<article><h2>箱根の特別プラン</h2><p>¥60,500</p><button>予約</button></article>', 'list'), { deals: 1, buttons: 1, enabled: 1, bookable: 1, soldOut: 0 });
  assert.equal(find('<section><p>ただいま準備中です</p></section>', 'list').deals, 0);
  const inBanner = `<div class="sale-top" aria-label="タイムセールのお知らせ">【数量限定】東京ベイ スイート 半額<button>予約</button></div>`;
  assert.equal(summarize(findSaleBlocks(parseHtml(inBanner), 'list', saleMarkers(SALE, 'list', 'x'))).deals, 0);
});

test('/api/sale の中身が読めない回は、決まった入れ物（セールのページは対象のお部屋の欄の article）で数える', () => {
  const html = '<section aria-label="冬の旅 タイムセールの対象のお部屋"><article><button>このセールで予約する</button></article></section><section><article><button>このセールで予約する</button></article></section>';
  assert.deepEqual(summarize(findSaleBlocks(parseHtml(html), 'list', [])), { deals: 1, buttons: 1, enabled: 1, bookable: 1, soldOut: 0 });
});
