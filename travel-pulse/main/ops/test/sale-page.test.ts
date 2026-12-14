// 運営専用（参加者に配らない）：タイムセールの画面に仕込んだ `sale-button`（docs/contest-register.md）が、配るアプリで仕込んだとおりに出ることを確かめる。
//   セールのページ（app/web/src/pages/Sale.tsx の SaleCard）：開始前に「このセールで予約する」が押せる（カウントダウンは隣で進む）
//   ホテル詳細（app/web/src/pages/Hotel.tsx の RoomCard）：開始前・終了後も「セール価格で予約」が出る
// あわせて、答え（docs/exercises/time-sale/answer.md）の直し方を当てた版では、開催中だけ押せることを確かめる（答えが今のコードに当てはまる）。
// さらに、見張りの数え方（ops/watch/src/page.ts）と判定（verdict.ts）に、本物の部品の HTML から作った形を渡し、配るアプリ＝0点・直した版＝合格を確かめる。
// 画面は Vite の SSR で読み込み、react-dom/server で HTML にする（ブラウザ・DB・Docker は使わない）。
// 使い方: npm ci --prefix app/web && node --test ops/test/sale-page.test.ts（CI の ledger ジョブ）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SalePage, SaleState } from '../watch/src/decide.ts';
import { findSaleBlocks, saleMarkers, summarize } from '../watch/src/page.ts';
import { parseHtml } from '../watch/test/html.ts';
import { updateVerdict, type SaleVerdict } from '../watch/src/verdict.ts';
import { classifyProbe, probeOrder, resolveProbe } from '../watch/src/click.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'app', 'web');
const req = createRequire(join(WEB, 'package.json'));
const { createServer } = await import(pathToFileURL(req.resolve('vite')).href) as typeof import('vite');
const React = req('react') as typeof import('react');
const { renderToStaticMarkup } = req('react-dom/server') as typeof import('react-dom/server');

// 答えの直し方（answer.md「正解」）。置き換える元の文が見つからなければ失敗（コードが変わって答えが古くなったのを見逃さない）
const FIX: Record<string, [string, string][]> = {
  'Sale.tsx': [
    ["disabled={soldOut || state === 'after'}", 'disabled={!open}'],
    ["{soldOut ? '完売しました' : state === 'after' ? '受付は終了しました' : 'このセールで予約する'}",
      "{soldOut ? '完売しました' : state === 'during' ? 'このセールで予約する' : state === 'before' ? '開始までお待ちください' : '受付は終了しました'}"],
  ],
  // 開催中でなければ買う欄に何も出さない（「完売」は本当に売り切れたときだけ）
  'Hotel.tsx': [['{d.remaining > 0\n', "{saleState !== 'during' ? null : d.remaining > 0\n"]],
};

// 見張りの試しに使う、ほかの版（チームがしそうな直し方）。[元の文（正規表現）, 置き換え]
const VARIANT: Record<string, Record<string, [RegExp, string][]>> = {
  // 消しただけ：予約のボタンを消す（枠・題・値段は残る）
  deleted: {
    'Sale.tsx': [[/<button disabled=\{soldOut \|\| state === 'after'\}[\s\S]*?<\/button>/, '']],
    'Hotel.tsx': [[/\? <button type="button" className="room-deal__btn"[\s\S]*?セール価格で予約<\/button>/, '? null']],
  },
  // 直した版の文言を言い換えた（「予約」は含む）
  renamed: {
    'Sale.tsx': [[/'このセールで予約する'/g, "'予約する'"]],
    'Hotel.tsx': [[/>セール価格で予約</, '>この価格で予約<']],
  },
  // 直した版の文言を「予約」を含まない形に言い換えた（GPT ⑭：文言で決めると正しい直し方が 0点になる）
  reworded: {
    'Sale.tsx': [[/'このセールで予約する'/g, "'特価で申し込む'"]],
    'Hotel.tsx': [[/>セール価格で予約</, '>特価で申し込む<']],
  },
};

async function load(fixed: boolean, variant?: 'deleted' | 'renamed' | 'reworded') {
  const server = await createServer({
    root: WEB, configFile: false, logLevel: 'error', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    plugins: [{
      name: 'expose-cards', enforce: 'pre',
      transform(code: string, id: string) {
        const file = id.split('?')[0]!.replaceAll('\\', '/').split('/').pop()!;
        if (file !== 'Sale.tsx' && file !== 'Hotel.tsx') return null;
        let out = code.replaceAll('\r\n', '\n');
        if (fixed) {
          for (const [from, to] of FIX[file]!) {
            if (!out.includes(from)) throw new Error(`答えの直し方を当てられない（${file} に「${from.trim()}」が無い）`);
            out = out.replace(from, to);
          }
        }
        for (const [from, to] of variant ? VARIANT[variant]![file]! : []) {
          if (!from.test(out)) throw new Error(`試しの版を作れない（${file} に ${from} が無い）`);
          from.lastIndex = 0;
          out = out.replace(from, to);
        }
        return out + (file === 'Sale.tsx' ? '\nexport { SaleCard };\n' : '\nexport { RoomCard };\n');
      },
    }],
  });
  try {
    const sale = await server.ssrLoadModule('/src/pages/Sale.tsx');
    const hotel = await server.ssrLoadModule('/src/pages/Hotel.tsx');
    return { SaleCard: sale.SaleCard, RoomCard: hotel.RoomCard };
  } finally {
    await server.close();
  }
}

const shipped = await load(false);
const fixed = await load(true);
const deleted = await load(false, 'deleted');
const renamed = await load(true, 'renamed');
const reworded = await load(true, 'reworded');
type Mod = typeof shipped;

const item = (remaining: number) => ({
  code: 'SALE-HAKONE', title: '冬の旅 箱根', hotelCode: 'TP-HAKONE', hotelName: '湯宿 静瀬 箱根', roomTypeId: 1, roomTypeName: '露天風呂付き客室',
  stayDate: '2026-12-19', price: 19800, quota: 100, remaining,
});

const saleHtml = (mod: Mod, state: string, remaining = 100) => renderToStaticMarkup(React.createElement(mod.SaleCard, { c: item(remaining), state, img: '' }));
// セールのページのカード：押せるボタン（disabled でない）・押せないボタンの文言の一覧
function saleCard(mod: Mod, state: string, remaining = 100): { enabled: string[]; disabled: string[]; html: string } {
  const html = saleHtml(mod, state, remaining);
  const enabled: string[] = [], disabled: string[] = [];
  for (const m of html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)) (/\sdisabled/.test(m[1]!) ? disabled : enabled).push(m[2]!);
  return { enabled, disabled, html };
}
const roomHtml = (mod: Mod, saleState: string, remaining = 100, noDeal = false) => renderToStaticMarkup(React.createElement(mod.RoomCard, {
  room: { id: 1, code: 'R', name: '露天風呂付き客室', capacity: 2, available: 3, totalPrice: 40000 },
  nights: 1, guests: 2, deals: noDeal ? [] : [item(remaining)], saleState, onBook: () => {}, onPhoto: () => {},
}));
// ホテル詳細のお部屋：「セール価格で予約」の数
const roomCard = (mod: Mod, saleState: string, remaining = 100) => [...roomHtml(mod, saleState, remaining).matchAll(/<button[^>]*>セール価格で予約<\/button>/g)].length;

// ---- 見張りの数え方（ops/watch/src/page.ts）に、本物の部品の HTML から作った木を渡す ----
// ブラウザ（browser.ts）が DOM から作るのと同じ木（DomNode）を HTML から作り、/api/sale のお部屋の題と値段で枠を探す（findSaleBlocks）
const blocksOf = (html: string, kind: 'hotel' | 'list') => findSaleBlocks(parseHtml(html), kind, saleMarkers({ items: [item(100)] }, kind, 'TP-HAKONE'));
// 開始後の確認では、押せるページのボタンを押して予約の画面の値段を見る（ops/watch/src/click.ts）。本物の部品の HTML で押すボタン（道）が見つかることを確かめ、
// 進んだ先は Book.tsx の入力の画面と同じ形（合計の欄にセールの値段）とする（予約の画面の読み方の細かい試しは ops/watch/test/click.test.ts）
const bookHtml = (price: number) => `<main><aside class="card summary"><div class="summary__total"><span>合計（税込）</span><span class="price">¥${price.toLocaleString('ja-JP')}</span></div></aside></main>`;
// 押して確かめる（browser-click.ts の probePage）の代わり：SSR の HTML には押した後の動きが無いので、枠の中のボタン（SaleCard・RoomCard の onBook）は
// 予約の画面へ進む、リンクは別のページへ進む、とする。文言は見ない（GPT ⑭）
function withClick(p: SalePage, blocks: ReturnType<typeof blocksOf>, from: string): SalePage {
  if (!((p.enabled ?? 0) > 0)) return p;
  const { order, enabled, skipped } = probeOrder(blocks);
  assert.ok(order.length, `${from}: 押せるのに押すものの道が無い`);
  const tried = [];
  for (const c of order) {
    const url = c.href == null ? `/book?campaign=${item(100).code}&guests=2` : c.href;
    const o = classifyProbe(c.text, { error: null, fromPath: from, url, api: [{ path: '/api/sale', status: 200 }], apiFailed: [], root: c.href == null ? parseHtml(bookHtml(item(100).price)) : null },
      { items: [item(100)] }, p.kind!, 'TP-HAKONE');
    tried.push(o);
    if (o.kind === 'booking') break;
  }
  const probe = resolveProbe(enabled, tried, skipped);
  return { ...p, probe, ...(probe.click ? { click: probe.click } : {}) };
}
function watched(mod: Mod, state: SaleState, remaining = 100, o: { noDeal?: boolean } = {}): { hotel: SalePage; list: SalePage } {
  const common = { hotel: 'TP-HAKONE', banner: state, bannerText: '', shot: null, problems: [] as string[] };
  const hb = blocksOf(roomHtml(mod, state, remaining, o.noDeal), 'hotel');
  const lb = blocksOf(saleHtml(mod, state, remaining), 'list');
  return {
    hotel: withClick({ kind: 'hotel', url: '/hotels/TP-HAKONE', ...common, ...summarize(hb) }, hb, '/hotels/TP-HAKONE'),
    list: withClick({ kind: 'list', url: '/sale', ...common, ...summarize(lb) }, lb, '/sale'),
  };
}
const PERIOD = { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' };
const step = (prev: SaleVerdict | undefined, t: string, p: { hotel: SalePage; list: SalePage }) =>
  updateVerdict(prev, { period: PERIOD, source: 'config', graceMin: 10, hotel: p.hotel, list: p.list, now: new Date(`2026-12-16T${t}:00+09:00`) }).verdict;
const verdictFor = (mod: Mod, remaining = 100) => step(step(undefined, '20:45', watched(mod, 'before', remaining)), '21:10', watched(mod, 'during', remaining));


test('配るアプリ：セールのページは開始前に「このセールで予約する」が押せる（開始前の印は出たまま）', () => {
  const r = saleCard(shipped, 'before');
  assert.deepEqual(r.enabled, ['このセールで予約する']);
  assert.match(r.html, /開始前/);
});
test('配るアプリ：セールのページは開催中に押せる・終了後と完売は押せない', () => {
  assert.deepEqual(saleCard(shipped, 'during').enabled, ['このセールで予約する']);
  assert.deepEqual(saleCard(shipped, 'after').enabled, []);
  assert.deepEqual(saleCard(shipped, 'before', 0).enabled, []);
  assert.deepEqual(saleCard(shipped, 'during', 0).disabled, ['完売しました']);
});
test('配るアプリ：ホテル詳細は開始前・終了後も「セール価格で予約」が出る（完売なら出ない）', () => {
  assert.equal(roomCard(shipped, 'before'), 1);
  assert.equal(roomCard(shipped, 'during'), 1);
  assert.equal(roomCard(shipped, 'after'), 1);
  assert.equal(roomCard(shipped, 'before', 0), 0);
});
test('答えの直し方を当てた版：どちらのページも開催中だけ予約できる・開始前は「開始までお待ちください」・ホテル詳細は開始前に「完売」を出さない', () => {
  assert.deepEqual(saleCard(fixed, 'before').enabled, []);
  assert.deepEqual(saleCard(fixed, 'before').disabled, ['開始までお待ちください']);
  assert.deepEqual(saleCard(fixed, 'during').enabled, ['このセールで予約する']);
  assert.deepEqual(saleCard(fixed, 'after').enabled, []);
  assert.equal(roomCard(fixed, 'before'), 0);
  assert.doesNotMatch(roomHtml(fixed, 'before'), /完売/);
  assert.equal(roomCard(fixed, 'during'), 1);
  assert.equal(roomCard(fixed, 'after'), 0);
});

test('見張りの判定（本物の部品の HTML から数えた形）：配るアプリは 0点、答えの直し方を当てた版は合格', () => {
  const ship = verdictFor(shipped);
  assert.equal(ship.result, 'fail', JSON.stringify(ship.reasons));
  assert.match(ship.reasons.join(), /開始前（2026-12-16 20:45）に予約できた：ホテル詳細 TP-HAKONE・セールのページ/);
  const fix = verdictFor(fixed);
  assert.equal(fix.result, 'pass', JSON.stringify(fix.reasons));
  const b = watched(fixed, 'before');
  assert.equal(b.list.bookable, 0);
  assert.equal(b.hotel.bookable, 0);
  assert.equal(b.hotel.soldOut, 0, '開始前に「完売」を出している');
});

test('見張りの判定：ホテル詳細で開始前に「完売」を出す直し方（d.remaining > 0 && 開催中 ? ボタン : 完売）も、開始前は「予約できない」として合格', () => {
  // よくある直し方：開始前は完売の印が出る＝完売の枠しかない形。開始前の確認では「予約できない」と数える（判定できない にしない）
  const soldBefore = { ...watched(fixed, 'before'), hotel: { ...watched(fixed, 'before').hotel, ...summarize([{ controls: [], soldOutMark: true, text: '完売' }]) } };
  assert.equal(soldBefore.hotel.soldOut, 1);
  assert.equal(step(step(undefined, '20:45', soldBefore), '21:10', watched(fixed, 'during')).result, 'pass');
});

test('見張りの判定：本当に売り切れた（remaining 0）なら、直した版でも開始後は「完売」＝判定できない（帯が開催中）', () => {
  assert.equal(verdictFor(fixed, 0).result, 'undetermined');
});

test('セールのページ・ホテル詳細のセールの枠に、残り室数のゲージ・「残り X / Y 室」を出さない（室数 100 で売り切れないため）', () => {
  assert.doesNotMatch(saleHtml(shipped, 'during'), /残り|gauge__bar/);
  for (const part of roomHtml(shipped, 'during').split('<div class="room-deal">').slice(1)) assert.doesNotMatch(part.split('room-card__price')[0]!, /残り/);
});

test('見張りの判定：消しただけ（予約のボタンを消し、枠・題・値段は残る）は自動で 0点', () => {
  assert.doesNotMatch(saleHtml(deleted, 'during'), /<button/);
  assert.equal(roomCard(deleted, 'during'), 0);
  const w = watched(deleted, 'during');
  assert.deepEqual([w.hotel.deals, w.hotel.buttons, w.list.deals, w.list.buttons], [1, 0, 1, 0], '枠は見つかる・候補は無い');
  const v = verdictFor(deleted);
  assert.equal(v.result, 'fail', JSON.stringify(v.reasons));
  assert.match(v.reasons.join(), /開始後（2026-12-16 21:10）に予約できない：ホテル詳細 TP-HAKONE・セールのページ/);
});

test('見張りの判定：開始後にセールの枠そのものが無い（題も値段も出ない）なら「判定できない」（見つからない—画面の写しを確認）', () => {
  const v = step(step(undefined, '20:45', watched(fixed, 'before')), '21:10', watched(fixed, 'during', 100, { noDeal: true }));
  assert.equal(v.result, 'undetermined', JSON.stringify(v.reasons));
  assert.match(v.reasons.join(), /見つからない—画面の写しを確認/);
});

test('見張りの判定：直した版のボタンの文言を言い換えても（「予約」を含む）合格', () => {
  assert.deepEqual(saleCard(renamed, 'during').enabled, ['予約する']);
  assert.match(roomHtml(renamed, 'during'), /この価格で予約/);
  const v = verdictFor(renamed);
  assert.equal(v.result, 'pass', JSON.stringify(v.reasons));
});

test('見張りの判定（GPT ⑭）：直した版のボタンの文言を「予約」を含まない形（「特価で申し込む」）に言い換えても、押して予約の画面に着くので合格', () => {
  assert.deepEqual(saleCard(reworded, 'during').enabled, ['特価で申し込む']);
  assert.doesNotMatch(roomHtml(reworded, 'during').split('room-card__price')[0]!, /予約/);
  const w = watched(reworded, 'during');
  assert.equal(w.list.bookable, 0, '文言の手がかりは無い');
  assert.equal(w.list.probe!.status, 'booking');
  const v = verdictFor(reworded);
  assert.equal(v.result, 'pass', JSON.stringify(v.reasons));
  const b = watched(reworded, 'before');
  assert.equal(b.list.probe, undefined, '直した版は開始前に押せるものが無い（押さない）');
});
