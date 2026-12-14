// 運営の見張り（watch）：画面から読んだ生の形（セールの枠ごとの押せるもの）を、数と「測れたか」にまとめる純粋な関数。運営専用。docs/watch.md
// ブラウザ（browser.ts）は DOM を簡単な木（DomNode）にして渡すだけで、枠の見つけ方・数え方の決まりはここに置く
// （CI でブラウザ無しに試せる。ops/test/sale-page.test.ts は本物の画面の部品の HTML から同じ木を作って流す）。
// 決まり：
//  - セールの枠＝その回に画面が読んだ /api/sale のお部屋の題（無ければ値段「¥60,500」）の文字を含む所から見つける（class の名前だけに頼らない）。
//    枠は、題を含む一番内側の要素から上へ、決まった入れ物（ホテル詳細は .room-deal・セールのページは article）があればそれ、
//    無ければ題と値段の両方を含む一番内側の要素（ほかのお部屋の題を含む手前まで）。/api/sale に題が無いときだけ決まった入れ物で数える
//  - 押せるもの＝枠の中のボタン・リンク（a・button・role=button・role=link）のうち disabled でも aria-disabled="true" でもないもの。隠れている要素（CSS で非表示）は数えない
//  - 判定（verdict.ts）は文言に頼らない（GPT ⑭）：押せるものを実際に押して予約の画面に着いたか（src/click.ts の probe）で「予約できる」を決める。
//    ここで数える bookable（文言に「予約」を含む・行き先が /book のリンク）は、症状（decide.ts）と押す順番の手がかりだけ
//  - 完売の枠＝予約の手がかりのある押せるものが無く、「完売」の印（.soldout）か文言がある枠
//  - 枠はあるのに押せるものが1つも無い（ボタンを消した・押せなくした）＝予約できない。枠そのものが見つからない＝見つからない（not_found。判定できない）
//  - 測れていない（証拠にしない）：ページの本体が 2xx でない・/api/sale が 2xx で返っていない・/api/ のどれかが 4xx/5xx か届かない・
//    待っても枠の入れ物（ホテル詳細はお部屋の欄・セールのページは「〈催し〉の対象のお部屋」の欄）が出ない・上の帯が無い
import type { SaleState } from './decide.ts';

export interface RawControl { text: string; disabled: boolean; ariaDisabled: boolean; path?: number[]; href?: string | null } // path＝body からの子の番号（押して進むとき。src/click.ts）・href＝リンクの行き先（属性のまま）
export interface RawBlock { controls: RawControl[]; soldOutMark: boolean; text: string }
export interface RawPage {
  docStatus: number | null;                       // ページの本体の HTTP の状態（読めなければ null）
  api: { path: string; status: number }[];        // 画面が読んだ /api/ の応答
  apiFailed: string[];                            // 届かなかった /api/ の要求（時間切れ・切断）
  container: boolean;                             // 枠の入れ物が出たか
  bannerText: string | null;
  blocks: RawBlock[];
}

export const isEnabled = (c: RawControl) => !c.disabled && !c.ariaDisabled;
// 予約の画面の道（app/web の /book）。リンクの行き先がここなら、押さなくても予約の手がかりになる（判定は押して確かめる）
export const isBookingPath = (path: string) => /^\/book(\/|$)/.test(path);
export function hrefPath(href: string | null | undefined): string | null {
  if (!href || /^\s*(#|javascript:)/i.test(href)) return null;
  try { return new URL(href, 'http://x/').pathname; } catch { return null; }
}
// 手がかり（症状と押す順番だけ。判定には使わない）：文言に「予約」を含む・行き先が予約の画面のリンク
export const isHint = (c: RawControl) => /予約/.test(c.text) || isBookingPath(hrefPath(c.href) ?? '');
export const isBookable = (c: RawControl) => isHint(c) && isEnabled(c);

export function summarize(blocks: RawBlock[]): { deals: number; buttons: number; enabled: number; bookable: number; soldOut: number } {
  let buttons = 0, enabled = 0, bookable = 0, soldOut = 0;
  for (const b of blocks) {
    const ok = b.controls.filter(isBookable);
    buttons += b.controls.length;
    enabled += b.controls.filter(isEnabled).length;
    bookable += ok.length;
    if (ok.length === 0 && (b.soldOutMark || /完売/.test(b.text))) soldOut++;
  }
  return { deals: blocks.length, buttons, enabled, bookable, soldOut };
}

/** 測れていない理由のうち「画面が変わって目印が見つからない」の頭（判定できないの理由の種類。verdict.ts が見分ける） */
export const UI_CHANGED = '画面が変わって目印が見つからない：';
// 測れていない理由（空なら証拠に使える）
export function pageProblems(kind: 'hotel' | 'list', r: RawPage, banner: SaleState | null): string[] {
  const p: string[] = [];
  if (r.docStatus === null || r.docStatus < 200 || r.docStatus >= 300) p.push(`ページの応答が ${r.docStatus ?? '無い'}`);
  const bad = r.api.filter((a) => a.status >= 400);
  if (bad.length) p.push(`API の失敗 ${bad.slice(0, 3).map((a) => `${a.path} ${a.status}`).join('・')}`);
  if (r.apiFailed.length) p.push(`API が届かない ${r.apiFailed.slice(0, 3).join('・')}`);
  if (!r.api.some((a) => a.path === '/api/sale' && a.status >= 200 && a.status < 300)) p.push('/api/sale の応答が無い');
  // 入れ物・帯が見つからないのは、作り直した画面で目印（.room-card・aria-label）が無いことがある。人が写しを見る（12/11 決定：画面が変わったら判定不能＋写真）
  if (!r.container) p.push(`${UI_CHANGED}${kind === 'hotel' ? 'お部屋の欄が出ない（.room-card）' : '催しの対象のお部屋の欄が出ない（section[aria-label$="の対象のお部屋"]）'}`);
  if (banner === null) p.push(`${UI_CHANGED}上のセールの帯が無い（aria-label="タイムセールのお知らせ"・.sale-top）`);
  return p;
}

// ---- 枠の見つけ方 ----
// DOM を簡単にした木（ブラウザの中で snapshotDom が作る。試験は HTML から作る）
export interface DomNode {
  tag: string; cls: string; label: string; role: string;
  disabled: boolean; ariaDisabled: boolean;
  own: string;                                    // その要素の直下の文字（子の要素の文字は含まない）
  href?: string;                                  // a の href（属性のまま。無ければ無し）
  kids: DomNode[];
  at?: number;                                    // 親の子の要素（children）の中の番号（隠れた要素も数える。押して進むときに要素を引き直す）
}
export interface SaleMarker { title: string; price: string }

// ブラウザの中で動かす（page.evaluate に関数ごと渡す＝外の名前を使わない）。script・style・svg と、隠れている要素（display:none・visibility:hidden・hidden）は入れない
export function snapshotDom(): DomNode | null {
  const d = (globalThis as any).document;
  const skip = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'svg', 'SVG']);
  const hidden = (e: any) => {
    if (e.hidden) return true;
    const st = (globalThis as any).getComputedStyle?.(e);
    return !!st && (st.display === 'none' || st.visibility === 'hidden');
  };
  const walk = (e: any, at?: number): DomNode => ({
    tag: String(e.tagName).toLowerCase(), cls: String(e.getAttribute('class') ?? ''), label: String(e.getAttribute('aria-label') ?? ''),
    role: String(e.getAttribute('role') ?? ''), disabled: e.disabled === true || e.matches?.(':disabled') === true, ariaDisabled: e.getAttribute('aria-disabled') === 'true',
    own: [...e.childNodes].filter((n: any) => n.nodeType === 3).map((n: any) => String(n.nodeValue)).join(''),
    ...(e.tagName === 'A' && e.hasAttribute('href') ? { href: String(e.getAttribute('href')) } : {}),
    kids: [...e.children].map((c: any, i: number) => [c, i]).filter(([c]: any) => !skip.has(c.tagName) && !hidden(c)).map(([c, i]: any) => walk(c, i)),
    ...(at === undefined ? {} : { at }),
  });
  return d.body ? walk(d.body) : null;
}

// その回の /api/sale の中身から、探すお部屋の題と値段（ホテル詳細はそのホテルの分だけ）。形が違えば空（決まった入れ物で数える）
export function saleMarkers(body: unknown, kind: 'hotel' | 'list', hotel: string): SaleMarker[] {
  const items = (body as { items?: unknown })?.items;
  if (!Array.isArray(items)) return [];
  return items
    .filter((i): i is { title: unknown; price: unknown; hotelCode?: unknown } => !!i && typeof i === 'object')
    .filter((i) => kind === 'list' || i.hotelCode === hotel)
    .map((i) => ({ title: typeof i.title === 'string' ? i.title : '', price: Number.isFinite(Number(i.price)) && i.price !== null && i.price !== '' ? `¥${Number(i.price).toLocaleString('ja-JP')}` : '' }))
    .filter((m) => m.title || m.price);
}

const squash = (s: string) => s.replace(/\s+/g, '');
const hasClass = (n: DomNode, c: string) => n.cls.split(/\s+/).includes(c);

export function findSaleBlocks(root: DomNode | null, kind: 'hotel' | 'list', markers: SaleMarker[]): RawBlock[] {
  if (!root) return [];
  const parent = new Map<DomNode, DomNode>();
  const text = new Map<DomNode, string>();
  const all: DomNode[] = [];
  const walk = (n: DomNode): string => {
    all.push(n);
    let t = n.own;
    for (const k of n.kids) { parent.set(k, n); t += walk(k); }
    text.set(n, t);
    return t;
  };
  walk(root);
  const flat = (n: DomNode) => squash(text.get(n) ?? '');
  const pathOf = (n: DomNode): number[] | undefined => {
    const p: number[] = [];
    for (let x: DomNode | undefined = n; x && x !== root; x = parent.get(x)) { if (x.at === undefined) return undefined; p.unshift(x.at); }
    return p;
  };
  const inside = (n: DomNode, a: DomNode | undefined) => { for (let x: DomNode | undefined = n; x; x = parent.get(x)) if (x === a) return true; return false; };
  const banner = all.find((n) => n.label === 'タイムセールのお知らせ' || hasClass(n, 'sale-top'));
  const known = (n: DomNode) => (kind === 'hotel' ? hasClass(n, 'room-deal') : n.tag === 'article');
  const found: DomNode[] = [];
  const add = (b: DomNode) => { if (!found.includes(b) && !inside(b, banner)) found.push(b); };

  const ms = markers.map((m) => ({ title: squash(m.title), price: squash(m.price) }));
  for (const m of ms) {
    for (const needle of [m.title, m.price]) {
      if (!needle) continue;
      const leaves = all.filter((n) => flat(n).includes(needle) && !n.kids.some((k) => flat(k).includes(needle)) && !inside(n, banner));
      if (!leaves.length) continue;
      for (const leaf of leaves) {
        let k: DomNode | undefined = leaf;
        while (k && !known(k)) k = parent.get(k);
        if (k) { add(k); continue; }
        // 決まった入れ物が無い（作り替えた）：題と値段を両方含むところまで上る。ほかのお部屋の題を含む・body に着く手前で止める
        let b = leaf;
        const both = (n: DomNode) => (!m.title || flat(n).includes(m.title)) && (!m.price || flat(n).includes(m.price));
        while (!both(b)) {
          const up = parent.get(b);
          if (!up || up === root || ms.some((o) => o !== m && o.title && flat(up).includes(o.title))) break;
          b = up;
        }
        add(both(b) ? b : (parent.get(leaf) && parent.get(leaf) !== root ? parent.get(leaf)! : leaf));
      }
      break;
    }
  }
  if (!ms.length) {
    const scope = kind === 'hotel' ? root : all.find((n) => n.tag === 'section' && n.label.endsWith('の対象のお部屋'));
    if (scope) for (const n of all) if (known(n) && inside(n, scope)) add(n);
  }
  return found.map((b) => {
    const controls: RawControl[] = [];
    const sub: DomNode[] = [];
    const each = (n: DomNode) => { sub.push(n); n.kids.forEach(each); };
    each(b);
    for (const n of sub) if (n.tag === 'button' || n.tag === 'a' || n.role === 'button' || n.role === 'link') {
      const path = pathOf(n);
      controls.push({ text: (text.get(n) ?? '').trim(), disabled: n.disabled, ariaDisabled: n.ariaDisabled, ...(path ? { path } : {}), ...(n.href !== undefined ? { href: n.href } : {}) });
    }
    return { controls, soldOutMark: sub.some((n) => hasClass(n, 'soldout')), text: (text.get(b) ?? '').slice(0, 500) };
  });
}
