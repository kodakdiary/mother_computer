// 運営の見張り（watch）：チームの公開サイトのホテルのページとセールのページ（/sale）を運営の Chromium で開き、セールの帯と予約のボタン（押せるもの）を数えて写しを撮る。運営専用。docs/watch.md
// 通り道：お客様と同じ入口（ALB）を通る。見張りはチームの VPC の中で動くので、ALB の VPC の中の住所（aws.ts の albAddress）へつなぎ、
// Host は ALB の名前のまま（Chromium の名前の引き方だけ差し替える）。ALB の振り分け・ALB が付ける X-Forwarded-* はお客様と同じ。
// 入口のパスワード（edge_auth）の環境では、CloudFront が付けるのと同じ印のヘッダを付ける（無いと ALB が断る）。
// 見分けにくくする：ふつうのデスクトップの Chrome の UA・navigator.webdriver を出さない・自動操作の印を消す。残る違いは台帳 L-76
import { chromium, type Page, type Request, type Response } from 'playwright';
import { findSaleBlocks, pageProblems, saleMarkers, snapshotDom, summarize, type RawBlock, type RawPage } from './page.ts';
import { probePage } from './browser-click.ts';
import type { SalePage, SaleState } from './decide.ts';

// 帯の文字から状態を読む（class の名前は参加者が変えうるので、画面の文言で読む。app/web/src/components/sale.tsx の SaleTopBanner）
export function bannerState(text: string | null): SaleState | null {
  if (text === null) return null;
  if (text.includes('終了しました')) return 'after';
  if (text.includes('開催中')) return 'during';
  if (text.includes('タイムセール')) return 'before';
  return null;
}

// ふつうのデスクトップの Chrome の UA（版は中の Chromium に合わせる。「HeadlessChrome」を出さない）
export function desktopUserAgent(version: string): string {
  const major = /^(\d+)/.exec(version)?.[1] ?? '131';
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

// 1つのページの読み取り（ホテル詳細＝'hotel'・セールのページ＝'list'）。枠の見つけ方・数え方・測れたかの決まりは page.ts
// （ここは DOM を簡単な木にして取るのと、画面が読んだ /api/sale の中身〔探すお部屋の題と値段〕を取るだけ）。
// 測れていない（problems が空でない）ページも、記録と写しのために返す（証拠にするかは呼ぶ側が problems で決める）
async function readPage(page: Page, url: string, kind: 'hotel' | 'list', hotel: string, shot: (jpg: Uint8Array) => Promise<string>): Promise<{ p: SalePage; blocks: RawBlock[]; saleBody: unknown }> {
  let requests = 0;
  const api: RawPage['api'] = [];
  const apiFailed: string[] = [];
  const apiPath = (u: string) => { try { const p = new URL(u).pathname; return p.startsWith('/api/') ? p : null; } catch { return null; } };
  const onRequest = () => { requests++; };
  const saleBodies: Promise<unknown>[] = [];
  const onResponse = (r: Response) => {
    const p = apiPath(r.url());
    if (!p) return;
    api.push({ path: p, status: r.status() });
    if (p === '/api/sale' && r.ok()) saleBodies.push(r.json().catch(() => null));
  };
  const onFailed = (r: Request) => { const p = apiPath(r.url()); if (p) apiFailed.push(p); };
  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfailed', onFailed);
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    // 枠の入れ物（お部屋の欄・催しの対象のお部屋の欄）が出るまで待つ。出なければ「測れていない」（写しは撮って記録に残す）
    const containerSel = kind === 'hotel' ? '.room-card' : 'section[aria-label$="の対象のお部屋"]';
    const container = await page.locator(containerSel).first().waitFor({ timeout: 20_000 }).then(() => true, () => false);
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    const bannerText = await page.evaluate(() => {
      const b = (globalThis as any).document.querySelector('[aria-label="タイムセールのお知らせ"], .sale-top');
      return b ? String(b.innerText ?? '').trim() : null;
    });
    // 探すお部屋の題と値段は、この画面が読んだ最後の /api/sale から（無い・読めなければ決まった入れ物で数える）
    const body = (await Promise.all(saleBodies)).filter((x) => x !== null).pop();
    const blocks = findSaleBlocks(await page.evaluate(snapshotDom), kind, saleMarkers(body, kind, hotel));
    const r: RawPage = { docStatus: resp ? resp.status() : null, api, apiFailed, container, bannerText, blocks };
    const banner = bannerState(r.bannerText);
    const jpg = await page.screenshot({ type: 'jpeg', quality: 60, fullPage: false });
    const shotKey = await shot(jpg).catch(() => null);
    const path = new URL(url).pathname;
    return {
      p: {
        kind, url: path, hotel, banner, bannerText: r.bannerText ?? '', ...summarize(r.blocks), shot: shotKey, requests,
        problems: pageProblems(kind, r, banner), docStatus: r.docStatus, api: api.slice(0, 20),
      },
      blocks, saleBody: body,
    };
  } finally {
    page.off('request', onRequest);
    page.off('response', onResponse);
    page.off('requestfailed', onFailed);
  }
}

// ホテル詳細（/hotels/<施設>）とセールのページ（/sale）を、1つのブラウザで順に開く。片方が失敗しても、もう片方は返す（失敗は errors）
export async function checkSalePages(o: {
  host: string;                 // ALB の名前（URL・Host に使う）
  address: string;              // つなぐ先（ALB の VPC の中の住所）
  port?: number;                // 既定 80（手元の試験だけ変える）
  edgeHeader: { name: string; value: string } | null;
  hotel: string;
  shot: (kind: 'hotel' | 'list', jpg: Uint8Array, suffix?: 'book') => Promise<string>;
  probe?: boolean;              // 開始前・開始後の確認の時間：枠の中の押せるものを押して、予約の画面に着くか・値段を確かめる（src/click.ts・browser-click.ts。文言に頼らない）
}): Promise<{ hotel: SalePage | null; list: SalePage | null; errors: { step: string; message: string }[] }> {
  const port = o.port ?? 80;
  const origin = `http://${o.host}${port === 80 ? '' : `:${port}`}`;
  // WATCH_BROWSER_CHANNEL は手元の試しだけ（msedge 等。イメージの中では使わない＝同梱の Chromium）
  const browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-dev-shm-usage', `--host-resolver-rules=MAP ${o.host} ${o.address}`, '--disable-blink-features=AutomationControlled'],
    channel: process.env.WATCH_BROWSER_CHANNEL || undefined,
  });
  const errors: { step: string; message: string }[] = [];
  const out: { hotel: SalePage | null; list: SalePage | null } = { hotel: null, list: null };
  try {
    const ctx = await browser.newContext({
      viewport: { width: 1366, height: 1600 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo',
      userAgent: desktopUserAgent(browser.version()),
      extraHTTPHeaders: { 'accept-language': 'ja-JP,ja;q=0.9', ...(o.edgeHeader ? { [o.edgeHeader.name]: o.edgeHeader.value } : {}) },
    });
    // 予約は確定しない：押して進む確かめの中でも、予約を作る要求（GET 以外）はブラウザの外へ出さない
    await ctx.route('**/api/reservations**', (r) => (r.request().method() === 'GET' ? r.continue() : r.abort('blockedbyclient')));
    await ctx.addInitScript(() => { Object.defineProperty(Object.getPrototypeOf(navigator), 'webdriver', { get: () => undefined }); });
    const page = await ctx.newPage();
    const targets: [('hotel' | 'list'), string, string][] = [
      ['hotel', `${origin}/hotels/${encodeURIComponent(o.hotel)}`, 'sale_page'],
      ['list', `${origin}/sale`, 'sale_list'],
    ];
    for (const [kind, url, step] of targets) {
      try {
        const { p, blocks, saleBody } = await readPage(page, url, kind, o.hotel, (jpg) => o.shot(kind, jpg));
        // 確認の時間：測れていて押せるものがあるページだけ、押して予約の画面に着くかを見る（文言に頼らない。失敗は probe の unknown として残る）
        if (o.probe && !p.problems?.length && (p.enabled ?? 0) > 0) {
          const containerSel = kind === 'hotel' ? '.room-card' : 'section[aria-label$="の対象のお部屋"]';
          const reload = async () => {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
            await page.locator(containerSel).first().waitFor({ timeout: 20_000 }).catch(() => {});
            await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
          };
          p.probe = await probePage(page, { kind, hotel: o.hotel, fromPath: p.url, blocks, saleBody, reload, shot: (jpg) => o.shot(kind, jpg, 'book') });
          if (p.probe.click) p.click = p.probe.click;
        }
        out[kind] = p;
        // 開けたが測れていない（5xx・API の失敗・時間切れ・入れ物や帯が無い）は失敗として知らせる（判定の証拠にしない）
        if (p.problems?.length) errors.push({ step, message: `測れていない（${p.problems.join('／')}）` });
      } catch (e) {
        errors.push({ step, message: e instanceof Error ? e.message : String(e) });
      }
    }
    return { ...out, errors };
  } finally {
    await browser.close().catch(() => {});
  }
}
