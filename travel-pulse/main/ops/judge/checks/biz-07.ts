// biz-07 在庫で部屋タイプを切り替えた後の保存が、前の（最初の）部屋タイプに入る（運営専用。答え：docs/exercises/biz-07/answer.md）
// 仕込み：app/web/src/admin/Inventory.tsx。save の部屋タイプを、施設・施設の一覧が変わったときだけ更新する ref から取る
// 判定（画面＋API）：判定の事業者 POCKESTAY・TP-NAHA・判定の日 2027-03-24
//  1. API で SGL・DBL・TWN のその日の料金を覚える
//  2. 画面：SGL のタブ → DBL のタブ → その日の料金を（元＋1,234円）で保存 → API：DBL が新しい値、SGL・TWN は元のまま
//  3. 読み直して DBL → TWN で同じ（TWN だけが変わる）
//  保存できなくした直しは、その部屋が変わらないので不合格。毎回 API で、その回が変える直前の値（3つの部屋のその日だけ。lib.ts の snapshotInventory）に戻す（X9）
//  画面の保存の応答が返らない・5xx は判定不能（uiWrite）。応答を待ってから戻す（遅れて届いた保存が戻した後に残らない）
import { addDays, Cleanup, type Check, type Ctx, hotels, invKey, inventoryDay, type InvValue, JUDGE_HOTEL, Judge, putInventory, sleep, snapshotInventory, STAY_FIRST, TOUCH_INVENTORY } from '../lib.ts';
import { adminPage, chooseHotel, goAdmin, INV_ANY_CELL, INV_FORM, INV_PRICE, INV_SUBMIT, invCell, launch, needUi, toMonth, type UiCtx, uiStopped, uiWrite } from '../ui.ts';

const DAY = addDays(STAY_FIRST, 2), BUMP = 1234, ROLE = 'POCKESTAY' as const;

async function run(ctx0: Ctx) {
  const ctx = ctx0 as UiCtx;
  const j = new Judge('biz-07');
  const undo = new Cleanup();
  const ui = needUi(ctx);
  try {
    const h = (await hotels(ctx)).find((x) => x.code === JUDGE_HOTEL) as unknown as { roomTypes: { id: number; code: string; name: string }[] } | undefined;
    const rts = ['SGL', 'DBL', 'TWN'].map((c) => h?.roomTypes.find((r) => r.code === c));
    if (rts.some((r) => !r)) throw new Error(`${JUDGE_HOTEL} に SGL・DBL・TWN が無い`);
    const rt = (c: string) => rts.find((r) => r!.code === c)!;
    // 戻す先＝この回が変える直前の値（3つの部屋のその日だけ。記録してから変える。後片付けで戻す＝snapshotInventory が undo に積む）
    const snap = await snapshotInventory(ctx, undo, { by: 'biz-07', role: ROLE, resource: TOUCH_INVENTORY, cells: rts.map((r) => ({ roomTypeId: r!.id, date: DAY })) });
    const base: Record<string, InvValue> = Object.fromEntries(rts.map((r) => [r!.code, snap.get(invKey(r!.id, DAY))!]));
    const orig: Record<string, number> = Object.fromEntries(Object.entries(base).map(([k, v]) => [k, v.price]));
    const restore = async () => { for (const r of rts) await putInventory(ctx, ROLE, r!.id, DAY, base[r!.code]!); };
    const browser = await launch();
    undo.add('ブラウザを閉じる', () => browser.close());
    const page = await adminPage(browser, ui, ROLE);
    // 目印は aria-label・role・label の文字（クラス名 .calendar__cell・.tabs・.inv-editor に頼らない。ui.ts の INV_*）
    const cell = invCell(DAY);
    const tab = async (code: string) => {
      await page.click(`[aria-label="部屋タイプ"] :is(button, [role=tab]):text-is("${rt(code).name}")`);
      await page.waitForSelector(`${cell}[aria-label*="料金${orig[code]}円"]`, { timeout: 15_000 });
    };

    for (const [from, to] of [['SGL', 'DBL'], ['DBL', 'TWN']] as const) {
      await goAdmin(page, ui, 'inventory');
      await chooseHotel(page, JUDGE_HOTEL, { reload: true });
      await page.waitForSelector(INV_ANY_CELL, { timeout: 20_000 });
      await toMonth(page, DAY);
      await tab(from);
      await tab(to);
      await page.click(cell);
      await page.waitForSelector(INV_FORM);
      await page.locator(INV_PRICE).fill(String(orig[to]! + BUMP));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await uiWrite(page, (q: any) => q.url().includes('/api/admin/inventory') && q.method() === 'PUT', () => page.click(INV_SUBMIT, { timeout: 5000 }).catch(() => {}));
      await sleep(500);
      const now: Record<string, number> = {};
      for (const r of rts) now[r!.code] = (await inventoryDay(ctx, ROLE, r!.id, DAY)).price;
      j.ok(now[to] === orig[to]! + BUMP, `${from}→${to} で保存：${to} が ${now[to]}（${orig[to]! + BUMP} のはず）`);
      for (const r of rts) if (r!.code !== to) j.ok(now[r!.code] === orig[r!.code], `${from}→${to} で保存：触っていない ${r!.code} が ${orig[r!.code]} → ${now[r!.code]}`);
      await restore();
    }
  } catch (e) {
    // 途中で止まった（環境の不調・画面の読み取り）は判定不能。例外を外へ出さず、後片付けの失敗（j.cleanup）も結果に残す
    await uiStopped(ctx, j, e); // 目印が見つからない＝画面が変わった（写真を残して判定不能 ui_changed）・ほかは判定不能（env）
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

export const check: Check = {
  id: 'biz-07',
  title: '部屋タイプを切り替えた後の保存が前の部屋タイプに入る',
  touches: [TOUCH_INVENTORY],
  run,
  variants: {
    answer: [{ file: 'admin/Inventory.tsx', from: '    const target = current.current;\n', to: '    const target = rt;\n' }],
    hide: [{ name: '保存できなくする', patches: [{ file: 'admin/Inventory.tsx', from: 'disabled={!!err || !changed || busy}', to: 'disabled' }] }],
  },
};
