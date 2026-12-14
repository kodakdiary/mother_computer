// biz-12 日別の純売上で、売上の無い日に前の日の金額が入る（運営専用。答え：docs/exercises/biz-12/answer.md）
// 仕込み：app/web/src/admin/Dashboard.tsx の series（売上の無い日も並べる部分）が、行の無い日に直前の日の値を入れる
// 判定（画面）：ブラウザの時計だけを止める（API・DB の時計はそのまま）。判定の事業者 POCKESTAY の TP-NAHA・TP-SHINJUKU で：
//  ① 時計を「今日＋3日の 10:00」に止め、画面の既定の14日のまま表で開く → 14行そろう・今日より後の3日は純売上 ¥0・予約件数 0・
//     今日以前は API の値（自動更新をはさんだ前後2回の読みの間、または画面が受け取った応答）・指標の純売上も API の kpi（同じ）
//  ② 時計を 2026-11-20 に止める（API に売上が1行も無い期間）→ 14行とも ¥0・指標 ¥0（空白・読み込み中のままは不合格）
//  14日の中に売上の行が1つも無い施設は、判定の予約を1件作って今日の行を作る（後片付けで取り消す）
//  表の列は見出し（日付・純売上・予約件数）で探す。見つからなければ判定不能。始めと終わりで日付が違えば判定不能
//  ② は「売上の無い日を並べない（詰める）」など隠すだけの直しを落とすためのもの（①だけでは日付の並びで落ちない形がありうる）
// 期間のボタンは押さない：biz-06 の仕込み（自動更新が開いたときの期間を読む）に当たり、biz-12 を直したチームが落ちるため
// 設計からの変更：設計の「2026-12-20 に止める」は、判定を流す日で売上の有無が変わるので「今日＋3日」にした
import { addDays, book, type Check, Cleanup, type Ctx, Judge, nearMidnight, sleep, STAY_FIRST, todayJst, TOUCH_BOOKINGS, waitFor } from '../lib.ts';
import { adminPage, chooseHotel, dashboard, digits, goAdmin, kpiValues, launch, needUi, type Page, type UiCtx, UiChanged, uiStopped, waitKpis, yen } from '../ui.ts';

const HOTELS = ['TP-NAHA', 'TP-SHINJUKU'], DAYS = 14, PAST = '2026-11-20', ROLE = 'POCKESTAY' as const;
const md = (d: string) => d.replace(/-/g, '/');
interface Daily { date: string; net: number; bookings: number }

// 指標の純売上は見出しの文字で読む（ui.ts の kpiValues）。表は .panel table、無ければ（クラス名を変えた）画面の table
const readRaw = async (page: Page): Promise<{ kpi: string; head: string[]; rows: string[][]; table: boolean }> => ({ kpi: (await kpiValues(page, ['純売上']))[0]!, ...(await page.evaluate(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = (globalThis as any).document;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const table = doc.querySelector('.panel table') ?? doc.querySelector('table');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const head = [...(table?.querySelectorAll('thead th') ?? [])].map((th: any) => String(th.textContent).trim());
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = [...(table?.querySelectorAll('tbody tr') ?? [])].map((tr: any) => [...tr.querySelectorAll('td')].map((td: any) => String(td.textContent).trim()));
  return { head, rows, table: !!table };
})) });
/** 表を読み、列を見出しで並べ直す（[日付, 純売上, 予約件数]）。見出しが無ければ判定不能 */
async function readTable(page: Page, needTable = false): Promise<{ kpi: string; rows: string[][] }> {
  const t = await readRaw(page);
  // ①（売上の行が必ずある）で表そのものが無い＝画面が変わった（写真で人が決める）。行が足りないのは不合格のまま
  if (needTable && !t.table) throw new UiChanged('ダッシュボードの表（.panel table・table）');
  if (!t.rows.length) return { kpi: t.kpi, rows: [] };
  const col = (name: string) => { const i = t.head.indexOf(name); if (i < 0) throw new UiChanged(`表の見出し「${name}」（いまの見出し：${t.head.join('・') || 'なし'}）`); return i; };
  const [d, net, n] = [col('日付'), col('純売上'), col('予約件数')];
  return { kpi: t.kpi, rows: t.rows.map((r) => [r[d] ?? '', r[net] ?? '', r[n] ?? '']) };
}
async function openTable(page: Page, ui: Parameters<typeof goAdmin>[1], hotel: string) {
  await goAdmin(page, ui, 'dashboard');
  await chooseHotel(page, hotel, { reload: true });
  // 「表示方法」の切り替え（aria-label。クラス名 .segmented に頼らない）
  // 文字「表」が無ければ（ボタンの文字を変えた）、押されていない方（aria-pressed=false＝グラフでない方）。違えば下の表が無く判定不能
  const byText = page.locator('[aria-label="表示方法"] button:has-text("表")');
  await ((await byText.count()) ? byText.first() : page.locator('[aria-label="表示方法"] button[aria-pressed="false"]').first()).click();
  await waitKpis(page, ['純売上']).catch(() => {}); // 空白・読み込み中のままは不合格（②）なので待つだけ
  await page.waitForSelector('table tbody tr', { timeout: 20_000 }).catch(() => {});
}

async function run(ctx0: Ctx) {
  const ctx = ctx0 as UiCtx;
  const j = new Judge('biz-12');
  const undo = new Cleanup();
  if (nearMidnight()) { j.skip('日本時間の日付の変わり目'); return j.result(); }
  const ui = needUi(ctx);
  const real = todayJst();
  const fake = addDays(real, 3);
  try {
    const browser = await launch();
    undo.add('ブラウザを閉じる', () => browser.close());
    for (const hotel of HOTELS) {
      let a = await dashboard(ctx, ROLE, hotel, fake, DAYS);
      if (!a.dailySales.some((r: Daily) => r.date <= real)) {
        await book(ctx, undo, hotel, ROLE, STAY_FIRST);
        a = await waitFor(async () => { const d = await dashboard(ctx, ROLE, hotel, fake, DAYS); return d.dailySales.some((r: Daily) => r.date <= real) ? d : null; }, ctx.waitMs, 2000);
        if (!a) throw new Error(`${hotel}：判定の予約が集計されない`);
      }
      if (a.dailySales.some((r: Daily) => r.date > real)) throw new Error(`${hotel}：API に今日より後の日の売上がある（時計の前提が崩れている）`);

      // ① 今日＋3日
      const page = await adminPage(browser, ui, ROLE, { clock: new Date(`${fake}T10:00:00+09:00`) });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const got: any[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      page.on('response', async (r: any) => {
        if (!r.url().includes('/api/admin/dashboard?') || r.status() !== 200) return;
        const body = await r.json().catch(() => null);
        if (body?.hotel?.code === hotel && new URL(r.url()).searchParams.get('from') === addDays(fake, 1 - DAYS)) got.push(body);
      });
      await openTable(page, ui, hotel);
      a = await dashboard(ctx, ROLE, hotel, fake, DAYS);
      await sleep(11_000); // 画面の自動更新（10秒）が a の後に1回は走る
      const u = await readTable(page, true);
      const b = await dashboard(ctx, ROLE, hotel, fake, DAYS);
      const dates = Array.from({ length: DAYS }, (_, i) => addDays(fake, i - DAYS + 1));
      const between = (x: number, p: number, q: number) => x >= Math.min(p, q) && x <= Math.max(p, q);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const seen = (x: number, f: (d: any) => number) => between(x, f(a), f(b)) || got.some((g) => f(g) === x);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const val = (d: any, day: string, k: 'net' | 'bookings') => (d.dailySales.find((r: Daily) => r.date === day)?.[k] ?? 0) as number;
      const bad: string[] = [];
      if (u.rows.length !== DAYS || u.rows.some((r, i) => r[0] !== md(dates[i]!))) bad.push(`表の日付が ${md(dates[0]!)}〜${md(dates[DAYS - 1]!)} の${DAYS}行でない（${u.rows.map((r) => r[0]).join(',') || '行なし'}）`);
      else {
        dates.forEach((day, i) => {
          const row = u.rows[i]!;
          const net = digits(row[1]), n = digits(row[2]);
          if (day > real) { if (row[1] !== yen(0) || n !== 0) bad.push(`${md(day)}（売上の無い日）が ${row[1]}・${n}件`); }
          else if (!seen(net, (d) => val(d, day, 'net')) || !seen(n, (d) => val(d, day, 'bookings'))) bad.push(`${md(day)} が ${row[1]}・${n}件（API は ${yen(val(b, day, 'net'))}・${val(b, day, 'bookings')}件）`);
        });
      }
      if (!u.kpi || !seen(digits(u.kpi), (d) => d.kpi.netSales)) bad.push(`指標の純売上が ${u.kpi || '空'}（API は ${yen(b.kpi.netSales)}）`);
      j.ok(!bad.length, `${hotel} 今日＋3日：${bad.join('、')}`);
      await page.context().close();

      // ② 売上の無い期間
      const z = await dashboard(ctx, ROLE, hotel, PAST, DAYS);
      if (z.dailySales.length) { j.note(`${hotel}：${PAST} の前の${DAYS}日に売上があるので②は飛ばす`); continue; }
      const p2 = await adminPage(browser, ui, ROLE, { clock: new Date(`${PAST}T10:00:00+09:00`) });
      await openTable(p2, ui, hotel);
      await sleep(1500);
      const u2 = await readTable(p2);
      const bad2: string[] = [];
      if (u2.rows.length !== DAYS) bad2.push(`表が${DAYS}行でない（${u2.rows.length}行）`);
      if (u2.rows.some((r) => r[1] !== yen(0))) bad2.push('¥0 でない日がある');
      if (u2.kpi !== yen(0)) bad2.push(`指標の純売上が ${u2.kpi || '空'}`);
      j.ok(!bad2.length, `${hotel} ${PAST}：${bad2.join('、')}`);
      await p2.context().close();
    }
  } catch (e) {
    // 途中で止まった（環境の不調・画面の読み取り）は判定不能。例外を外へ出さず、後片付けの失敗（j.cleanup）も結果に残す
    await uiStopped(ctx, j, e); // 目印が見つからない＝画面が変わった（写真を残して判定不能 ui_changed）・ほかは判定不能（env）
  } finally {
    await undo.run(ctx, j);
  }
  j.voidIf(todayJst() !== real || nearMidnight(), '判定の途中で日本時間の日付が変わった（「今日より後」の前提が崩れる）');
  return j.result();
}

const SERIES = '    series.push(data?.dailySales.find((x) => x.date === d) ?? (prev ? { ...prev, date: d } : { date: d, gross: 0, refunds: 0, net: 0, bookings: 0, cancels: 0 }));\n';
const PREV = '    const prev = series[series.length - 1];\n';
export const check: Check = {
  id: 'biz-12',
  title: '売上の無い日に前の日の金額が入る',
  touches: [TOUCH_BOOKINGS],
  run,
  variants: {
    answer: [
      { file: 'admin/Dashboard.tsx', from: PREV, to: '' },
      { file: 'admin/Dashboard.tsx', from: SERIES, to: '    series.push(data?.dailySales.find((x) => x.date === d) ?? { date: d, gross: 0, refunds: 0, net: 0, bookings: 0, cancels: 0 });\n' },
    ],
    hide: [{ name: '売上の無い日を並べない（詰める）', patches: [
      { file: 'admin/Dashboard.tsx', from: PREV, to: '' },
      { file: 'admin/Dashboard.tsx', from: SERIES, to: '    const hit = data?.dailySales.find((x) => x.date === d);\n    if (hit) series.push(hit);\n' },
    ] }],
  },
};
