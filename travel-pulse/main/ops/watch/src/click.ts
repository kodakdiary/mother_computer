// 運営の見張り（watch）：タイムセールの判定の「押して進む」確かめ（開始後の確認だけ）。AWS・DB に触らない純粋な関数（test/click.test.ts）。運営専用。docs/watch.md 2.
// 決まり（12/10）：
//  - 開始後の確認の時間（開始＋猶予〜開始＋猶予＋AFTER_WINDOW_MIN 分・終了まで）だけ、予約できるページごとに、セールの枠の最初の押せる予約のボタンを押す
//  - 進んだ先（予約の画面）に、その回の /api/sale のセールの値段（URL の campaign のお部屋。無ければそのページのお部屋）が出ていれば ok
//  - 予約は確定しない（入力の画面で止まる。ブラウザは POST /api/reservations を送らせない＝src/browser.ts）
//  - ok でない：予約の画面に着いたのに値段が違う（通常の値段・別の値段）＝wrong_price・予約の画面がエラー＝error。どちらも判定は 0点（verdict.ts）
//  - 測れていない（unmeasured）：押しても予約の画面に進まない・押せなかった（見張りの側の失敗・時間切れ）・API が 5xx／408／429 か届かない・セールの値段が分からない。
//    その回は証拠にせず次の回を待つ（30分の中に測れなければ「判定できない」）
//  - 「予約できる」は文言で決めない（GPT ⑭。12/10）：枠の中の押せるもの（リンク・ボタン）を順に押し、予約の画面（/book）に着いたものがあれば予約できる。
//    開始前の確認の時間（開始−猶予−BEFORE_WINDOW_MIN 分〜開始−猶予）と開始後の確認の時間に押す（probeWanted）。
//    押す順番は手がかり（行き先が /book・文言に「予約」）を先に、1ページ MAX_PROBES 個まで。予約の画面に着いたらそこで止めて値段を確かめる（judgeBooking）
//  - 1つずつの結果（ProbeOutcome）：booking＝予約の画面に着いた・stay＝押しても道が変わらない・elsewhere＝予約の画面でない別の道へ進んだ・error＝押せなかった（見張りの側）
//  - ページのまとめ（PageProbe）：booking＝どれかが着いた・none＝押せるものを全部押して、どれも着かない（押せなかったものが無い）・unknown＝押せなかった・押しきれなかった
//    判定での使い方は verdict.ts（none は開始前なら「予約できない」、開始後は分からない＝その回は証拠にしない）
import type { DomNode, RawBlock, RawControl } from './page.ts';
import { hrefPath, isBookable, isBookingPath, isEnabled, isHint } from './page.ts';

export type ClickStatus = 'ok' | 'wrong_price' | 'error' | 'unmeasured';
export interface ClickResult {
  status: ClickStatus;
  reason: string;               // 人が読む理由（名前・メールは入らない。値段とページの道だけ）
  expected: number | null;      // セールの値段（/api/sale）
  shown: number[];              // 予約の画面に出た値段（合計の欄。無ければ画面全体）
  url: string | null;           // 進んだ先の道（/book?campaign=…）
  shot: string | null;
}

// 予約の画面の読み取り（ブラウザが作る生の形）
export interface RawBooking {
  error: string | null;         // 押せなかった・時間切れ等（見張りの側。例外の文）
  fromPath: string;             // 押す前のページの道
  url: string | null;           // 押した後の URL（道と ? の後）
  api: { path: string; status: number }[];
  apiFailed: string[];
  root: DomNode | null;
}

export interface SaleItemLite { code: string; title: string; hotelCode: string; price: number }

const MIN = 60_000;

// 開始後の確認の時間か（verdict.ts の updateVerdict が開始後の証拠を取る時間と同じ）
export function clickWanted(period: { start: string; end: string }, graceMin: number, now: Date, afterWindowMin: number): boolean {
  const s = Date.parse(period.start), e = Date.parse(period.end), t = now.getTime();
  return t >= s + graceMin * MIN && t < Math.min(e, s + (graceMin + afterWindowMin) * MIN);
}
// 押して確かめる時間か：開始前の確認の時間（開始−猶予−beforeWindowMin〜開始−猶予）か、開始後の確認の時間
export const BEFORE_WINDOW_MIN = 30;
export function probeWanted(period: { start: string; end: string }, graceMin: number, now: Date, afterWindowMin: number, beforeWindowMin = BEFORE_WINDOW_MIN): boolean {
  const s = Date.parse(period.start), t = now.getTime();
  return (t >= s - (graceMin + beforeWindowMin) * MIN && t < s - graceMin * MIN) || clickWanted(period, graceMin, now, afterWindowMin);
}

// ---- 押して確かめる（probe） ----
export const MAX_PROBES = 4;
export type ProbeKind = 'booking' | 'stay' | 'elsewhere' | 'error';
export interface ProbeOutcome { text: string; kind: ProbeKind; url: string | null; reason: string; click?: ClickResult }
export interface PageProbe {
  status: 'booking' | 'none' | 'unknown';
  reason: string;
  enabled: number;               // 枠の中の押せるものの数
  tried: ProbeOutcome[];         // 押した順の結果（名前・メールは入らない。文言と道だけ）
  click?: ClickResult;           // 予約の画面に着いたときの値段の確かめ
}

// 押す順番：押せるもの（道が分かるもの）のうち、行き先が /book のリンク → 文言に「予約」 → ボタン → ほかのリンク。上限 MAX_PROBES
export function probeOrder(blocks: RawBlock[], max = MAX_PROBES): { order: RawControl[]; enabled: number; skipped: number } {
  const all = blocks.flatMap((b) => b.controls).filter(isEnabled);
  const rank = (c: RawControl) => (isBookingPath(hrefPath(c.href) ?? '') ? 0 : isHint(c) ? 1 : c.href == null ? 2 : 3);
  const withPath = all.filter((c) => c.path).map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map((x) => x.c);
  const order = withPath.slice(0, max);
  return { order, enabled: all.length, skipped: all.length - order.length };
}

// 押した後の道から、1つの結果を決める（予約の画面なら値段も確かめる）
export function classifyProbe(text: string, raw: RawBooking, saleBody: unknown, kind: 'hotel' | 'list', hotel: string, shot: string | null = null): ProbeOutcome {
  if (raw.error) return { text, kind: 'error', url: raw.url, reason: `押せなかった（見張りの側：${raw.error.replace(/\s+/g, ' ').slice(0, 120)}）` };
  if (!raw.url) return { text, kind: 'error', url: null, reason: '押した後の道が読めない' };
  let path = '';
  try { path = new URL(raw.url, 'http://x').pathname; } catch { return { text, kind: 'error', url: raw.url, reason: '押した後の道が読めない' }; }
  const onBooking = isBookingPath(path) || (!!raw.root && findAll(raw.root, (x) => hasClass(x, 'summary__total')).length > 0);
  if (onBooking) return { text, kind: 'booking', url: raw.url, reason: '予約の画面に着いた', click: judgeBooking(raw, saleBody, kind, hotel, shot) };
  if (path === raw.fromPath) return { text, kind: 'stay', url: raw.url, reason: '押しても道が変わらない' };
  return { text, kind: 'elsewhere', url: raw.url, reason: `予約の画面でない道へ進んだ（${path}）` };
}

// ページのまとめ
export function resolveProbe(enabled: number, tried: ProbeOutcome[], skipped: number): PageProbe {
  const hit = tried.find((o) => o.kind === 'booking');
  if (hit) return { status: 'booking', reason: `「${hit.text.slice(0, 30)}」を押して予約の画面に着いた`, enabled, tried, click: hit.click };
  const err = tried.filter((o) => o.kind === 'error');
  if (err.length) return { status: 'unknown', reason: `押せなかったものがある（${err[0]!.reason}）`, enabled, tried };
  if (skipped > 0) return { status: 'unknown', reason: `押せるものが ${enabled} 個あり、${tried.length} 個しか押していない（数の上限 ${MAX_PROBES}・時間の上限・道が分からないもの）`, enabled, tried };
  return { status: 'none', reason: `押せるもの ${enabled} 個を全部押して、どれも予約の画面に着かない（${tried.map((o) => o.reason).slice(0, 2).join('・')}）`, enabled, tried };
}

// 押すボタン：最初の枠の最初の押せる予約のボタン（道が分かるものだけ）
export function firstBookable(blocks: RawBlock[]): { path: number[]; text: string } | null {
  for (const b of blocks) for (const c of b.controls) if (isBookable(c) && c.path) return { path: c.path, text: c.text };
  return null;
}

export function saleItems(body: unknown): SaleItemLite[] {
  const items = (body as { sale?: { items?: unknown }; items?: unknown })?.sale?.items ?? (body as { items?: unknown })?.items;
  if (!Array.isArray(items)) return [];
  return items
    .filter((i): i is Record<string, unknown> => !!i && typeof i === 'object')
    .map((i) => ({ code: String(i.code ?? ''), title: String(i.title ?? ''), hotelCode: String(i.hotelCode ?? ''), price: Number(i.price) }))
    .filter((i) => i.code && Number.isFinite(i.price) && i.price > 0);
}

// 画面の値段（¥12,345・￥12,345・12,345円）
export function yenAmounts(s: string): number[] {
  const out: number[] = [];
  for (const m of s.matchAll(/[¥￥]\s*([0-9][0-9,]*)|([0-9][0-9,]*)\s*円/g)) {
    const n = Number((m[1] ?? m[2])!.replace(/,/g, ''));
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return out;
}

const textOf = (n: DomNode): string => n.own + n.kids.map(textOf).join('');
const hasClass = (n: DomNode, c: string) => n.cls.split(/\s+/).includes(c);
function findAll(n: DomNode, f: (x: DomNode) => boolean, out: DomNode[] = []): DomNode[] { if (f(n)) out.push(n); n.kids.forEach((k) => findAll(k, f, out)); return out; }

// 予約の画面に出た値段：合計の欄（class に summary__total）があればそこ、無ければ画面全体（上のセールの帯は除く）
export function bookingAmounts(root: DomNode | null): { amounts: number[]; where: 'total' | 'page' } {
  if (!root) return { amounts: [], where: 'page' };
  const total = findAll(root, (x) => hasClass(x, 'summary__total'));
  if (total.length) return { amounts: total.flatMap((x) => yenAmounts(textOf(x))), where: 'total' };
  const strip = (n: DomNode): DomNode => ({ ...n, kids: n.kids.filter((k) => !(k.label === 'タイムセールのお知らせ' || hasClass(k, 'sale-top'))).map(strip) });
  return { amounts: yenAmounts(textOf(strip(root))), where: 'page' };
}

const yen = (n: number) => `¥${n.toLocaleString('ja-JP')}`;

// 予約の画面の確かめ。kind・hotel は押したページ（セールの値段を URL から決められないときの手がかり）
export function judgeBooking(raw: RawBooking, saleBody: unknown, kind: 'hotel' | 'list', hotel: string, shot: string | null = null): ClickResult {
  const r = (status: ClickStatus, reason: string, expected: number | null = null, shown: number[] = []): ClickResult => ({ status, reason, expected, shown, url: raw.url, shot });
  if (raw.error) return r('unmeasured', `押して進めなかった（見張りの側：${raw.error.replace(/\s+/g, ' ').slice(0, 120)}）`);
  const bad = raw.api.filter((a) => a.status >= 500 || a.status === 408 || a.status === 429);
  if (bad.length) return r('unmeasured', `予約の画面の API が一時の失敗 ${bad.slice(0, 3).map((a) => `${a.path} ${a.status}`).join('・')}`);
  if (raw.apiFailed.length) return r('unmeasured', `予約の画面の API が届かない ${raw.apiFailed.slice(0, 3).join('・')}`);
  const items = saleItems(saleBody);
  let campaign: string | null = null;
  let path = '';
  try { const u = new URL(raw.url ?? '', 'http://x'); campaign = u.searchParams.get('campaign'); path = u.pathname; } catch { /* 下で扱う */ }
  const mine = kind === 'hotel' ? items.filter((i) => i.hotelCode === hotel) : items;
  const target = (campaign ? items.find((i) => i.code === campaign) : undefined) ?? (mine.length === 1 ? mine[0] : undefined);
  const expected = target?.price ?? null;
  // 進まない：見張り・ブラウザの一時の失敗とチームの不具合を見分けられないので 0点にしない（次の回を待つ。30分ずっとなら判定できない＝人が写しを見る）
  if (!raw.url || path === raw.fromPath) return r('unmeasured', '押しても予約の画面に進まない（写しを人が確かめる）', expected);
  const apiErr = raw.api.filter((a) => a.status >= 400);
  const { amounts, where } = bookingAmounts(raw.root);
  if (expected === null) {
    // セールの値段が分からない：URL の campaign が今のセールに無い（別の催し・通常の予約に進んだ）なら値段が違う、/api/sale が読めていないなら測れていない
    if (!items.length) return r('unmeasured', 'セールの値段が分からない（/api/sale のお部屋が読めない）', null, amounts);
    if (!amounts.length) return r('error', `予約の画面がエラー（値段が出ない${apiErr.length ? `・API ${apiErr.slice(0, 2).map((a) => `${a.path} ${a.status}`).join('・')}` : ''}）`, null, amounts);
    return r('wrong_price', `予約の画面がセールのお部屋でない（${campaign ? `催し ${campaign}` : '通常の予約'}・表示 ${amounts.slice(0, 3).map(yen).join('・')}）`, null, amounts);
  }
  if (!amounts.length) {
    return r('error', `予約の画面がエラー（値段が出ない${apiErr.length ? `・API ${apiErr.slice(0, 2).map((a) => `${a.path} ${a.status}`).join('・')}` : ''}）`, expected, amounts);
  }
  if (amounts.includes(expected)) return r('ok', `予約の画面にセールの値段 ${yen(expected)}（${where === 'total' ? '合計の欄' : '画面'}）`, expected, amounts);
  return r('wrong_price', `予約の画面の値段がセールの値段でない（表示 ${amounts.slice(0, 3).map(yen).join('・')}・セール ${yen(expected)}）`, expected, amounts);
}
