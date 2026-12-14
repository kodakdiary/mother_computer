// 運営の見張り（watch）：開始前・開始後の確認の時間に、セールの枠の中の押せるもの（リンク・ボタン）を押し、予約の画面（入力の画面）に着くかを読む。運営専用。docs/watch.md 2.
// 押すボタンの決め方・値段の確かめ方は src/click.ts（純粋な関数）。ここはブラウザで押して、DOM を簡単な木にして取るだけ。
// 予約は確定しない：入力の画面で止まる（何も入力しない・送らない）。さらにブラウザは POST /api/reservations を外へ出さない（browser.ts の ctx.route）
import type { Page, Request, Response } from 'playwright';
import { classifyProbe, probeOrder, resolveProbe, type PageProbe, type ProbeOutcome, type RawBooking } from './click.ts';
import { snapshotDom, type RawBlock } from './page.ts';

export const PROBE_BUDGET_MS = 50_000;
// 文言に頼らない確かめ（GPT ⑭）：枠の中の押せるものを順に押し（src/click.ts の probeOrder）、予約の画面に着いたかを見る。
// 2つ目からは元のページを開き直してから押す（reload）。予約の画面に着いたらそこで止める。押すときは読んだときの文言と同じ要素かだけ確かめる（描き直しの取り違え）
export async function probePage(page: Page, o: {
  kind: 'hotel' | 'list'; hotel: string; fromPath: string; blocks: RawBlock[]; saleBody: unknown;
  reload: () => Promise<void>;
  budgetMs?: number;
  shot: (jpg: Uint8Array) => Promise<string>;
}): Promise<PageProbe> {
  const { order, enabled } = probeOrder(o.blocks);
  const deadline = Date.now() + (o.budgetMs ?? PROBE_BUDGET_MS); // 1ページに使う時間の上限（4分の打ち切りの中に収める。超えた分は押しきれない＝unknown）
  const tried: ProbeOutcome[] = [];
  const apiPath = (u: string) => { try { const p = new URL(u).pathname; return p.startsWith('/api/') ? p : null; } catch { return null; } };
  for (const [i, target] of order.entries()) {
    if (i > 0 && Date.now() > deadline) break;
    const raw: RawBooking = { error: null, fromPath: o.fromPath, url: null, api: [], apiFailed: [], root: null };
    const onResponse = (r: Response) => { const p = apiPath(r.url()); if (p) raw.api.push({ path: p, status: r.status() }); };
    const onFailed = (r: Request) => { const p = apiPath(r.url()); if (p) raw.apiFailed.push(p); };
    let shot: string | null = null;
    try {
      if (i > 0) await o.reload();
      const el = await page.evaluateHandle((path: number[]) => {
        let e = (globalThis as any).document.body;
        for (const k of path) { e = e?.children?.[k]; if (!e) return null; }
        return e;
      }, target.path!);
      const handle = el.asElement();
      if (!handle) throw new Error('押すものが見つからない（画面が描き直された）');
      const text = String(await handle.evaluate((e: any) => e.textContent ?? '')).trim();
      if (text !== target.text) throw new Error('押すものの文言が読んだときと違う（画面が描き直された）');
      page.on('response', onResponse);
      page.on('requestfailed', onFailed);
      await handle.click({ timeout: 10_000 });
      await page.waitForURL((u) => u.pathname !== o.fromPath, { timeout: 8_000 }).catch(() => {});
      if (new URL(page.url()).pathname !== o.fromPath) {
        await page.waitForFunction(() => {
          const d = (globalThis as any).document;
          return !!d.querySelector('.summary__total, [role="alert"], .empty') || /[¥￥]\s*[0-9]/.test(String(d.querySelector('main')?.innerText ?? ''));
        }, undefined, { timeout: 20_000 }).catch(() => {});
      }
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
      const u = new URL(page.url());
      raw.url = `${u.pathname}${u.search}`;
      raw.root = await page.evaluate(snapshotDom);
      const jpg = await page.screenshot({ type: 'jpeg', quality: 60, fullPage: false });
      shot = await o.shot(jpg).catch(() => null);
    } catch (e) {
      raw.error = e instanceof Error ? e.message : String(e);
    } finally {
      page.off('response', onResponse);
      page.off('requestfailed', onFailed);
    }
    const out = classifyProbe(target.text, raw, o.saleBody, o.kind, o.hotel, shot);
    tried.push(out);
    if (out.kind === 'booking') break;
  }
  return resolveProbe(enabled, tried, enabled - tried.length);
}
