// biz-13 稼働率が部屋タイプごとの率の単純平均になる（全室で割っていない）（運営専用。答え：docs/exercises/biz-13/answer.md）
// 仕込み：app/api/src/admin.ts の summarize の稼働率：部屋タイプごとに 予約済み÷全室 を出して平均する（RevPAR も連動してずれる）
// 判定（API）：真の値＝在庫の API（部屋タイプごと・14日ずつ）の Σ予約済み ÷ Σ全室。
//   準備で TP-NAHA の判定の期間に TWN だけ判定の予約5室×3泊（部屋タイプで率が違うように。SGL 60・DBL 40・TWN 30室）。
//   ①TP-NAHA・判定の期間全体（POCKESTAY）②TP-NAHA・予約の入った3泊だけ（本部）で、API の稼働率が真の値と 0.001 以内。
//   真の値はダッシュボードの前後で読み、**前後が同じとき**だけ比べる（違えば読み直す・最大5回。そろわなければ判定不能）。
//   どちらも真の値が 0 でないこと（0 と 0 を比べて合格にしない）。判定の期間に判定以外の予約があれば流さない。稼働率を出さない（0）は不合格。
//   画面の表示（小数1桁）は Dashboard.tsx（組3）の担当なので、ここでは見ない
import { addDays, book, type Check, Cleanup, type Ctx, guardPeriod, hotels, Judge, JUDGE_HOTEL, type Role, STAY_FIRST, STAY_LAST, todayJst, TOUCH_BOOKINGS } from '../lib.ts';

async function truth(ctx: Ctx, role: Role, hotel: string, from: string, to: string): Promise<number> {
  const h = (await hotels(ctx)).find((x) => x.code === hotel);
  if (!h) throw new Error(`施設が無い: ${hotel}`);
  let sold = 0, all = 0;
  for (const rt of h.roomTypes) {
    for (let d = from; d < to; d = addDays(d, 14)) {
      const e = addDays(d, 14) < to ? addDays(d, 14) : to;
      const r = await ctx.api(role)('GET', `/api/admin/inventory?roomTypeId=${rt.id}&from=${d}&to=${e}`);
      if (r.status !== 200) throw new Error(`在庫を読めない（${hotel} ${rt.code} ${d}・${r.status}）`);
      for (const x of r.body.inventory as { total: number; booked: number }[]) { sold += x.booked; all += x.total; }
    }
  }
  return all > 0 ? sold / all : 0;
}

const TRIES = 5;
async function compare(ctx: Ctx, j: Judge, role: Role, hotel: string, stayFrom: string, stayTo: string): Promise<void> {
  const today = todayJst();
  for (let k = 0; k < TRIES; k++) {
    const a = await truth(ctx, role, hotel, stayFrom, stayTo);
    const r = await ctx.api(role)('GET', `/api/admin/dashboard?${new URLSearchParams({ hotel, from: today, to: addDays(today, 1), stayFrom, stayTo })}`);
    const b = await truth(ctx, role, hotel, stayFrom, stayTo);
    if (a !== b) continue; // 間に在庫・予約が動いた → 読み直す
    if (!j.ok(a > 0, `${hotel} ${stayFrom}〜${stayTo}: 真の値が 0（準備の予約が在庫に入っていない）`)) return;
    const got = r.body?.kpi?.occupancy;
    j.ok(r.status === 200 && typeof got === 'number' && Math.abs(got - a) <= 0.001, `${hotel} ${stayFrom}〜${stayTo}: 稼働率 ${got}・真の値 ${a.toFixed(4)}`);
    return;
  }
  j.skip(`${hotel} ${stayFrom}〜${stayTo}: ${TRIES}回読んでも真の値が前後でそろわない`);
}

async function run(ctx: Ctx) {
  const j = new Judge('biz-13');
  const undo = new Cleanup();
  try {
    if (await guardPeriod(ctx, j, [JUDGE_HOTEL])) return j.result();
    const from = addDays(STAY_FIRST, 3);
    for (let i = 0; i < 5; i++) await book(ctx, undo, JUDGE_HOTEL, 'POCKESTAY', from, 3, 'TWN');
    await compare(ctx, j, 'POCKESTAY', JUDGE_HOTEL, STAY_FIRST, addDays(STAY_LAST, 1));
    await compare(ctx, j, 'HQ', JUDGE_HOTEL, from, addDays(from, 3));
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

export const check: Check = {
  id: 'biz-13',
  title: '稼働率が部屋タイプの率の単純平均',
  touches: [TOUCH_BOOKINGS],
  run,
  variants: {
    answer: [{
      file: 'admin.ts',
      from: '  const rates = occ.rows.filter((r) => r.available > 0).map((r) => r.sold / r.available);\n  const occupancy = rates.length > 0 ? rates.reduce((s, x) => s + x, 0) / rates.length : 0;\n',
      to: '  const sold = occ.rows.reduce((s, r) => s + r.sold, 0);\n  const available = occ.rows.reduce((s, r) => s + r.available, 0);\n  const occupancy = available > 0 ? sold / available : 0;\n',
    }],
    hide: [{ name: '稼働率を出さない（0）', patches: [{ file: 'admin.ts', from: 'occupancy: round(occupancy),', to: 'occupancy: 0,' }] }],
  },
};
