// biz-09 在庫の保存に失敗しても「更新しました」が出て、画面の数字も変わる（運営専用。答え：docs/exercises/biz-09/answer.md）
// 仕込み：app/web/src/admin/Inventory.tsx の save。先に画面と「更新しました」、API の失敗（409・通信の失敗）は表示も巻き戻しもしない
// 判定（画面＋API）：判定の事業者 POCKESTAY・TP-NAHA・最初の部屋タイプ（タブを切り替えない＝biz-07 の仕込みに当たらない）・判定の日 2027-03-25
//  ① その日を開いた後に判定の予約を1件（画面の予約済みは古いまま）→ 室数を画面の予約済みの数にして保存（サーバーは 409）
//     → 失敗の表示（エラーのお知らせ・role=alert・alert のダイアログ）があり成功のお知らせ（.toast--ok）が無い・カレンダーの室数が元のまま・読み直しても元のまま
//  ② 保存の通信をブラウザで切って料金を変える → 同じ（料金が元のまま）
//  ③ 室数を（予約済み＋5）にして保存 → 成功のお知らせ（.toast--ok。文言は問わない）・API も新しい値（お知らせを全部消す直しはここで不合格）
//  後片付け：室数・料金を、この回が変える直前の値（lib.ts の snapshotInventory。X9）に戻し、判定の予約を取り消す。戻す PUT が 200 でなければ記録に残る
//  ①③の保存の応答が返らない・5xx は判定不能（uiWrite）。② はわざと切るので別。確認のダイアログ（confirm）は受け入れる
//  画面の読み取り（カレンダーの室数「残り/室数」・aria-label の「料金◯円」）が読めなければ判定不能（参加者の不合格にしない）
// 設計からの変更：設計の「室数を0に」は編集欄が保存の前に止める（サーバーに届かない）ので、画面を開いた後に予約を入れて 409 を起こす
import { addDays, book, Cleanup, type Check, type Ctx, invKey, inventoryDay, JUDGE_HOTEL, Judge, roomTypeId, sleep, snapshotInventory, STAY_FIRST, TOUCH_BOOKINGS, TOUCH_INVENTORY } from '../lib.ts';
import { adminPage, chooseHotel, dialogs, goAdmin, INV_ANY_CELL, INV_FORM, INV_PRICE, INV_SUBMIT, INV_TOTAL, invCell, launch, needUi, type Page, toMonth, type UiAccess, type UiCtx, uiStopped, uiWrite } from '../ui.ts';

const DAY = addDays(STAY_FIRST, 3), ROLE = 'POCKESTAY' as const;
// 目印は aria-label・label の文字（クラス名に頼らない。ui.ts の INV_*）。お知らせは .toast--ok か role=status の中（12/11）
const CELL = invCell(DAY);

async function open(page: Page, ui: UiAccess) {
  await goAdmin(page, ui, 'inventory');
  await chooseHotel(page, JUDGE_HOTEL, { reload: true });
  await page.waitForSelector(INV_ANY_CELL, { timeout: 20_000 });
  await toMonth(page, DAY);
  await page.waitForSelector(`${CELL}:not(:disabled)`, { timeout: 15_000 });
  await page.click(CELL);
  await page.waitForSelector(INV_FORM);
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const isPut = (q: any) => q.url().includes('/api/admin/inventory') && q.method() === 'PUT';
/** カレンダーのその日の室数（「残り/室数」の後ろ）。読めなければ判定不能 */
function cellTotal(text: string): number {
  const m = text.match(/\/\s*(\d+)/);
  if (!m) throw new Error(`カレンダーの ${DAY} の室数を読めない（${text}）`);
  return Number(m[1]);
}
/** カレンダーのその日の料金（aria-label の「料金◯円」）。読めなければ判定不能 */
function cellPrice(label: string): number {
  const m = label.replace(/[,，]/g, '').match(/料金\s*(\d+)\s*円/);
  if (!m) throw new Error(`カレンダーの ${DAY} の料金を読めない（${label}）`);
  return Number(m[1]);
}
// 保存して、その後の表示を集める（成功の通知・失敗の表示・カレンダーのその日）。aborted＝通信をわざと切る（② は応答を確かめない）
async function saveAndLook(page: Page, aborted = false): Promise<{ ok: string[]; errs: string[]; cell: string; label: string }> {
  const before = dialogs(page).length;
  const click = () => page.click(INV_SUBMIT, { timeout: 5000 });
  if (aborted) {
    const sent = page.waitForRequest(isPut, { timeout: 8000 }).catch(() => null);
    await click();
    await sent;
  } else {
    await uiWrite(page, isPut, click);
  }
  await sleep(2000);
  const shown = await page.evaluate((sel: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const doc = (globalThis as any).document;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const vis = (e: any) => !!e && e.getClientRects().length > 0 && String(e.textContent ?? '').trim() !== '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ok = [...new Set([...doc.querySelectorAll('.toast--ok, [role=status][aria-live] > *')])].filter(vis).map((e: any) => String(e.textContent).trim());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const errs = [...doc.querySelectorAll('.toast--error, [role=alert], .inv-editor .error, form .error')].filter(vis).map((e: any) => String(e.textContent).trim());
    const c = doc.querySelector(sel);
    return { ok, errs, cell: String(c?.textContent ?? ''), label: String(c?.getAttribute('aria-label') ?? '') };
  }, CELL);
  return { ...shown, errs: [...shown.errs, ...dialogs(page).slice(before)] };
}

async function run(ctx0: Ctx) {
  const ctx = ctx0 as UiCtx;
  const j = new Judge('biz-09');
  const undo = new Cleanup();
  const ui = needUi(ctx);
  try {
    const rt = await roomTypeId(ctx, JUDGE_HOTEL);
    // 戻す先＝この回が変える直前の値（そのマスだけ。記録してから変える。後片付けで戻す）
    const base = (await snapshotInventory(ctx, undo, { by: 'biz-09', role: ROLE, resource: TOUCH_INVENTORY, cells: [{ roomTypeId: rt, date: DAY }] })).get(invKey(rt, DAY))!;
    const orig = { ...base, booked: (await inventoryDay(ctx, ROLE, rt, DAY)).booked };
    const browser = await launch();
    undo.add('ブラウザを閉じる', () => browser.close());
    const page = await adminPage(browser, ui, ROLE);
    const inputs = { nth: (i: number) => page.locator(i === 0 ? INV_TOTAL : INV_PRICE) }; // 0＝販売室数・1＝料金（label の文字で探す）

    // ① 予約済みより少ない室数（サーバーが断る）
    await open(page, ui);
    await book(ctx, undo, JUDGE_HOTEL, ROLE, DAY);
    const booked = (await inventoryDay(ctx, ROLE, rt, DAY)).booked;
    if (booked <= orig.booked) throw new Error('判定の予約が在庫に入っていない');
    await inputs.nth(0).fill(String(orig.booked));
    const r1 = await saveAndLook(page);
    j.ok(!r1.ok.length, `① 予約済みより少ない室数：「${r1.ok[0]}」が出た`);
    j.ok(r1.errs.length > 0, '① 予約済みより少ない室数：失敗の表示が無い');
    j.ok(cellTotal(r1.cell) === orig.total, `① 予約済みより少ない室数：カレンダーの室数が元の ${orig.total} でない（${r1.cell}）`);
    j.ok((await inventoryDay(ctx, ROLE, rt, DAY)).total === orig.total, '① サーバーの室数が変わった');
    await open(page, ui);
    j.ok(cellTotal(String(await page.textContent(CELL))) === orig.total, '① 読み直すと室数が元の値でない');

    // ② 通信を切る
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.route('**/api/admin/inventory', (route: any) => (route.request().method() === 'PUT' ? route.abort('failed') : route.continue()));
    await inputs.nth(1).fill(String(orig.price + 777));
    const r2 = await saveAndLook(page, true);
    await page.unroute('**/api/admin/inventory');
    j.ok(!r2.ok.length, `② 通信が切れた：「${r2.ok[0]}」が出た`);
    j.ok(r2.errs.length > 0, '② 通信が切れた：失敗の表示が無い');
    j.ok(cellPrice(r2.label) === orig.price, `② 通信が切れた：カレンダーの料金が元の ${orig.price} 円でない（${r2.label}）`);

    // ③ ふつうに成功する変更
    await open(page, ui);
    const want = booked + 5;
    await inputs.nth(0).fill(String(want));
    const r3 = await saveAndLook(page);
    j.ok(r3.ok.length > 0, '③ 成功する変更：成功のお知らせが無い');
    j.ok((await inventoryDay(ctx, ROLE, rt, DAY)).total === want, `③ 成功する変更：サーバーの室数が ${want} でない`);
    j.ok(cellTotal(r3.cell) === want, `③ 成功する変更：カレンダーの室数が ${want} でない（${r3.cell}）`);
  } catch (e) {
    // 途中で止まった（環境の不調・画面の読み取り）は判定不能。例外を外へ出さず、後片付けの失敗（j.cleanup）も結果に残す
    await uiStopped(ctx, j, e); // 目印が見つからない＝画面が変わった（写真を残して判定不能 ui_changed）・ほかは判定不能（env）
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

// 仕込みの save の本体（部屋タイプを決める2行は biz-07 の置き換えと重ならないよう含めない）
const TOAST = "toast(`${date.replace(/-/g, '/')} の${patch.total !== undefined && patch.price !== undefined ? '室数と料金' : patch.total !== undefined ? '室数' : '料金'}を更新しました`);\n";
const PUT = "await api('/api/admin/inventory', { method: 'PUT', admin: true, json: { roomTypeId: target.id, date, ...patch } });\n";
const BODY = '    setRows((list) => list && list.map((r) => (r.date === date ? { ...r, ...patch } : r)));\n'
  + '    ' + TOAST
  + '    try {\n'
  + '      ' + PUT
  + '    } catch (e) {\n'
  + '      onAuthError(e);\n'
  + '    }\n'
  + '    return true;\n';
const fixed = (toasts: boolean) => '    try {\n'
  + '      ' + PUT
  + (toasts ? '      ' + TOAST : '')
  + '      await load();\n'
  + '      return true;\n'
  + '    } catch (e) {\n'
  + '      onAuthError(e);\n'
  + (toasts ? "      toast((e as Error).message, 'error');\n" : '')
  + '      await load();\n'
  + '      return false;\n'
  + '    }\n';
const COMMENT = '  // 画面はすぐ新しい値にして、保存は後ろで送る\n';
export const check: Check = {
  id: 'biz-09',
  title: '在庫の保存に失敗しても「更新しました」',
  touches: [TOUCH_INVENTORY, TOUCH_BOOKINGS],
  run,
  variants: {
    answer: [{ file: 'admin/Inventory.tsx', from: COMMENT, to: '' }, { file: 'admin/Inventory.tsx', from: BODY, to: fixed(true) }],
    hide: [{ name: 'お知らせを全部消す（結果は待つ）', patches: [{ file: 'admin/Inventory.tsx', from: COMMENT, to: '' }, { file: 'admin/Inventory.tsx', from: BODY, to: fixed(false) }] }],
  },
};
