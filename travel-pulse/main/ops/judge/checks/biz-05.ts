// biz-05 ダッシュボードのキャンセル率が、選んだ施設ではなく「触ってよい施設」全部（本部は全施設）で数えられる（運営専用。答え：docs/exercises/biz-05/answer.md）
// 仕込み：app/api/src/admin.ts の summarize のキャンセル率のクエリが、処理状況（pipeline）と同じ hotelIds（本部は null＝全部）で数える
// 判定（API）：準備で TP-NAHA に判定の予約2件（うち1件取り消し）、TP-SHINJUKU に2件（取り消し0）を今日作る（施設で率が違うように）。
//   POCKESTAY・VELTORIA・本部で、自分の各施設のダッシュボード（from＝今日・to＝明日）の cancelRate と、予約一覧（絞り込みなし）から数えた
//   「今日（日本時間）作られた予約のうち取り消し」の率を比べる。一覧をダッシュボードの前後で読み、**前後の率が同じとき**だけ比べる
//   （負荷配信の予約・取り消しが間に入ると、前後の間に正しい値があるとは言えない）。違えば読み直す（最大5回）。そろわない施設は数えない。
//   一覧が500件で今日の分を数え切れない施設も数えない。TP-NAHA・TP-SHINJUKU が数えられなければ判定不能。
//   数字を出さない（0 にする）は TP-NAHA（0.5 前後）で不合格。始めと終わりで日本時間の日付が違えば判定不能
import { addDays, book, cancel, type Check, Cleanup, type Ctx, guardPeriod, jstDateOf, Judge, myHotels, nearMidnight, type Role, STAY_FIRST, todayJst, TOUCH_BOOKINGS } from '../lib.ts';

const TRIES = 5;

// 今日の予約の件数と取り消しの件数（前後で両方同じなら、その間に今日の予約は増えも取り消されもしていない）
async function listRate(ctx: Ctx, role: Role, hotel: string, today: string): Promise<{ rate: number; key: string } | null> {
  const r = await ctx.api(role)('GET', `/api/admin/reservations?${new URLSearchParams({ hotel, limit: '500' })}`);
  if (r.status !== 200) throw new Error(`${role} ${hotel} の予約一覧が ${r.status}`);
  const rows = r.body.reservations as { status: string; createdAt: string }[];
  const todays = rows.filter((x) => jstDateOf(x.createdAt) === today);
  // 500件に届いて、いちばん古い行も今日 → 今日の分を全部は読めていない
  if (rows.length >= 500 && jstDateOf(rows[rows.length - 1]!.createdAt) === today) return null;
  const c = todays.filter((x) => x.status === 'cancelled').length;
  return { rate: todays.length ? c / todays.length : 0, key: `${c}/${todays.length}` };
}

async function run(ctx: Ctx) {
  const j = new Judge('biz-05');
  const undo = new Cleanup();
  if (nearMidnight()) { j.skip('日本時間の日付の変わり目'); return j.result(); }
  const today = todayJst();
  try {
    if (await guardPeriod(ctx, j, ['TP-NAHA', 'TP-SHINJUKU'])) return j.result();
    const day = addDays(STAY_FIRST, 4);
    const first = await book(ctx, undo, 'TP-NAHA', 'POCKESTAY', day);
    await book(ctx, undo, 'TP-NAHA', 'POCKESTAY', day);
    await book(ctx, undo, 'TP-SHINJUKU', 'POCKESTAY', day);
    await book(ctx, undo, 'TP-SHINJUKU', 'POCKESTAY', day);
    if (!(await cancel(ctx, first))) throw new Error('判定の予約を取り消せない');

    const must = new Set(['TP-NAHA', 'TP-SHINJUKU']);
    const counted = new Set<string>();
    for (const role of ['POCKESTAY', 'VELTORIA', 'HQ'] as Role[]) {
      for (const hotel of await myHotels(ctx, role)) {
        let done = false;
        for (let k = 0; k < TRIES && !done; k++) {
          const a = await listRate(ctx, role, hotel, today);
          const d = await ctx.api(role)('GET', `/api/admin/dashboard?${new URLSearchParams({ hotel, from: today, to: addDays(today, 1) })}`);
          const b = await listRate(ctx, role, hotel, today);
          if (!j.ok(d.status === 200, `${role} ${hotel} のダッシュボードが ${d.status}`)) { done = true; break; }
          if (a === null || b === null) { j.note(`${role} ${hotel}: 今日の予約が500件を超え、一覧から数えられない（飛ばす）`); done = true; break; }
          if (a.key !== b.key) continue; // 間に予約・取り消しが入った → 読み直す
          const got = d.body?.kpi?.cancelRate;
          j.ok(typeof got === 'number' && Math.abs(got - a.rate) <= 0.0006, `${role} ${hotel}: キャンセル率 ${got}・一覧から ${a.rate.toFixed(3)}（${a.key}）`);
          if (role !== 'HQ') counted.add(hotel);
          done = true;
        }
        if (!done) j.note(`${role} ${hotel}: ${TRIES}回読んでも一覧の率が前後でそろわない（飛ばす）`);
      }
    }
    for (const h of must) if (!counted.has(h)) j.skip(`${h} を数えられなかった`);
  } finally {
    await undo.run(ctx, j);
  }
  j.voidIf(todayJst() !== today, `判定の途中で日本時間の日付が変わった（${today}）`);
  return j.result();
}

export const check: Check = {
  id: 'biz-05',
  title: 'キャンセル率の数える範囲が選んだ施設でない',
  touches: [TOUCH_BOOKINGS],
  run,
  variants: {
    answer: [
      { file: 'admin.ts', from: "WHERE ($1::int[] IS NULL OR hotel_id = ANY($1::int[])) AND (created_at AT TIME ZONE 'Asia/Tokyo')::date >= $2", to: "WHERE hotel_id = ANY($1::int[]) AND (created_at AT TIME ZONE 'Asia/Tokyo')::date >= $2" },
      { file: 'admin.ts', from: '[hotelIds, from, to],', to: '[ids, from, to],' },
    ],
    hide: [{ name: 'キャンセル率を出さない（0）', patches: [{ file: 'admin.ts', from: 'cancelRate: total > 0 ? round(cancelled / total) : 0,', to: 'cancelRate: 0,' }] }],
  },
};
