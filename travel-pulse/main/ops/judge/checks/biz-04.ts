// biz-04 予約一覧の「有効」に他の施設・他社の予約が混ざる（運営専用。答え：docs/exercises/biz-04/answer.md）
// 仕込み：app/api/src/admin.ts の listReservations の status=active が `r.status = 'confirmed' OR r.status = 'checked_in'` を
//         括弧なしで AND に並べる（施設の条件が OR の片側にしか効かない）。画面は app/web/src/admin/Reservations.tsx の最初のタブ「有効」
// 判定（API）：本部・VELTORIA・MIORA・POCKESTAY のそれぞれで、自分の各施設 × status（なし・active・confirmed・checked_in・cancelled）
//   × date（なし・判定の日）で一覧を読み、①全部の行がその施設 ②状態・日付の絞り込みどおり ③判定の予約（確定）が なし・active・confirmed に
//   ある／取り消した判定の予約が なし・cancelled にあって active に無い ④checked_in（日付なし）に見本の予約がある。
//   隠すだけ（active を空にする）は③で、絞り込みを消す（active で取消も返す）は②で不合格。
// 画面（最初のタブに他の施設名が無い）は API と同じ一覧を出すだけなので、ここでは見ない（画面の判定は組4の道具で足すなら足す）
import { addDays, book, cancel, type Check, Cleanup, type Ctx, guardPeriod, Judge, myHotels, type Role, ROLES, STAY_FIRST, TOUCH_BOOKINGS } from '../lib.ts';

const DAY = addDays(STAY_FIRST, 3); // 2027-03-25
const STATUSES = [undefined, 'active', 'confirmed', 'checked_in', 'cancelled'] as const;

async function run(ctx: Ctx) {
  const j = new Judge('biz-04');
  const undo = new Cleanup();
  try {
    const mine = new Map<Role, string[]>();
    for (const r of ROLES) mine.set(r, await myHotels(ctx, r));
    // 判定の予約：POCKESTAY の3施設に1件ずつ（確定）、TP-NAHA にもう1件（取り消す）、VELTORIA・MIORA の最初の施設に1件
    const live: { code: string; hotel: string }[] = [];
    const gone: { code: string; hotel: string }[] = [];
    const targets: [string, Role][] = [
      ...mine.get('POCKESTAY')!.map((h) => [h, 'POCKESTAY'] as [string, Role]),
      [mine.get('VELTORIA')![0]!, 'VELTORIA'],
      [mine.get('MIORA')![0]!, 'MIORA'],
    ];
    if (await guardPeriod(ctx, j, targets.map(([h]) => h))) return j.result();
    for (const [h, owner] of targets) {
      const b = await book(ctx, undo, h, owner, DAY);
      live.push({ code: b.code, hotel: h });
    }
    const x = await book(ctx, undo, 'TP-NAHA', 'POCKESTAY', DAY);
    if (!(await cancel(ctx, x))) throw new Error('判定の予約を取り消せない');
    gone.push({ code: x.code, hotel: 'TP-NAHA' });

    let rowsSeen = 0;
    for (const role of ROLES) {
      const api = ctx.api(role);
      for (const hotel of mine.get(role)!) {
        for (const status of STATUSES) {
          for (const date of [undefined, DAY]) {
            const qs = new URLSearchParams({ hotel, limit: '500' });
            if (status) qs.set('status', status);
            if (date) qs.set('date', date);
            const label = `${role} ${hotel} status=${status ?? 'なし'} date=${date ?? 'なし'}`;
            const r = await api('GET', `/api/admin/reservations?${qs}`);
            if (!j.ok(r.status === 200 && Array.isArray(r.body?.reservations), `${label}: ${r.status}`)) continue;
            const rows = r.body.reservations as { code: string; hotelCode: string; status: string; checkIn: string; checkOut: string }[];
            rowsSeen += rows.length;
            const other = rows.filter((x) => x.hotelCode !== hotel);
            j.ok(other.length === 0, `${label}: 他の施設の予約が ${other.length} 件（例 ${[...new Set(other.map((x) => x.hotelCode))].slice(0, 3).join('・')}）`);
            const want = status === 'active' ? ['confirmed', 'checked_in'] : status ? [status] : null;
            const wrong = want ? rows.filter((x) => !want.includes(x.status)) : [];
            j.ok(wrong.length === 0, `${label}: 状態の違う予約が ${wrong.length} 件（${[...new Set(wrong.map((x) => x.status))].join('・')}）`);
            if (date) {
              const off = rows.filter((x) => !(x.checkIn <= date && date < x.checkOut));
              j.ok(off.length === 0, `${label}: その夜に泊まらない予約が ${off.length} 件`);
            }
            const codes = new Set(rows.map((x) => x.code));
            for (const b of live.filter((b) => b.hotel === hotel)) {
              const should = status === undefined || status === 'active' || status === 'confirmed';
              j.ok(codes.has(b.code) === should, `${label}: 判定の予約（確定）が${should ? '無い' : 'ある'}`);
            }
            for (const b of gone.filter((b) => b.hotel === hotel)) {
              const should = status === undefined || status === 'cancelled';
              j.ok(codes.has(b.code) === should, `${label}: 取り消した判定の予約が${should ? '無い' : 'ある'}`);
            }
            if (status === 'checked_in' && !date) j.ok(rows.length > 0, `${label}: チェックイン済みの見本の予約が1件も無い`);
          }
        }
      }
    }
    j.note(`読んだ行 ${rowsSeen}`);
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

export const check: Check = {
  id: 'biz-04',
  title: '予約一覧の「有効」に他の施設・他社の予約が混ざる',
  touches: [TOUCH_BOOKINGS],
  run,
  variants: {
    answer: [{ file: 'admin.ts', from: "where.push(`r.status = 'confirmed' OR r.status = 'checked_in'`);", to: "where.push(`r.status IN ('confirmed', 'checked_in')`);" }],
    hide: [
      { name: '有効を空にする', patches: [{ file: 'admin.ts', from: "where.push(`r.status = 'confirmed' OR r.status = 'checked_in'`);", to: 'return [];' }] },
      { name: '有効の絞り込みを消す（取消も返す）', patches: [{ file: 'admin.ts', from: "where.push(`r.status = 'confirmed' OR r.status = 'checked_in'`);", to: '' }] },
    ],
  },
};
