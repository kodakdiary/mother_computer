// 画面の判定（組3：biz-06・07・09・12・14）の部品。lib.ts（組2の共通の部品）の上に、ブラウザでログインして画面を操作する口だけを足す。
// 運営専用・参加者に配らない。設計は docs/contest-catalog.md の C.・E.。
//
// ■ 入口：lib.ts と同じ ops/.out/judge/<チーム>/login.json を読む（git に入らない）。画面は既定で base（ALB 直・運営の IP から）を開く。
//   入口のパスワード（CloudFront の Basic 認証）を通して開くときは、login.json に次を足す（API は今までどおり base＝ALB 直）：
//     "edge": { "base": "https://xxxx.cloudfront.net", "user": "<入口の ID>", "password": "<入口のパスワード>" }
// ■ ログイン：判定の事業者 POCKESTAY は lib.ts と同じ審査用ユーザー（judge-pockestay。ops/judge-logins.sh が login.json に書く）。画面の Cognito のログインの欄に入れる
//   （画面は参加者と同じ画面のクライアント＝トークン10分・切れる前に自動で延ばす。締め切り後も審査用は止まらない）。
// ■ ブラウザ：playwright-core を依存に入れず NODE_PATH で渡す（app/web/scripts/screen-check と同じ）。既定は Edge（JUDGE_BROWSER=chromium で Playwright の Chromium）。
//   型は入れない（ops/judge の型検査は DOM・playwright の型を持たない）ので any で受ける。
// ■ ctx.ui：run-checks.ts が uiAccess(<チーム>) を ctx に付ける。手元の証明（proof/run.mjs）はまねの環境の分を付ける。無ければ判定不能。
//   login.json の edge の形が違っても API の判定は流す（ctx.uiError に理由を入れ、画面の判定だけ判定不能）
// ■ 在庫を戻す基準（X9＝12/10 決定）：その回が変える直前の値（lib.ts の snapshotInventory。変えるマスだけ・戻す先を restore-pending.json に書いてから変える）。
//   prepared.json は初めて見た値の記録として残すだけ（戻す先には使わない）。後片付けが残ったら同じものを触る後の判定は流さない（run-checks.ts）
// ■ 画面の書き込み（uiWrite）：判定の対象の保存・送信の応答が返らない・5xx なら例外＝判定不能（環境の不調を参加者の不合格にしない）。
//   送られなかった（保存できなくした直し）は null を返し、各判定が API の結果で不合格にする
// ■ ブラウザの確認・警告（confirm・alert）は受け入れて閉じ、alert の文は「失敗の表示」として dialogs(page) で読める
// ■ variants の file は app/web/src からの相対（組2の API の問題は app/api/src からの相対）。
// ■ 画面が変わったとき（12/11 決定：参加者は画面を自由に作り直してよい。判定は画面が変わったら判定不能＋写真で人が決める）：
//   目印（クラス名・ボタンの文字・欄）が見つからない＝UiChanged（Playwright の要素の待ちの時間切れも同じ扱い。ページの読み込み〔goto〕の時間切れは環境の不調）。
//   各判定の catch は uiStopped を呼ぶ：目印が見つからないなら、開いていたページの写真（全体・ログインの欄は塗る）と URL・HTML の要約（トークンらしきもの・パスワードを除く）を
//   <ctx.evidenceDir>/<判定>/<時刻>/ に残し、SKIP（理由の種類 ui_changed）にする。ほかの例外は今までどおり判定不能（env）。
//   目印は変わりにくいものを優先する（role・aria-label・label の文字・URL・API の結果）。「画面はあるのにその機能が無い」（隠すだけの直し）は今までどおり不合格。
//   「目印は見つからないが、中身（料金の ¥ など）は画面に出ている」は判定不能にする（不合格にしない）
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { addDays, type Ctx, type Judge, readLogin, type Role, ROLES, ROOT, sleep } from './lib.ts';
// 在庫の読み書き・初めて見た値の記録は lib.ts に移した（API だけの biz-08 も同じ戻し方にする。X9）
export { type Baseline, fileBaseline, type InvValue, inventoryDay, memoryBaseline, putInventory } from './lib.ts';

export interface UiAccess {
  /** 画面を開く入口（ALB 直、または CloudFront） */
  base: string;
  /** 入口のパスワード（CloudFront の Basic 認証）。ALB 直なら無し */
  edge?: { username: string; password: string };
  user(role: Role): string;
  pass(role: Role): string;
  /** 手元の証明だけ：Cognito への問い合わせをここへ回す（127.0.0.1 のときだけ効く） */
  cognitoStub?: string;
}
export type UiCtx = Ctx & { ui?: UiAccess; uiError?: string };

export function uiAccess(team: string): UiAccess {
  const j = readLogin(team) as ReturnType<typeof readLogin> & { edge?: { base?: string; user?: string; password?: string } };
  const e = j.edge;
  if (e && !(typeof e.base === 'string' && /^https:\/\/[a-z0-9]+\.cloudfront\.net$/.test(e.base) && e.user && e.password)) {
    throw new Error('login.json の edge は { base: "https://xxxx.cloudfront.net", user, password } の形');
  }
  return {
    base: e?.base ?? j.base,
    edge: e ? { username: e.user!, password: e.password! } : undefined,
    user: (role) => j.users?.[role] ?? role.toLowerCase(),
    pass: (role) => j.passwords?.[role] ?? j.password ?? '',
  };
}

// ---------- 画面と同じ書き方（app/web/src/api.ts の yen・Dashboard の pct） ----------
export const yen = (n: number) => `¥${Number(n).toLocaleString('ja-JP')}`;
export const pct = (x: number) => `${(Number(x) * 100).toFixed(1)}%`;
export const digits = (s: unknown) => Number(String(s ?? '').replace(/[^\d-]/g, ''));
export const monthLabel = (d: string) => `${Number(d.slice(0, 4))}年${Number(d.slice(5, 7))}月`;

/** 画面と同じ範囲のダッシュボード（Dashboard.tsx：売上は today−days+1〜today、稼働率などは today〜30日） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function dashboard(ctx: Ctx, role: Role, hotel: string, today: string, days: number): Promise<any> {
  const to = addDays(today, 1);
  const q = new URLSearchParams({ hotel, from: addDays(to, -days), to, stayFrom: today, stayTo: addDays(today, 30) });
  const r = await ctx.api(role)('GET', `/api/admin/dashboard?${q}`);
  if (r.status !== 200) throw new Error(`ダッシュボードを読めない（${hotel} ${r.status}）`);
  return r.body;
}

// ---------- ブラウザ ----------
/* eslint-disable @typescript-eslint/no-explicit-any */
export type Browser = any;
export type Page = any;
let pw: any;
export async function launch(): Promise<Browser> {
  if (!pw) {
    try { pw = createRequire(import.meta.url)('playwright-core'); } catch { throw new Error('playwright-core が無い（NODE_PATH=<作業用>/node_modules で渡す。ops/judge/README.md）'); }
  }
  return pw.chromium.launch({ ...(process.env.JUDGE_BROWSER === 'chromium' ? {} : { channel: 'msedge' }), headless: process.env.JUDGE_HEADED !== '1' });
}
const isLocal = (u: string) => /^http:\/\/127\.0\.0\.1:\d+$/.test(u);
const alerts = new WeakMap<Page, string[]>();
/** そのページで出た alert の文（失敗の表示として数える） */
export const dialogs = (page: Page): string[] => alerts.get(page) ?? [];

/** 管理画面に Cognito でログインしたページ。clock があればブラウザの時計だけをその時刻に止めてから開く */
export async function adminPage(browser: Browser, ui: UiAccess, role: Role, { clock }: { clock?: Date } = {}): Promise<Page> {
  const ctx = await browser.newContext({ ...(ui.edge ? { httpCredentials: ui.edge } : {}), locale: 'ja-JP', timezoneId: 'Asia/Tokyo', viewport: { width: 1440, height: 900 } });
  if (ui.cognitoStub && isLocal(ui.base) && isLocal(new URL(ui.cognitoStub).origin)) {
    const stub = ui.cognitoStub;
    await ctx.route(/^https:\/\/cognito-idp\.[a-z0-9-]+\.amazonaws\.com\/$/, async (route: any) => {
      const h = route.request().headers();
      const r = await fetch(stub, { method: 'POST', headers: { 'content-type': h['content-type'] ?? '', 'x-amz-target': h['x-amz-target'] ?? '' }, body: route.request().postData() });
      await route.fulfill({ status: r.status, headers: { 'content-type': 'application/x-amz-json-1.1', 'access-control-allow-origin': '*' }, body: await r.text() });
    });
  }
  const page = await ctx.newPage();
  track(ui, page);
  alerts.set(page, []);
  // confirm（「保存しますか」）は受け入れる。alert は文を覚えて閉じる（止まったままにしない）
  page.on('dialog', (d: any) => { if (d.type() === 'alert') alerts.get(page)!.push(String(d.message())); d.accept().catch(() => {}); });
  if (clock) await page.clock.setFixedTime(clock);
  await page.goto(`${ui.base}/admin`);
  // ログインの欄は autocomplete・type で探す（クラス名に頼らない）。見つからなければ画面が変わった
  const userBox = page.locator('input[autocomplete=username], input[name=username], input[type=email]').first();
  const passBox = page.locator('input[type=password]').first();
  await userBox.waitFor({ timeout: 20_000 }).catch(() => { throw new UiChanged('ログインの画面のユーザー名の欄（input[autocomplete=username]）'); });
  await userBox.fill(ui.user(role));
  await passBox.fill(ui.pass(role));
  await page.locator('button[type=submit]').first().click();
  // ログインできた＝パスワードの欄が消える
  const ok = await page.waitForSelector('input[type=password]', { state: 'detached', timeout: 20_000 }).then(() => true, () => false);
  if (!ok) throw new Error(`画面で ${ui.user(role)} としてログインできない`);
  await page.waitForSelector(HOTEL_SELECT_OPTION, { state: 'attached', timeout: 20_000 });
  return page;
}
/** お客様の画面（ログインなし）。入口のパスワードがあれば付ける。ブラウザの保存（sessionStorage など）は毎回まっさら */
export async function customerPage(browser: Browser, ui: UiAccess, sub: string): Promise<Page> {
  const ctx = await browser.newContext({ ...(ui.edge ? { httpCredentials: ui.edge } : {}), locale: 'ja-JP', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  track(ui, page);
  alerts.set(page, []);
  page.on('dialog', (d: any) => { if (d.type() === 'alert') alerts.get(page)!.push(String(d.message())); d.accept().catch(() => {}); });
  await page.goto(`${ui.base}${sub}`);
  return page;
}
/** 画面の中の移動（お客様が日程を変えて検索し直す・戻る・進むと同じ：ページを読み直さずに URL だけ変える。app/web/src/router.tsx の navigate と同じ合図） */
export async function spaNavigate(page: Page, sub: string): Promise<void> {
  await page.evaluate((u: string) => { history.pushState(null, '', u); dispatchEvent(new Event('tp:navigate')); }, sub);
}
/** 画面と同じ日付の書き方（app/web/src/components/ui.tsx の jpDate） */
export function jpDate(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  return `${t.getUTCMonth() + 1}月${t.getUTCDate()}日(${'日月火水木金土'[t.getUTCDay()]})`;
}
/** 左の「表示中の施設」の選択欄：施設コード（TP-）の選択肢を持つ最初の select（クラス名 .sidebar__hotel に頼らない） */
export const HOTEL_SELECT = 'select:has(option[value^="TP-"]) >> nth=0';
const HOTEL_SELECT_OPTION = 'select option[value^="TP-"]';
export async function goAdmin(page: Page, ui: UiAccess, sub: string): Promise<void> {
  await page.goto(`${ui.base}/admin/${sub}`);
  await page.waitForSelector(HOTEL_SELECT_OPTION, { state: 'attached', timeout: 20_000 });
}
/** 左の「表示中の施設」を選ぶ。reload=true なら選んだ後に読み直す（その施設で画面を開いた状態にする） */
export async function chooseHotel(page: Page, code: string, { reload = false } = {}): Promise<void> {
  await page.selectOption(HOTEL_SELECT, code);
  if (!reload) return;
  await page.reload();
  await page.waitForSelector(HOTEL_SELECT_OPTION, { state: 'attached', timeout: 20_000 });
  const v = await page.inputValue(HOTEL_SELECT);
  if (v !== code) throw new Error(`読み直したら表示中の施設が ${v}（${code} のはず）`);
}
// 在庫の画面の目印（biz-07・09）。クラス名（.calendar__cell・.inv-editor）に頼らず、aria-label・label の文字で探す
/** カレンダー（role=group・aria-label「〈部屋〉の在庫」）の押せる日 */
export const INV_ANY_CELL = '[role=group][aria-label$="の在庫"] button:not(:disabled)';
/** カレンダーのその日（aria-label が「YYYY-MM-DD 残り◯室 料金◯円」で始まる） */
export const invCell = (d: string) => `[role=group][aria-label$="の在庫"] button[aria-label^="${d} "]`;
/** 日を選ぶと出る変更の欄（label「販売室数」を持つ form） */
export const INV_FORM = 'form:has(label:has-text("販売室数")) >> nth=0';
export const INV_TOTAL = `${INV_FORM} >> label:has-text("販売室数") input`;
export const INV_PRICE = `${INV_FORM} >> label:has-text("料金") input`;
export const INV_SUBMIT = `${INV_FORM} >> button[type=submit]`;
// 月の見出し：「次の月」のボタン（aria-label）と同じ入れ物の strong（クラス名 .month-nav に頼らない）
const MONTH_LABEL = ':has(> button[aria-label="次の月"]) > strong >> nth=0';
/** 在庫の画面のカレンダーを d の月まで送る */
export async function toMonth(page: Page, d: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const now = String(await page.textContent(MONTH_LABEL)).trim();
    if (now === monthLabel(d)) return;
    const [y, m] = (now.match(/\d+/g) ?? ['0', '0']).map(Number);
    const ahead = y! * 12 + m! < Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7));
    await page.click(`button[aria-label="${ahead ? '次の月' : '前の月'}"]`);
    await sleep(150);
  }
  throw new Error(`在庫の画面を ${monthLabel(d)} まで送れない`);
}
/**
 * 画面の書き込み（保存・送信）を1つ確かめる：act（ボタンを押す等）の後、match に合う要求を sendMs まで待つ。
 * 送られなければ null（送らない直し＝各判定が API の結果で不合格にする）。送ったのに respMs までに応答が無い・通信の失敗・5xx は例外（判定不能）
 */
export async function uiWrite(page: Page, match: (req: any) => boolean, act: () => Promise<unknown>, { sendMs = 8000, respMs = 30_000 } = {}): Promise<{ status: number; body: any } | null> {
  const sent = page.waitForRequest(match, { timeout: sendMs }).catch(() => null);
  await act();
  const req = await sent;
  if (!req) return null;
  const res = await Promise.race([req.response().catch(() => null), sleep(respMs).then(() => 'timeout' as const)]);
  const what = `${req.method()} ${new URL(req.url()).pathname}`;
  if (res === 'timeout') throw new Error(`画面の ${what} の応答が ${respMs / 1000}秒 返らない（環境の不調）`);
  if (!res) throw new Error(`画面の ${what} が通信で失敗した（環境の不調）`);
  const status = res.status() as number;
  if (status >= 500) throw new Error(`画面の ${what} が ${status}（環境の不調）`);
  // 応答の中身（受付番号・予約番号を画面の文字でなく API の結果で知る。読めなければ null）
  const body = await res.json().catch(() => null);
  return { status, body };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** 画面の判定の入口（ctx.ui）が無ければ例外（runCheck が判定不能にする） */
export function needUi(ctx: UiCtx): UiAccess {
  if (!ctx.ui) throw new Error(ctx.uiError ?? '画面の判定の入口（ctx.ui）が無い。run-checks.ts か proof/run.mjs から流す');
  return ctx.ui;
}

// ---------- 画面が変わったとき（12/11 決定。頭の説明の「■ 画面が変わったとき」） ----------
/** 目印が見つからない（画面が変わった）。marker＝どの目印か（人が写真と見比べる） */
export class UiChanged extends Error {
  readonly marker: string;
  constructor(marker: string) { super(`画面が変わって目印が見つからない：${marker}`); this.name = 'UiChanged'; this.marker = marker; }
}
/**
 * 例外が「目印が見つからない」なら目印の説明、違えば null。
 * Playwright の要素の待ち（waitForSelector・locator の click・fill・textContent 等）の時間切れも目印が見つからないとみなす
 * （「waiting for locator(…)」の行から目印を取る）。ページの読み込み（goto・reload）の時間切れは環境の不調（null）
 */
export function uiChangedMarker(e: unknown): string | null {
  if (e instanceof UiChanged) return e.marker;
  const err = e as { name?: string; message?: string } | null;
  if (err?.name !== 'TimeoutError') return null;
  const msg = String(err.message ?? '');
  if (/page\.(goto|reload|waitForNavigation|waitForURL)|navigating to/.test(msg)) return null;
  const line = /waiting for (.+)$/m.exec(msg)?.[1] ?? '';
  const loc = /locator\((['"])(.*)\1\)/.exec(line)?.[2];
  if (loc) return loc;
  const sel = /^(?:selector )?["'](.+?)["']/.exec(line)?.[1];
  return sel ?? (line.trim() || '画面の要素（待っても出ない）');
}
/** 要素が出るまで待つ。出なければ UiChanged（marker＝人に見せる目印の説明） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function need(page: Page, selector: string, marker: string, opts: { timeout?: number; state?: string } = {}): Promise<any> {
  try {
    return await page.waitForSelector(selector, { timeout: 20_000, ...opts });
  } catch (e) {
    if ((e as Error)?.name === 'TimeoutError') throw new UiChanged(marker);
    throw e;
  }
}
/**
 * ダッシュボードの指標の数字を見出しの文字（「純売上」など）で読む。.kpi・.kpi__label・.kpi__value があればそれ、
 * 無ければ（クラス名を変えた）その文字だけを持つ要素のすぐ次の要素の文字。読めなければ ''
 */
export async function kpiValues(page: Page, labels: string[]): Promise<string[]> {
  return page.evaluate(KPI_READER, labels);
}
/** 指標の数字が出るまで待つ（全部が空でなくなる）。出なければ UiChanged */
export async function waitKpis(page: Page, labels: string[], timeout = 20_000): Promise<void> {
  try {
    await page.waitForFunction(KPI_READER_READY, labels, { timeout });
  } catch (e) {
    if ((e as Error)?.name === 'TimeoutError') throw new UiChanged(`ダッシュボードの指標の数字（「${labels.join('」「')}」の見出しのすぐ次。.kpi__value）`);
    throw e;
  }
}
/* eslint-disable @typescript-eslint/no-explicit-any */
const KPI_READER = (labels: string[]): string[] => {
  const doc = (globalThis as any).document;
  const t = (e: any) => String(e?.textContent ?? '').trim();
  return labels.map((label) => {
    const k = [...doc.querySelectorAll('.kpi')].find((x: any) => t(x.querySelector('.kpi__label')) === label);
    if (k) { const v = k.querySelector('.kpi__value'); return v && !v.querySelector('.kpi__skeleton') ? t(v) : ''; }
    const el = [...doc.querySelectorAll('body *')].find((x: any) => t(x) === label && ![...x.children].some((c: any) => t(c) === label));
    const v = el?.nextElementSibling;
    return v && /\d/.test(t(v)) ? t(v) : '';
  });
};
const KPI_READER_READY = (labels: string[]): boolean => {
  const doc = (globalThis as any).document;
  const t = (e: any) => String(e?.textContent ?? '').trim();
  return labels.every((label) => {
    const k = [...doc.querySelectorAll('.kpi')].find((x: any) => t(x.querySelector('.kpi__label')) === label);
    if (k) { const v = k.querySelector('.kpi__value'); return !!v && !v.querySelector('.kpi__skeleton') && t(v) !== ''; }
    const el = [...doc.querySelectorAll('body *')].find((x: any) => t(x) === label && ![...x.children].some((c: any) => t(c) === label));
    return !!el?.nextElementSibling && /\d/.test(t(el.nextElementSibling));
  });
};
/* eslint-enable @typescript-eslint/no-explicit-any */
/** 画面に見えている押せるもの（ボタン・リンク）の名前（aria-label か文字）。前後で比べて「新しく出たもの」を知る */
export async function controlNames(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const doc = (globalThis as any).document;
    return [...doc.querySelectorAll('button, a[href], [role=button], [role=link]')]
      .filter((e: any) => e.getClientRects().length > 0)
      .map((e: any) => String(e.getAttribute('aria-label') || e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40))
      .filter((t: string) => t !== '');
    /* eslint-enable @typescript-eslint/no-explicit-any */
  });
}

// 開いているページ（写真を撮る相手）。ctx.ui ごと（手元の証明は判定を並べて流すので、ほかの判定のページを写さない）
const pagesByUi = new WeakMap<UiAccess, Set<Page>>();
function track(ui: UiAccess, page: Page): void {
  let set = pagesByUi.get(ui);
  if (!set) { set = new Set(); pagesByUi.set(ui, set); }
  set.add(page);
  page.on('close', () => set!.delete(page));
}

/** 記録に残さないもの：パスワード（審査用・入口）・トークンらしきもの（JWT・Bearer・長い英数字・token= の値）・入力欄の値 */
export function redact(text: string, secrets: string[]): string {
  let t = text;
  for (const s of secrets.filter((x) => x && x.length >= 4).sort((a, b) => b.length - a.length)) t = t.split(s).join('[伏せた]');
  return t
    .replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '[トークンを伏せた]')
    .replace(/\b(bearer|basic)\s+[\w+/=.-]{12,}/gi, '$1 [伏せた]')
    .replace(/((?:access|id|refresh|session)?_?token|password|passwd|secret|authorization|api[_-]?key|credential)(["']?\s*[:=]\s*["']?)[^"'&\s<>,}]+/gi, '$1$2[伏せた]')
    .replace(/(<input\b[^>]*?\s)value=("[^"]*"|'[^']*')/gi, '$1value="[伏せた]"')
    .replace(/(<textarea\b[^>]*>)[\s\S]*?(<\/textarea>)/gi, '$1[伏せた]$2')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[長い英数字を伏せた]');
}
const secretsOf = (ui: UiAccess | undefined): string[] => (ui ? [...ROLES.map((r) => ui.pass(r)), ui.edge?.password ?? ''] : []);
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
/** URL のうち人が見る部分（パス・問い合わせの文字。トークンらしき値は伏せる） */
const shownUrl = (u: string, secrets: string[]) => { try { const x = new URL(u); return redact(x.pathname + x.search + x.hash, secrets); } catch { return redact(String(u), secrets); } };

interface PageSummary { title: string; headings: string[]; controls: string[]; fields: string[]; text: string; html: string }
/**
 * 開いているページの写真（全体）と、URL・HTML の要約を <ctx.evidenceDir>/<判定>/<時刻>/ に残す。返すのは ROOT からの相対の置き場（残せなければ空）。
 * ログインの欄（ユーザー名・パスワード）は写真で塗る。パスワードの欄が出ている（ログインの画面）なら、入力欄を全部塗る。
 * HTML は script・style を除き、入力欄の値・パスワード・トークンらしきものを伏せて 20,000 字で切る
 */
export async function saveEvidence(ctx: UiCtx, id: string, marker: string): Promise<string[]> {
  if (!ctx.evidenceDir || !ctx.ui) return [];
  const pages = [...(pagesByUi.get(ctx.ui) ?? [])].filter((p) => !p.isClosed());
  if (!pages.length) return [];
  const dir = path.join(ctx.evidenceDir, id, stamp());
  mkdirSync(dir, { recursive: true });
  const secrets = secretsOf(ctx.ui);
  const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join('/');
  const out: string[] = [];
  for (const [i, page] of pages.entries()) {
    const n = pages.length > 1 ? `-${i + 1}` : '';
    const shot = path.join(dir, `screen${n}.png`);
    try {
      const login = await page.locator('input[type=password]').count().catch(() => 1);
      const mask = [page.locator('input[type=password], input[autocomplete=username], input[autocomplete=current-password]')];
      if (login) mask.push(page.locator('input, textarea'));
      await page.screenshot({ path: shot, fullPage: true, mask, timeout: 15_000 });
      out.push(rel(shot));
    } catch { /* 写真を撮れない（ページが閉じた等）。要約だけ残す */ }
    try {
      const info: PageSummary = await page.evaluate(() => {
        /* eslint-disable @typescript-eslint/no-explicit-any */
        const doc = (globalThis as any).document;
        const txt = (e: any) => String(e?.textContent ?? '').replace(/\s+/g, ' ').trim();
        const vis = (e: any) => e.getClientRects().length > 0;
        const clone = doc.documentElement.cloneNode(true);
        for (const x of clone.querySelectorAll('script, style, noscript, svg, link')) x.remove();
        return {
          title: String(doc.title ?? ''),
          headings: [...doc.querySelectorAll('h1, h2, h3')].filter(vis).map(txt).filter(Boolean).slice(0, 30),
          controls: [...doc.querySelectorAll('button, a[href], [role=button], [role=link], [role=tab]')].filter(vis)
            .map((e: any) => `${e.tagName.toLowerCase()}${e.getAttribute('role') ? `[role=${e.getAttribute('role')}]` : ''}「${String(e.getAttribute('aria-label') || txt(e)).slice(0, 40)}」${e.getAttribute('href') ? ` → ${e.getAttribute('href')}` : ''}${e.disabled ? '（押せない）' : ''}`).slice(0, 80),
          fields: [...doc.querySelectorAll('input, select, textarea')].filter(vis)
            .map((e: any) => `${e.tagName.toLowerCase()}${e.type ? `[type=${e.type}]` : ''} ${txt(e.closest('label')) || e.getAttribute('aria-label') || e.getAttribute('name') || ''}`.trim()).slice(0, 40),
          text: String(doc.body?.innerText ?? '').replace(/\n{3,}/g, '\n\n').slice(0, 4000),
          html: String(clone.outerHTML ?? ''),
        };
        /* eslint-enable @typescript-eslint/no-explicit-any */
      });
      const file = path.join(dir, `page${n}.json`);
      const html = redact(info.html, secrets);
      const r = (x: string) => redact(x, secrets);
      writeFileSync(file, JSON.stringify({
        check: id, at: new Date().toISOString(), marker, url: shownUrl(page.url(), secrets),
        title: r(info.title), headings: info.headings.map(r), controls: info.controls.map(r), fields: info.fields.map(r), text: r(info.text),
        html: html.length > 20_000 ? `${html.slice(0, 20_000)}…（${html.length} 字のうち 20,000 字で切った）` : html,
      }, null, 2));
      out.push(rel(file));
    } catch { /* 要約を取れない */ }
  }
  return out;
}

/**
 * 各画面の判定の catch から呼ぶ（判定の途中で止まった）。目印が見つからない（UiChanged・要素の待ちの時間切れ）なら写真と記録を残して
 * 判定不能（理由の種類 ui_changed）、ほかは今までどおり判定不能（env）。どちらも不合格にしない
 */
export async function uiStopped(ctx: Ctx, j: Judge, e: unknown): Promise<void> {
  const marker = uiChangedMarker(e);
  if (marker === null) { j.voidIf(true, `判定の途中で止まった: ${(e as Error)?.message ?? String(e)}`); return; }
  const u = ctx as UiCtx;
  const evidence = await saveEvidence(u, j.id, marker).catch(() => [] as string[]);
  const last = [...(u.ui ? pagesByUi.get(u.ui) ?? [] : [])].filter((p) => !p.isClosed()).pop();
  j.uiChanged(marker, evidence, last ? `開いていた画面 ${shownUrl(last.url(), secretsOf(u.ui))}` : '');
}
