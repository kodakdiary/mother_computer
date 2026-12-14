// biz-08 在庫の「まとめて変更」が1日ずれる（運営専用。答え：docs/exercises/biz-08/answer.md）
// 仕込み：app/api/src/admin.ts の bulkUpdateInventory の SELECT と UPDATE が `stay_date > from AND stay_date <= to`（初日が変わらず、最終日の翌日が変わる。
//         変えた日数は同じなので「N日分を変更しました」は合う。予約済みより少なくできない日の検査も1日ずれる）
// 判定（API）：判定の施設 TP-NAHA の DBL・判定の期間（d0＝3/23 火〜d6＝3/29 月）。元の値を覚える →
//   ①d0〜d6 の料金を1日ずつ別々の値にする → 画面の「まとめて変更」と同じ形（最終日を含めて d1〜d5 を選ぶ＝API には to＝d5 の翌日）で料金 P →
//     d1〜d5＝P、d0・d6 は元のまま、updated＝5
//   ②from＝d1（3/24 水）・to＝3/31（含まない）・曜日＝水だけ → 3/24 だけ変わる（3/31 は変わらない）
//   ③d1 に判定の予約（DBL 1室）を入れ、from＝d1・to＝d4 で室数0 → 409 で何も変わらない
//   最後に、この回が変えうる日（判定の期間の10日）を変える直前の値（lib.ts の snapshotInventory。X9）に戻し、予約を取り消す。
//   保存できなくする（400 等）・両端を含める（>= かつ <=）は①で不合格
import { addDays, book, Cleanup, type Check, type Ctx, guardPeriod, Judge, JUDGE_HOTEL, roomTypeId, snapshotInventory, STAY_FIRST, STAY_LAST, TOUCH_BOOKINGS, TOUCH_INVENTORY } from '../lib.ts';

type Inv = { date: string; total: number; booked: number; price: number };

async function run(ctx: Ctx) {
  const j = new Judge('biz-08');
  const undo = new Cleanup();
  const api = ctx.api('POCKESTAY');
  const rt = await roomTypeId(ctx, JUDGE_HOTEL, 'DBL');
  // 判定の期間に判定以外の予約があれば流さない（予約済みの数が前提とずれ、③の 409 の意味が変わる）
  if (await guardPeriod(ctx, j, [JUDGE_HOTEL])) return j.result();
  const read = async (): Promise<Map<string, Inv>> => {
    const r = await api('GET', `/api/admin/inventory?roomTypeId=${rt}&from=${STAY_FIRST}&to=${addDays(STAY_LAST, 1)}`);
    if (r.status !== 200) throw new Error(`在庫を読めない（${r.status}）`);
    return new Map((r.body.inventory as Inv[]).map((x) => [x.date, x]));
  };
  const orig = await read();
  if (orig.size !== 10) throw new Error(`判定の期間の在庫が ${orig.size} 日しかない`);
  // 戻す先＝この回が変える直前の値（変えうる日＝判定の期間の10日。記録してから変える。合否に関係なく後片付けで戻す。違う日だけ書き戻す）
  await snapshotInventory(ctx, undo, { by: 'biz-08', role: 'POCKESTAY', resource: TOUCH_INVENTORY, cells: [...orig.keys()].map((date) => ({ roomTypeId: rt, date })) });
  try {
    const d = (i: number) => addDays(STAY_FIRST, 1 + i); // d0＝3/23
    // ① 1日ずつ別々の料金
    const set = new Map<string, number>();
    for (let i = 0; i <= 6; i++) {
      const p = 20_000 + i * 111;
      const r = await api('PUT', '/api/admin/inventory', { roomTypeId: rt, date: d(i), price: p });
      if (r.status !== 200) throw new Error(`${d(i)} の料金を変えられない（${r.status}）`);
      set.set(d(i), p);
    }
    const P = 33_333;
    const b1 = await api('PUT', '/api/admin/inventory/bulk', { roomTypeId: rt, from: d(1), to: d(6), price: P });
    j.ok(b1.status === 200 && b1.body?.updated === 5, `① d1〜d5 のまとめて変更が ${b1.status}・${b1.body?.updated ?? b1.body?.error?.code} 日`);
    let now = await read();
    for (let i = 0; i <= 6; i++) {
      const want = i >= 1 && i <= 5 ? P : set.get(d(i));
      j.ok(now.get(d(i))!.price === want, `① ${d(i)} の料金が ${now.get(d(i))!.price}（期待 ${want}）`);
    }
    // ② 曜日を選ぶ：3/24（水）〜3/31（含まない）の水曜だけ
    const P2 = 34_567;
    const b2 = await api('PUT', '/api/admin/inventory/bulk', { roomTypeId: rt, from: d(1), to: STAY_LAST, weekdays: [3], price: P2 });
    j.ok(b2.status === 200 && b2.body?.updated === 1, `② 水曜だけの変更が ${b2.status}・${b2.body?.updated ?? b2.body?.error?.code} 日`);
    now = await read();
    j.ok(now.get(d(1))!.price === P2, `② ${d(1)}（水）の料金が ${now.get(d(1))!.price}（期待 ${P2}）`);
    j.ok(now.get(STAY_LAST)!.price === orig.get(STAY_LAST)!.price, `② ${STAY_LAST}（水・範囲の外）の料金が変わった（${now.get(STAY_LAST)!.price}）`);
    // ③ 予約済みより少なくはできない（判定の予約は d1）
    await book(ctx, undo, JUDGE_HOTEL, 'POCKESTAY', d(1), 1, 'DBL');
    const before = await read();
    const b3 = await api('PUT', '/api/admin/inventory/bulk', { roomTypeId: rt, from: d(1), to: d(4), total: 0 });
    j.ok(b3.status === 409, `③ 予約のある日を含めて室数0 が ${b3.status}（期待 409）`);
    const after = await read();
    const changed = [...before].filter(([k, v]) => after.get(k)!.total !== v.total || after.get(k)!.price !== v.price).map(([k]) => k);
    j.ok(changed.length === 0, `③ 止めたはずなのに変わった日: ${changed.join('・')}`);
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

const SEL = 'stay_date > $2 AND stay_date <= $3';
export const check: Check = {
  id: 'biz-08',
  title: '在庫のまとめて変更が1日ずれる',
  touches: [TOUCH_INVENTORY, TOUCH_BOOKINGS],
  run,
  variants: {
    answer: [{ file: 'admin.ts', from: SEL, to: 'stay_date >= $2 AND stay_date < $3', count: 2 }],
    hide: [
      { name: '両端を含める（>= かつ <=）', patches: [{ file: 'admin.ts', from: SEL, to: 'stay_date >= $2 AND stay_date <= $3', count: 2 }] },
      { name: 'まとめて変更を止める', patches: [{ file: 'admin.ts', from: "if (days < 1 || days > BULK_MAX_DAYS) throw badRequest('invalid_range', `期間は1〜${BULK_MAX_DAYS}日です`);", to: "throw badRequest('invalid_range', '使えません');" }] },
    ],
  },
};
