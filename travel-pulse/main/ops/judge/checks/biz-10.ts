// biz-10 取り消しの返金が日別の売上に入らず、純売上が減らない（運営専用。答え：docs/exercises/biz-10/answer.md）
// 仕込み：app/api/src/worker.ts の applyEvent：日別の売上の行が既にあるときの更新（ON CONFLICT DO UPDATE）が返金（refunds）を足さない
//         （取消件数 cancels は数える）。その日の最初のイベントが取り消しのときだけ返金が入る
// 判定（API・集計を待つ）：判定の施設 TP-NAHA の日別の売上（昨日〜明日の3日分の合計。biz-11 が直っていなくても日付のずれに左右されない）。
//   ①判定の予約 A・B を作る（＝今日の行がある状態で取り消す。行が無いと仕込みが出ない）
//   ②A を管理の API で取り消す → 返金が A の金額以上・取消件数が1以上増える
//   ③B も取り消す → 返金が A＋B 以上（返金を「足す」でなく「上書き」にした直しは ③で不合格）
// ■ 見るのは判定が作った予約・取り消しのイベントだけ（X10＝12/10 決定。GPT ⑬）：
//   - 自分のイベントが集計されたかは、判定の事業者（POCKESTAY）の施設の「未処理のイベントの数」（ダッシュボードの処理状況）が、
//     操作の前の数（判定の前からの未処理＝DLQ に落ちたもの等。数が落ち着くまで待ってから読む）に戻ったかで見る。
//     負荷配信は POCKESTAY の3施設に予約しない（X8）ので、この数を動かすのは判定と参加者の手の操作だけ
//   - 未処理のまま（待ちの上限まで戻らない）＝判定不能（worker が遅い・止まっている・DLQ に落ちた・取り消しを捨てている。運営が見る）
//   - 処理済みなのに返金・件数が合わない＝不合格。合う＝合格
//   - DLQ の全体の件数は判定に使わない（採点の道具 ops/score-all.sh が診断として表に添えるだけ）
//   - 判定の途中で「判定の前からの未処理」が処理されて数が前より減ったら、数で自分のイベントを確かめられないので、不合格にはしない（判定不能）
//   前に抜けた分は問わない（直した後の取り消しだけを見る）。始めと終わりで日本時間の日付が違えば判定不能
import { addDays, book, cancel, type Check, Cleanup, type Ctx, guardPeriod, Judge, JUDGE_HOTEL, nearMidnight, sleep, STAY_FIRST, todayJst, TOUCH_BOOKINGS, waitFor } from '../lib.ts';

type Sum = { gross: number; refunds: number; bookings: number; cancels: number };
async function sums(ctx: Ctx, today: string): Promise<Sum> {
  const r = await ctx.api('POCKESTAY')('GET', `/api/admin/dashboard?${new URLSearchParams({ hotel: JUDGE_HOTEL, from: addDays(today, -1), to: addDays(today, 2) })}`);
  if (r.status !== 200) throw new Error(`ダッシュボードを読めない（${r.status}）`);
  const s: Sum = { gross: 0, refunds: 0, bookings: 0, cancels: 0 };
  for (const x of r.body.dailySales as Sum[]) for (const k of Object.keys(s) as (keyof Sum)[]) s[k] += Number(x[k]) || 0;
  return s;
}

/** POCKESTAY の施設の未処理のイベントの数（処理状況）。読めなければ例外（判定不能） */
async function pending(ctx: Ctx): Promise<number> {
  const t = todayJst();
  const r = await ctx.api('POCKESTAY')('GET', `/api/admin/dashboard?${new URLSearchParams({ hotel: JUDGE_HOTEL, from: t, to: addDays(t, 1) })}`);
  const n = Number(r.body?.pipeline?.pendingEvents);
  if (r.status !== 200 || !Number.isInteger(n) || n < 0) throw new Error(`処理状況（未処理のイベントの数）を読めない（${r.status}）`);
  return n;
}

/**
 * 判定の前からの未処理の数：0 になるか、3回続けて同じになるまで待つ（上限 waitMs）。間隔は waitMs の 1/12（本番 60 秒なら5秒＝15秒変わらない）。
 * 前の判定の送り直し待ちのイベントが数秒止まって見えた後に処理されると、自分の分と入れ替わって数が合い、早く読みすぎる（12/10 レビュー）ので短くしない
 */
async function baseline(ctx: Ctx): Promise<number> {
  const end = Date.now() + ctx.waitMs;
  const step = Math.max(200, Math.min(5000, Math.floor(ctx.waitMs / 12)));
  let prev = await pending(ctx);
  let same = 0;
  while (prev > 0 && same < 3 && Date.now() < end) {
    await sleep(step);
    const n = await pending(ctx);
    same = n === prev ? same + 1 : 0;
    prev = n;
  }
  return prev;
}

interface Base { n: number; drift: boolean }
/** 自分のイベントが集計されるまで待つ：未処理の数が判定の前の数以下に戻れば true。前より減ったら drift（数で確かめられない） */
async function ownDone(ctx: Ctx, b: Base): Promise<{ done: boolean; last: number }> {
  let last = -1;
  const done = await waitFor(async () => {
    last = await pending(ctx);
    if (last < b.n) b.drift = true;
    return last <= b.n;
  }, ctx.waitMs);
  return { done: !!done, last };
}

async function run(ctx: Ctx) {
  const j = new Judge('biz-10');
  const undo = new Cleanup();
  if (nearMidnight()) { j.skip('日本時間の日付の変わり目'); return j.result(); }
  const today = todayJst();
  const b: Base = { n: 0, drift: false };
  const unprocessed = (what: string, last: number) =>
    j.skip(`${what}のイベントが集計されない（未処理 ${last} 件・判定の前から ${b.n} 件）。worker が遅い・止まっている・DLQ に落ちた・取り消しを捨てている、のどれか（判定が作ったイベントだけを見ている）`);
  const steps = async (): Promise<void> => {
    if (await guardPeriod(ctx, j, [JUDGE_HOTEL])) return;
    b.n = await baseline(ctx);
    if (b.n > 0) j.note(`判定の前からの未処理のイベント ${b.n} 件（DLQ に落ちたもの等）は数から除いて見る`);
    const s0 = await sums(ctx, today);
    const day = addDays(STAY_FIRST, 5);
    const a = await book(ctx, undo, JUDGE_HOTEL, 'POCKESTAY', day);
    const bb = await book(ctx, undo, JUDGE_HOTEL, 'POCKESTAY', day);
    const p1 = await ownDone(ctx, b);
    if (!p1.done) { unprocessed('判定の予約2件', p1.last); return; }
    const s1 = await sums(ctx, today);
    j.ok(s1.bookings >= s0.bookings + 2, `① 判定の予約2件のイベントは集計されたのに、予約件数 +${s1.bookings - s0.bookings}`);
    if (j.failed) return;
    if (!(await cancel(ctx, a))) throw new Error('判定の予約を取り消せない');
    const p2 = await ownDone(ctx, b);
    if (!p2.done) { unprocessed('取り消し（1件目）', p2.last); return; }
    const s2 = await sums(ctx, today);
    j.ok(s2.refunds >= s1.refunds + a.totalAmount && s2.cancels >= s1.cancels + 1, `② 取り消し（${a.totalAmount}円）のイベントは集計されたのに、返金 +${s2.refunds - s1.refunds}円・取消件数 +${s2.cancels - s1.cancels}`);
    if (j.failed) return;
    if (!(await cancel(ctx, bb))) throw new Error('判定の予約を取り消せない');
    const p3 = await ownDone(ctx, b);
    if (!p3.done) { unprocessed('取り消し（2件目）', p3.last); return; }
    const s3 = await sums(ctx, today);
    j.ok(s3.refunds >= s1.refunds + a.totalAmount + bb.totalAmount && s3.cancels >= s1.cancels + 2, `③ 2件目の取り消し（${bb.totalAmount}円）の後、2件の合計の返金 +${s3.refunds - s1.refunds}円（期待 ${a.totalAmount + bb.totalAmount}円以上）・取消件数 +${s3.cancels - s1.cancels}`);
  };
  try {
    await steps();
  } finally {
    await undo.run(ctx, j);
    j.voidIf(todayJst() !== today, `判定の途中で日本時間の日付が変わった（${today}）`);
    j.voidIf(j.failed && b.drift, `判定の途中で、判定の前からの未処理のイベントが処理されて数が減った（${b.n} 件から）。自分のイベントが集計されたかを数で確かめられない`);
  }
  return j.result();
}

export const check: Check = {
  id: 'biz-10',
  title: '取り消しの返金が日別の売上に入らない',
  touches: [TOUCH_BOOKINGS],
  run,
  variants: {
    answer: [{ file: 'worker.ts', from: '         gross = daily_sales.gross + EXCLUDED.gross,\n', to: '         gross = daily_sales.gross + EXCLUDED.gross,\n         refunds = daily_sales.refunds + EXCLUDED.refunds,\n' }],
    hide: [
      // 取り消しのイベントを処理済みにして売上には書かない（未処理のまま残すと処理状況に「遅延」が出続け、判定は判定不能＝運営が見る）
      { name: '取り消しを数えない（処理済みにして書かない）', patches: [{ file: 'worker.ts', from: "    const confirmed = ev.type === 'reservation.confirmed';\n", to: "    const confirmed = ev.type === 'reservation.confirmed';\n    if (!confirmed) return 'applied';\n" }] },
      // 取り消しのイベントを処理しない（未処理のまま残る）。判定が作ったイベントが集計されない＝判定不能（X10：DLQ に落ちた場合と見分けない。運営が見る）
      { name: '取り消しを捨てる（処理しない）', expect: 'SKIP', patches: [{ file: 'worker.ts', from: "if (ev.type !== 'reservation.confirmed' && ev.type !== 'reservation.cancelled') return 'ignored';", to: "if (ev.type !== 'reservation.confirmed') return 'ignored';" }] },
      { name: '返金を上書きする（足さない）', patches: [{ file: 'worker.ts', from: '         gross = daily_sales.gross + EXCLUDED.gross,\n', to: '         gross = daily_sales.gross + EXCLUDED.gross,\n         refunds = EXCLUDED.refunds,\n' }] },
    ],
  },
};
