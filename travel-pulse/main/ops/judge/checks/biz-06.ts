// biz-06 ダッシュボードで施設を切り替えても、自動更新（10秒ごと）で前の施設の数字に戻る（運営専用。答え：docs/exercises/biz-06/answer.md）
// 仕込み：app/web/src/admin/Dashboard.tsx。自動更新を別の useEffect（依存なし）に分け、応答の施設と選んだ施設の照合を外した
// 判定（画面）：判定の事業者 POCKESTAY。A＝TP-SHINJUKU、B＝TP-NAHA
//  1. A と B の指標（純売上・予約件数・稼働率）が API で違うことを確かめる（同じなら B に判定の予約を1件）
//  2. A を選んで読み直す（A で開いた状態）→ B に切り替え → 25秒（自動更新が2回以上）。その間3秒ごとに API を読み、
//     画面の3つの数字が B の読み（判定の読み＋画面が受け取った B の応答）のどれかと全部一致すれば合格。見出しに B の名前
//  3. 読み直さずに B に判定の予約を1件 → API の予約件数が増えたら、そこから40秒以内に画面の予約件数がその値以上で、しかも画面の3つの数字が B の読みのどれか
//     （自動更新を止めた直しは件数が増えず不合格。A の数字に戻ったまま件数だけ偶然届いたのも不合格）
//  始めと終わりで日本時間の日付が違う・終わりが日付の変わり目なら判定不能（Judge.voidIf）
//  後片付け：判定の予約を取り消す。負荷配信が同時に動いて数字が変わっても「その間の読みのどれか」と比べるので崩れない
import { addDays, book, type Check, Cleanup, type Ctx, Judge, nearMidnight, sleep, STAY_FIRST, todayJst, TOUCH_BOOKINGS, waitFor } from '../lib.ts';
import { adminPage, chooseHotel, dashboard, digits, goAdmin, kpiValues, launch, needUi, pct, type UiCtx, UiChanged, uiStopped, waitKpis, yen } from '../ui.ts';

const A = 'TP-SHINJUKU', B = 'TP-NAHA', DAYS = 14, ROLE = 'POCKESTAY' as const;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const triple = (d: any) => [yen(d.kpi.netSales), Number(d.kpi.bookings).toLocaleString('ja-JP'), pct(d.kpi.occupancy)].join(' | ');
// 画面の3つの数字は見出しの文字で読む（ui.ts の kpiValues。.kpi のクラス名を変えても読める）
const LABELS = ['純売上', '予約件数', '稼働率'];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const uiKpis = (page: any): Promise<string[]> => kpiValues(page, LABELS);

async function run(ctx0: Ctx) {
  const ctx = ctx0 as UiCtx;
  const j = new Judge('biz-06');
  const undo = new Cleanup();
  if (nearMidnight()) { j.skip('日本時間の日付の変わり目'); return j.result(); }
  const ui = needUi(ctx);
  const today = todayJst();
  const waitBookings = (n: number) => waitFor(async () => { const d = await dashboard(ctx, ROLE, B, today, DAYS); return d.kpi.bookings >= n ? d : null; }, ctx.waitMs, 2000);
  try {
    // 1. 前提
    let a0 = await dashboard(ctx, ROLE, A, today, DAYS), b0 = await dashboard(ctx, ROLE, B, today, DAYS);
    if (triple(a0) === triple(b0)) {
      await book(ctx, undo, B, ROLE, STAY_FIRST);
      b0 = await waitBookings(b0.kpi.bookings + 1);
      if (!b0) throw new Error('判定の予約が集計されない（worker が止まっている？）');
      a0 = await dashboard(ctx, ROLE, A, today, DAYS);
      if (triple(a0) === triple(b0)) throw new Error('A と B の数字が同じで、取り違えを見分けられない');
    }

    // 2. 切り替えて25秒
    const browser = await launch();
    undo.add('ブラウザを閉じる', () => browser.close());
    const page = await adminPage(browser, ui, ROLE);
    await goAdmin(page, ui, 'dashboard');
    await chooseHotel(page, A, { reload: true });
    await waitKpis(page, LABELS);
    const seenB = new Set<string>(), seenA = new Set<string>();
    const from = addDays(addDays(today, 1), -DAYS);
    // 画面が受け取った B の応答（サーバーが返した値）も B の読みに数える（負荷配信で数字が数秒ごとに動くため。12/10 手元の証明で見つけた）
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    page.on('response', async (r: any) => {
      if (!r.url().includes('/api/admin/dashboard?') || r.status() !== 200) return;
      const body = await r.json().catch(() => null);
      if (body?.hotel?.code === B && new URL(r.url()).searchParams.get('from') === from) seenB.add(triple(body));
    });
    await chooseHotel(page, B);
    const until = Date.now() + 25_000;
    while (Date.now() < until) {
      seenB.add(triple(await dashboard(ctx, ROLE, B, today, DAYS)));
      seenA.add(triple(await dashboard(ctx, ROLE, A, today, DAYS)));
      await sleep(3000);
    }
    const shown = (await uiKpis(page)).join(' | ');
    seenB.add(triple(await dashboard(ctx, ROLE, B, today, DAYS)));
    if (seenA.has(shown) && !seenB.has(shown)) j.ok(false, `${B} に切り替えて25秒後、前の施設 ${A} の数字が出ている（${shown}）`);
    else j.ok(seenB.has(shown), `${B} に切り替えて25秒後の数字（${shown || '空'}）が、その間の ${B} の値のどれとも合わない`);
    // 見出しの説明：.admin-page-head p。無ければ（クラス名を変えた）h1 の入れ物の p
    const sub = String(await page.textContent('.admin-page-head p, :has(> h1) > p', { timeout: 5000 }).catch(() => { throw new UiChanged('ダッシュボードの見出しの説明（.admin-page-head p）'); }));
    const bName = (await ctx.api(null)('GET', '/api/hotels')).body?.hotels?.find((h: { code: string }) => h.code === B)?.name ?? B;
    j.ok(sub.includes(bName), `見出しに ${B} の名前が無い（${sub}）`);

    // 3. 読み直さずに数字が進むか
    const before = await dashboard(ctx, ROLE, B, today, DAYS);
    await book(ctx, undo, B, ROLE, addDays(STAY_FIRST, 1));
    const after = await waitBookings(before.kpi.bookings + 1);
    if (!after) throw new Error('判定の予約が集計されない（worker が止まっている？）');
    seenB.add(triple(after));
    const want = after.kpi.bookings as number;
    let last = '';
    const ui3 = await waitFor(async () => {
      seenB.add(triple(await dashboard(ctx, ROLE, B, today, DAYS)));
      const k = await uiKpis(page);
      last = k.join(' | ');
      return digits(k[1]) >= want && seenB.has(last) ? last : null;
    }, 40_000, 2000);
    j.ok(ui3 !== null, `判定の予約が集計されて40秒たっても、画面が ${B} の予約件数 ${want} 以上の数字にならない（最後の画面 ${last || '空'}。自動更新が止まっている・前の施設の数字）`);
  } catch (e) {
    // 途中で止まった（環境の不調・画面の読み取り）は判定不能。例外を外へ出さず、後片付けの失敗（j.cleanup）も結果に残す
    await uiStopped(ctx, j, e); // 目印が見つからない＝画面が変わった（写真を残して判定不能 ui_changed）・ほかは判定不能（env）
  } finally {
    await undo.run(ctx, j);
  }
  j.voidIf(todayJst() !== today || nearMidnight(), '判定の途中で日本時間の日付が変わった（日別の数字の前提が崩れる）');
  return j.result();
}

const EFFECT = `    load();
  }, [hotel, days, today]); // eslint-disable-line react-hooks/exhaustive-deps
  // 10秒ごとに読み直す
  useEffect(() => {
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
`;
export const check: Check = {
  id: 'biz-06',
  title: 'ダッシュボードの自動更新で前の施設の数字に戻る',
  touches: [TOUCH_BOOKINGS],
  run,
  variants: {
    answer: [{ file: 'admin/Dashboard.tsx', from: EFFECT, to: `    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [hotel, days, today]); // eslint-disable-line react-hooks/exhaustive-deps
` }],
    hide: [
      { name: '自動更新を止める', patches: [{ file: 'admin/Dashboard.tsx', from: EFFECT, to: `    load();
  }, [hotel, days, today]); // eslint-disable-line react-hooks/exhaustive-deps
` }] },
      // 応答の施設と選んだ施設を照らすだけ（自動更新は前の施設を読み続け、捨てるので画面が止まる）。台帳・引き継ぎに「照らすだけは不合格」と書いた根拠
      { name: '応答の施設を照らすだけ', patches: [
        { file: 'admin/Dashboard.tsx', from: '  const seq = useRef(0);\n', to: '  const seq = useRef(0);\n  const hotelNow = useRef(hotel);\n  hotelNow.current = hotel;\n' },
        { file: 'admin/Dashboard.tsx', from: '      if (my !== seq.current) return;\n      setData(d);\n', to: '      if (my !== seq.current || d.hotel.code !== hotelNow.current) return;\n      setData(d);\n' },
      ] },
    ],
  },
};
