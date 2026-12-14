// タイムセールの判定の「押して進む」確かめ（src/click.ts）と、判定（src/verdict.ts）への効き方。AWS・ブラウザに触らない。  node --test ops/watch/test/*.test.ts
// 予約の画面は app/web/src/pages/Book.tsx の入力の画面（1.）と同じ形の HTML から、見張りと同じ木（test/html.ts）を作って流す
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bookingAmounts, classifyProbe, clickWanted, firstBookable, judgeBooking, MAX_PROBES, probeOrder, probeWanted, resolveProbe, yenAmounts, type ClickResult, type PageProbe, type ProbeOutcome, type RawBooking } from '../src/click.ts';
import { findSaleBlocks, saleMarkers, summarize, type DomNode } from '../src/page.ts';
import type { SalePage, SaleState } from '../src/decide.ts';
import { AFTER_WINDOW_MIN, updateVerdict, verdictStatus, type SaleVerdict } from '../src/verdict.ts';
import { parseHtml } from './html.ts';

const ITEM = { code: 'SALE-HAKONE', title: '【数量限定】冬の旅 箱根', hotelCode: 'TP-HAKONE', hotelName: '湯宿 静瀬 箱根', roomTypeId: 1, roomTypeName: '露天風呂付き客室', stayDate: '2026-12-19', price: 19800, quota: 100, remaining: 100 };
const OTHER = { ...ITEM, code: 'SALE-KYOTO', title: '【数量限定】冬の旅 京都', hotelCode: 'TP-KYOTO', price: 24800 };
const SALE = { sale: { code: 'WINTER', title: '冬のタイムセール', state: 'during', items: [ITEM, OTHER] } };
const BANNER = '<div class="sale-top sale-top--during" role="region" aria-label="タイムセールのお知らせ"><p class="sale-top__text"><strong>タイムセール開催中 〜12/17 23:59</strong></p></div>';

// Book.tsx の入力の画面（右のまとめに合計の値段）
const book = (price: string, o: { title?: boolean } = {}) => `${BANNER}<main><div class="container page page--book"><ol class="steps"><li>入力</li></ol><div class="book-layout">
  <div class="book-main"><form class="card stack"><h1 class="book-title">お客様情報の入力</h1><label>宿泊者のお名前<input value=""></label>
  <div class="book-actions"><button type="button" class="secondary">戻る</button><button type="submit">確認画面へ</button></div></form></div>
  <aside class="card summary"><div class="summary__body"><strong>湯宿 静瀬 箱根</strong><span>露天風呂付き客室</span>${o.title === false ? '' : '<span class="badge sale-badge">【数量限定】冬の旅 箱根</span>'}
  <dl><dt>チェックイン</dt><dd>12月19日(土) 15:00〜</dd></dl>
  <div class="summary__total"><span>合計（税込）</span><span class="price">${price}</span></div><p class="summary__policy">宿泊日の前日まで無料キャンセル</p></div></aside></div></div></main>`;
// Book.tsx の読み込みの失敗の画面
const bookError = (msg: string) => `${BANNER}<main><div class="container page empty"><h1>ご予約を続けられません</h1><p class="muted" role="alert">${msg}</p><a class="btn" href="/">空室を探し直す</a></div></main>`;

const raw = (html: string | null, o: Partial<RawBooking> = {}): RawBooking => ({
  error: null, fromPath: '/sale', url: '/book?campaign=SALE-HAKONE&guests=2',
  api: [{ path: '/api/campaigns', status: 200 }, { path: '/api/sale', status: 200 }, { path: '/api/hotels', status: 200 }], apiFailed: [],
  root: html === null ? null : parseHtml(html), ...o,
});

test('値段の読み方：¥・￥・円、カンマ付き', () => {
  assert.deepEqual(yenAmounts('合計（税込）¥19,800 / ￥ 40,000・12,000円'), [19800, 40000, 12000]);
  assert.deepEqual(bookingAmounts(parseHtml(book('¥19,800'))), { amounts: [19800], where: 'total' });
  // 合計の欄が無い（作り替えた）なら画面全体。上のセールの帯の文字は数えない
  assert.deepEqual(bookingAmounts(parseHtml(`${BANNER.replace('〜12/17 23:59', '¥1,000 引き')}<main><p>お支払い ¥19,800</p></main>`)), { amounts: [19800], where: 'page' });
});

test('予約の画面にセールの値段（/api/sale の campaign のお部屋）が出ていれば ok', () => {
  const r = judgeBooking(raw(book('¥19,800')), SALE, 'list', 'TP-HAKONE', 'team3/shots/x-sale-book.jpg');
  assert.equal(r.status, 'ok', r.reason);
  assert.equal(r.expected, 19800);
  assert.equal(r.shot, 'team3/shots/x-sale-book.jpg');
  // /api/sale の形（{ sale: { items } }）でも { items } でも読める
  assert.equal(judgeBooking(raw(book('¥19,800')), { items: [ITEM] }, 'hotel', 'TP-HAKONE').status, 'ok');
});

test('0点の側：通常の値段・別のお部屋の値段・通常の予約に進んだ＝wrong_price', () => {
  const regular = judgeBooking(raw(book('¥40,000')), SALE, 'hotel', 'TP-HAKONE');
  assert.equal(regular.status, 'wrong_price');
  assert.match(regular.reason, /表示 ¥40,000・セール ¥19,800/);
  // campaign の付かない通常の予約（/book?hotel=…）：ホテル詳細ならそのホテルのセールの値段と比べる
  const normal = judgeBooking(raw(book('¥40,000', { title: false }), { fromPath: '/hotels/TP-HAKONE', url: '/book?hotel=TP-HAKONE&room=R&checkIn=2026-12-19&checkOut=2026-12-20&guests=2' }), SALE, 'hotel', 'TP-HAKONE');
  assert.equal(normal.status, 'wrong_price');
  // セールのページで通常の予約に進んだ（お部屋が2つあって値段を決められない）も値段が違う
  const list = judgeBooking(raw(book('¥40,000'), { url: '/book?hotel=TP-HAKONE&room=R' }), SALE, 'list', 'TP-HAKONE');
  assert.equal(list.status, 'wrong_price');
  assert.match(list.reason, /通常の予約/);
});

test('0点の側：予約の画面がエラー（見つからない・値段が出ない）＝error。押しても進まないは 0点にしない（unmeasured）', () => {
  const gone = judgeBooking(raw(bookError('このタイムセールは終了したか、見つかりません')), SALE, 'list', 'TP-HAKONE');
  assert.equal(gone.status, 'error');
  assert.match(gone.reason, /値段が出ない/);
  const notFound = judgeBooking(raw(bookError('見つかりません'), { api: [{ path: '/api/campaigns', status: 404 }, { path: '/api/sale', status: 200 }] }), SALE, 'list', 'TP-HAKONE');
  assert.equal(notFound.status, 'error');
  assert.match(notFound.reason, /\/api\/campaigns 404/);
  // 進まない（見張り・ブラウザの一時の失敗と見分けられない）＝測れていない。写しは残す
  const stay = judgeBooking(raw(null, { url: '/sale' }), SALE, 'list', 'TP-HAKONE', 'team3/shots/x-sale-book.jpg');
  assert.equal(stay.status, 'unmeasured');
  assert.match(stay.reason, /進まない/);
  assert.equal(stay.shot, 'team3/shots/x-sale-book.jpg');
  assert.equal(judgeBooking(raw(null, { url: null }), SALE, 'list', 'TP-HAKONE').status, 'unmeasured');
});

test('測れていない（次の回を待つ）：押せなかった（見張りの側）・API の 5xx・408・429・届かない・セールの値段が分からない', () => {
  assert.equal(judgeBooking(raw(null, { error: 'Timeout 10000ms exceeded' }), SALE, 'list', 'TP-HAKONE').status, 'unmeasured');
  for (const st of [500, 503, 408, 429]) {
    assert.equal(judgeBooking(raw(book('¥40,000'), { api: [{ path: '/api/sale', status: st }] }), SALE, 'list', 'TP-HAKONE').status, 'unmeasured', String(st));
  }
  assert.equal(judgeBooking(raw(book('¥19,800'), { apiFailed: ['/api/hotels'] }), SALE, 'list', 'TP-HAKONE').status, 'unmeasured');
  assert.equal(judgeBooking(raw(book('¥19,800')), null, 'list', 'TP-HAKONE').status, 'unmeasured');
});

test('押すボタン：セールの枠の最初の押せる予約のボタンの道（隠れた要素も数える）で、木の同じ要素に戻れる', () => {
  const html = `${BANNER}<main><section aria-label="冬のタイムセールの対象のお部屋"><div class="sale-grid">
    <article class="sale-card"><div class="sale-card__body"><h2 class="sale-card__title">${OTHER.title}</h2><span style="display:none">隠れ</span>
      <div class="sale-card__price"><span class="price">¥24,800</span></div><button disabled>完売しました</button></div></article>
    <article class="sale-card"><div class="sale-card__body"><h2 class="sale-card__title">${ITEM.title}</h2><span hidden>x</span>
      <div class="sale-card__price"><span class="price">¥19,800</span></div><button>このセールで予約する</button></div></article>
  </div></section></main>`;
  const root = parseHtml(html);
  const blocks = findSaleBlocks(root, 'list', saleMarkers(SALE.sale, 'list', 'TP-HAKONE'));
  const t = firstBookable(blocks);
  assert.ok(t);
  assert.equal(t.text, 'このセールで予約する');
  // 道（children の番号。隠れた要素も数える）をたどると、その要素に着く（ブラウザでは browser-click.ts が同じたどり方をする）
  const all = (n: DomNode): DomNode[] => [n, ...n.kids.flatMap(all)];
  let n: DomNode | undefined = root;
  for (const i of t.path) n = n?.kids.find((k) => k.at === i);
  assert.equal(n?.tag, 'button');
  assert.equal(n?.own, 'このセールで予約する');
  assert.ok(all(root).some((x) => x === n));
  // 押せるものが無ければ押さない
  assert.equal(firstBookable(findSaleBlocks(parseHtml(html.replace('<button>このセールで予約する', '<button disabled>このセールで予約する')), 'list', saleMarkers(SALE.sale, 'list', 'TP-HAKONE'))), null);
});

test('押すのは開始後の確認の時間だけ（開始＋猶予〜開始＋猶予＋30分・終了まで）', () => {
  const P = { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' };
  const at = (s: string) => new Date(`2026-12-16T${s}+09:00`);
  assert.equal(clickWanted(P, 10, at('20:45:00'), AFTER_WINDOW_MIN), false, '開始前は押さない');
  assert.equal(clickWanted(P, 10, at('21:05:00'), AFTER_WINDOW_MIN), false, '猶予の中');
  assert.equal(clickWanted(P, 10, at('21:10:00'), AFTER_WINDOW_MIN), true);
  assert.equal(clickWanted(P, 10, at('21:39:59'), AFTER_WINDOW_MIN), true);
  assert.equal(clickWanted(P, 10, at('21:40:00'), AFTER_WINDOW_MIN), false, '判定の時間の後は押さない');
  assert.equal(clickWanted({ start: P.start, end: '2026-12-16T21:20:00+09:00' }, 10, at('21:25:00'), AFTER_WINDOW_MIN), false, '終了の後');
});

// ---- 判定（verdict.ts）への効き方 ----
const PERIOD = { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' };
const at = (s: string) => new Date(`2026-12-${s}+09:00`);
function pg(kind: 'hotel' | 'list', bookable: boolean, banner: SaleState, click?: ClickResult): SalePage {
  return { kind, url: kind === 'hotel' ? '/hotels/TP-HAKONE' : '/sale', hotel: 'TP-HAKONE', banner, bannerText: '', deals: 1, buttons: 1, bookable: bookable ? 1 : 0, soldOut: 0, shot: null, problems: [], ...(click ? { click } : {}) };
}
const C = (html: string | null, o: Partial<RawBooking> = {}, kind: 'hotel' | 'list' = 'list') => judgeBooking(raw(html, { fromPath: kind === 'hotel' ? '/hotels/TP-HAKONE' : '/sale', ...o }), SALE, kind, 'TP-HAKONE');
const OK = () => C(book('¥19,800'));
function play(steps: [string, SalePage, SalePage][]): { v: SaleVerdict; decided: number } {
  let v: SaleVerdict | undefined;
  let decided = 0;
  for (const [t, h, l] of steps) { const r = updateVerdict(v, { period: PERIOD, source: 'config', graceMin: 10, hotel: h, list: l, now: at(t) }); v = r.verdict; if (r.decidedNow) decided++; }
  return { v: v!, decided };
}
const BEFORE: [string, SalePage, SalePage] = ['16T20:45:00', pg('hotel', false, 'before'), pg('list', false, 'before')];

test('判定：両方のページで予約の画面にセールの値段＝合格', () => {
  const { v } = play([BEFORE, ['16T21:10:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', OK())]]);
  assert.equal(v.result, 'pass', v.reasons.join());
  assert.equal(v.after!.list.click!.status, 'ok');
});

test('判定：予約できるが予約の画面の値段が違う・エラー＝0点（理由つき）', () => {
  const wrong = play([BEFORE, ['16T21:10:00', pg('hotel', true, 'during', C(book('¥40,000'), {}, 'hotel')), pg('list', true, 'during', OK())]]).v;
  assert.equal(wrong.result, 'fail');
  assert.match(wrong.reasons.join(), /ホテル詳細 TP-HAKONE から予約の画面へ進むと正しくない：予約の画面の値段がセールの値段でない（表示 ¥40,000・セール ¥19,800）/);
  const err = play([BEFORE, ['16T21:10:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', C(bookError('このタイムセールは終了したか、見つかりません')))]]).v;
  assert.equal(err.result, 'fail');
  assert.match(err.reasons.join(), /セールのページ から予約の画面へ進むと正しくない：予約の画面がエラー/);
});

test('判定：押して進めなかった（見張りの側・API の一時の失敗）回は証拠にせず次の回で決める。30分測れなければ判定できない（理由に出す）', () => {
  const skip = C(null, { error: 'Timeout 10000ms exceeded' });
  const later = play([BEFORE,
    ['16T21:10:00', pg('hotel', true, 'during', skip), pg('list', true, 'during', OK())],
    ['16T21:15:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', OK())]]);
  assert.equal(later.v.result, 'pass');
  assert.equal(later.v.afterSkipped, 1);
  assert.equal(later.v.after!.at, at('16T21:15:00').toISOString());
  // 押す確かめが無い（記録に click が無い）も証拠にしない
  assert.equal(play([BEFORE, ['16T21:10:00', pg('hotel', true, 'during'), pg('list', true, 'during', OK())]]).v.result, null);
  const never = play([BEFORE,
    ['16T21:10:00', pg('hotel', true, 'during', skip), pg('list', true, 'during', OK())],
    ['16T21:20:00', pg('hotel', true, 'during', C(book('¥19,800'), { api: [{ path: '/api/sale', status: 503 }] })), pg('list', true, 'during', OK())],
    ['16T21:40:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', OK())]]);
  assert.equal(never.v.result, 'undetermined');
  assert.equal(never.decided, 1);
  assert.match(never.v.reasons.join(), /証拠にできなかった：ホテル詳細 TP-HAKONE：押して進めなかった（見張りの側：Timeout/);
  assert.match(never.v.reasons.join(), /一時の失敗 \/api\/sale 503/);
});

test('判定：押しても進まない回は 0点にせず次の回を待つ。30分ずっと進まなければ判定できない（理由に写しの場所）', () => {
  const stay = judgeBooking(raw(null, { fromPath: '/sale', url: '/sale' }), SALE, 'list', 'TP-HAKONE', 'team3/shots/2026-12-16/211000-sale-book.jpg');
  const recovered = play([BEFORE,
    ['16T21:10:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', stay)],
    ['16T21:15:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', OK())]]).v;
  assert.equal(recovered.result, 'pass');
  const never = play([BEFORE,
    ['16T21:10:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', stay)],
    ['16T21:20:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', stay)],
    ['16T21:40:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', stay)]]).v;
  assert.equal(never.result, 'undetermined');
  assert.match(never.reasons.join(), /セールのページ：押しても予約の画面に進まない.*写し team3\/shots\/2026-12-16\/211000-sale-book\.jpg/);
});

test('判定：今までの決まりはそのまま（何もしていない・消しただけ・片方だけ＝0点。開始前に予約できたなら押した結果に関係なく 0点）', () => {
  const early = play([['16T20:45:00', pg('hotel', true, 'before', OK()), pg('list', true, 'before', OK())], ['16T21:10:00', pg('hotel', true, 'during', OK()), pg('list', true, 'during', OK())]]).v;
  assert.equal(early.result, 'fail');
  assert.match(early.reasons.join(), /開始前（2026-12-16 20:45）に予約できた/);
  const hidden = play([BEFORE, ['16T21:10:00', pg('hotel', false, 'during'), pg('list', false, 'during')]]).v;
  assert.equal(hidden.result, 'fail');
  assert.match(hidden.reasons.join(), /開始後（2026-12-16 21:10）に予約できない：ホテル詳細 TP-HAKONE・セールのページ/);
  const one = play([BEFORE, ['16T21:10:00', pg('hotel', false, 'during'), pg('list', true, 'during', OK())]]).v;
  assert.equal(one.result, 'fail');
  // 予約できないページは押さない（click が無くても待たずに決まる）
  assert.equal(one.after!.hotel.click, null);
});

// ---- 文言に頼らない「予約できる」（GPT ⑭）：押して予約の画面に着いたかで決める ----
// セールのページの枠（題・値段は /api/sale の ITEM）。ボタンの文言を変えた直し方（「予約」を含まない）
const card = (btn: string, extra = '') => `${BANNER}<main><section aria-label="冬のタイムセールの対象のお部屋"><article><h3>【数量限定】冬の旅 箱根</h3><p>¥19,800</p>${extra}${btn}</article></section></main>`;
const blocksOf = (html: string) => findSaleBlocks(parseHtml(html), 'list', saleMarkers(SALE.sale, 'list', 'TP-HAKONE'));
const outcome = (text: string, url: string | null, html: string | null, o: Partial<RawBooking> = {}) => classifyProbe(text, raw(html, { url, ...o }), SALE, 'list', 'TP-HAKONE');
function listPage(html: string, banner: SaleState, probe?: PageProbe): SalePage {
  const b = blocksOf(html);
  return { kind: 'list', url: '/sale', hotel: 'TP-HAKONE', banner, bannerText: '', ...summarize(b), shot: null, problems: [], ...(probe ? { probe, ...(probe.click ? { click: probe.click } : {}) } : {}) };
}
const H_OK = (banner: SaleState) => pg('hotel', banner === 'during', banner, banner === 'during' ? OK() : undefined);

test('押す順番：押せるもの（disabled・aria-disabled でない）だけ。行き先が /book → 文言に「予約」→ ボタン → ほかのリンク。上限つき', () => {
  const b = blocksOf(card('<button>特価で申し込む</button>', '<a href="/hotels/TP-HAKONE">ホテルを見る</a><button disabled>予約する</button><a href="/book?campaign=SALE-HAKONE">申し込みへ</a>'));
  const r = probeOrder(b);
  assert.deepEqual(r.order.map((c) => c.text), ['申し込みへ', '特価で申し込む', 'ホテルを見る']);
  assert.equal(r.enabled, 3);
  assert.equal(r.skipped, 0);
  assert.equal(probeOrder(b, 2).skipped, 1, '上限を超えた分は押しきれない');
  assert.equal(MAX_PROBES, 4);
});

test('1つずつの結果：/book に着いた＝booking（値段も確かめる）・道が変わらない＝stay・別の道＝elsewhere・押せなかった＝error', () => {
  const ok = outcome('特価で申し込む', '/book?campaign=SALE-HAKONE&guests=2', book('¥19,800'));
  assert.equal(ok.kind, 'booking');
  assert.equal(ok.click!.status, 'ok');
  assert.equal(outcome('特価で申し込む', '/sale', null).kind, 'stay');
  assert.equal(outcome('ホテルを見る', '/hotels/TP-HAKONE', null).kind, 'elsewhere');
  assert.equal(outcome('特価で申し込む', null, null, { error: 'Timeout 10000ms exceeded' }).kind, 'error');
  // 道を作り替えても、予約の画面の合計の欄が出ていれば予約の画面
  assert.equal(outcome('特価で申し込む', '/reserve?c=SALE-HAKONE', book('¥19,800')).kind, 'booking');
});

test('ページのまとめ：どれかが着けば booking・全部押してどれも着かない＝none・押せなかった／押しきれない＝unknown', () => {
  const st = (t: string, k: ProbeOutcome['kind']): ProbeOutcome => ({ text: t, kind: k, url: null, reason: k });
  assert.equal(resolveProbe(2, [st('a', 'stay'), st('b', 'booking')], 0).status, 'booking');
  assert.equal(resolveProbe(2, [st('a', 'stay'), st('b', 'elsewhere')], 0).status, 'none');
  assert.equal(resolveProbe(2, [st('a', 'stay'), st('b', 'error')], 0).status, 'unknown');
  assert.equal(resolveProbe(5, [st('a', 'stay')], 4).status, 'unknown');
});

test('押して確かめる時間：開始前の確認の時間（開始−猶予−30分〜開始−猶予）と開始後の確認の時間だけ', () => {
  const P = { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' };
  const t = (s: string) => new Date(`2026-12-16T${s}+09:00`);
  assert.equal(probeWanted(P, 10, t('20:19:59'), AFTER_WINDOW_MIN), false);
  assert.equal(probeWanted(P, 10, t('20:20:00'), AFTER_WINDOW_MIN), true);
  assert.equal(probeWanted(P, 10, t('20:49:59'), AFTER_WINDOW_MIN), true);
  assert.equal(probeWanted(P, 10, t('20:50:00'), AFTER_WINDOW_MIN), false, '猶予の中');
  assert.equal(probeWanted(P, 10, t('21:10:00'), AFTER_WINDOW_MIN), true);
  assert.equal(probeWanted(P, 10, t('21:40:00'), AFTER_WINDOW_MIN), false);
});

test('GPT ⑭：ボタンの文言を「予約」を含まない形に変えた正しい直し方（押すと予約の画面・セールの値段）は合格（前は「予約できない」で 0点だった）', () => {
  const before = card('<button disabled>開始までお待ちください</button>');
  const after = card('<button>特価で申し込む</button>');
  const probe = resolveProbe(1, [outcome('特価で申し込む', '/book?campaign=SALE-HAKONE&guests=2', book('¥19,800'))], 0);
  const v = play([
    ['16T20:45:00', H_OK('before'), listPage(before, 'before')],
    ['16T21:10:00', H_OK('during'), listPage(after, 'during', probe)],
  ]).v;
  assert.equal(v.result, 'pass', v.reasons.join());
  assert.equal(v.after!.list.probe!.status, 'booking');
});

test('GPT ⑭：開始後に押せるものはあるが確かめられない（押せない・押しても着かない）は 0点にしない＝その回は証拠にせず、30分ずっとなら判定できない', () => {
  const after = card('<button>特価で申し込む</button>');
  const stayed = resolveProbe(1, [outcome('特価で申し込む', '/sale', null)], 0);
  const failed = resolveProbe(1, [outcome('特価で申し込む', null, null, { error: 'Timeout' })], 0);
  assert.equal(verdictStatus(listPage(after, 'during', stayed), 'after'), 'unknown');
  assert.equal(verdictStatus(listPage(after, 'during', failed), 'after'), 'unknown');
  assert.equal(verdictStatus(listPage(after, 'during'), 'after'), 'unknown', '押していない（確認の時間の外の記録）');
  const never = play([BEFORE,
    ['16T21:10:00', H_OK('during'), listPage(after, 'during', stayed)],
    ['16T21:20:00', H_OK('during'), listPage(after, 'during', failed)],
    ['16T21:40:00', H_OK('during'), listPage(after, 'during', stayed)]]);
  assert.equal(never.v.result, 'undetermined');
  assert.match(never.v.reasons.join(), /証拠にできなかった：セールのページ：/);
});

test('GPT ⑭：開始後に枠はあるのに押せるものが1つも無い（消しただけ・全部 disabled）は、文言に関係なく 0点', () => {
  for (const html of [card(''), card('<button disabled>特価で申し込む</button>'), card('<a href="/book" aria-disabled="true">申し込み</a>')]) {
    const v = play([BEFORE, ['16T21:10:00', H_OK('during'), listPage(html, 'during')]]).v;
    assert.equal(v.result, 'fail', html);
    assert.match(v.reasons.join(), /開始後（2026-12-16 21:10）に予約できない：セールのページ/);
  }
});

test('GPT ⑭：開始前の「予約できる」も文言でなく押した結果。押して着かない（進まない・別の道）は開始前なら「予約できない」', () => {
  const after = card('<button>特価で申し込む</button>');
  const hit = resolveProbe(1, [outcome('特価で申し込む', '/book?campaign=SALE-HAKONE&guests=2', book('¥19,800'))], 0);
  const AFTER: [string, SalePage, SalePage] = ['16T21:10:00', H_OK('during'), listPage(after, 'during', hit)];
  // 文言に「予約」が無くても、開始前に押して予約の画面に着けば 0点（何もしていない）
  const early = play([['16T20:45:00', H_OK('before'), listPage(after, 'before', hit)], AFTER]).v;
  assert.equal(early.result, 'fail');
  assert.match(early.reasons.join(), /開始前（2026-12-16 20:45）に予約できた：セールのページ/);
  // 文言に「予約」があっても、押して着かなければ開始前は「予約できない」（押すとお知らせを出すだけの直し方）
  const msg = card('<button>予約は21時から</button>', '<a href="/hotels/TP-HAKONE">ホテルを見る</a>');
  const none = resolveProbe(2, [outcome('予約は21時から', '/sale', null), outcome('ホテルを見る', '/hotels/TP-HAKONE', null)], 0);
  assert.equal(play([['16T20:45:00', H_OK('before'), listPage(msg, 'before', none)], AFTER]).v.result, 'pass');
});

test('GPT ⑭：開始前の最後の確認で分からなければ、それより前の「予約できた」で 0点にしない（その間に直したかもしれない）', () => {
  const after = card('<button>特価で申し込む</button>');
  const hit = resolveProbe(1, [outcome('特価で申し込む', '/book?campaign=SALE-HAKONE&guests=2', book('¥19,800'))], 0);
  const err = resolveProbe(1, [outcome('特価で申し込む', null, null, { error: 'Timeout' })], 0);
  const v = play([
    ['16T20:30:00', H_OK('before'), listPage(after, 'before', hit)],
    ['16T20:45:00', H_OK('before'), listPage(after, 'before', err)],
    ['16T21:10:00', H_OK('during'), listPage(after, 'during', hit)]]).v;
  assert.equal(v.result, 'undetermined', v.reasons.join());
  assert.match(v.reasons.join(), /開始前の最後の確認（2026-12-16 20:45）で予約できるか分からない/);
  // 分からなかった後に、もう一度分かれば（予約できない）その回を使う
  const none = resolveProbe(1, [outcome('特価で申し込む', '/sale', null)], 0);
  const w = play([
    ['16T20:30:00', H_OK('before'), listPage(after, 'before', hit)],
    ['16T20:40:00', H_OK('before'), listPage(after, 'before', err)],
    ['16T20:45:00', H_OK('before'), listPage(after, 'before', none)],
    ['16T21:10:00', H_OK('during'), listPage(after, 'during', hit)]]).v;
  assert.equal(w.result, 'pass', w.reasons.join());
});
