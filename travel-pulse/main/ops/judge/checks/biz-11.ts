// biz-11 日本時間 0:00〜8:59 の予約が、日別の売上で前の日に入る（運営専用。答え：docs/exercises/biz-11/answer.md）
// 仕込み：app/api/src/worker.ts の applyEvent：計上日を `created_at::date`（DB の接続の時刻帯＝RDS・Docker は UTC）で決める
// 判定（API・集計を待つ）：**日本時間 0:00〜8:57 にだけ流す**（それ以外は判定不能。9:00 以降は UTC と日本時間の日付が同じで、直っていなくても合格に見える）。
//   判定の施設 TP-NAHA の日別の行（昨日 D−1・今日 D）を読む → 判定の予約（金額 X）を作る → D の売上が X 以上増えるまで待ち、D−1 は変わらない。
//   最後に予約を取り消す。TP-NAHA は負荷配信も予約する（宿泊は 3/21 泊まで＝F7）が、直っていれば負荷配信の予約も今日（D）に入るので D−1 は変わらない
//   （参加者・負荷配信の予約が D を増やしても「X 以上」は変わらない）。直っていなければ深夜は D−1 が増え、D は X ほど増えない。
//   待ちの上限で届かないとき：判定の予約の後のイベントがまだ集計されていなければ判定不能（worker が遅い・止まっている）、集計し終わっているのに
//   数字が違えば不合格。集計をやめる直し（処理済みにして書かない）は不合格。全部のイベントを処理せずに捨てる直しは、worker が止まったのと
//   見分けられないので判定不能（処理状況に「遅延」が出続ける＝運営が画面で見る）。始めと終わりで日本時間の日付が違えば判定不能
import { addDays, book, type Check, Cleanup, type Ctx, eventsPending, guardPeriod, jstHour, Judge, JUDGE_HOTEL, nearMidnight, STAY_FIRST, todayJst, TOUCH_BOOKINGS, waitFor } from '../lib.ts';

async function day(ctx: Ctx, today: string): Promise<Map<string, number>> {
  const r = await ctx.api('POCKESTAY')('GET', `/api/admin/dashboard?${new URLSearchParams({ hotel: JUDGE_HOTEL, from: addDays(today, -1), to: addDays(today, 1) })}`);
  if (r.status !== 200) throw new Error(`ダッシュボードを読めない（${r.status}）`);
  return new Map((r.body.dailySales as { date: string; gross: number }[]).map((x) => [x.date, Number(x.gross)]));
}

async function run(ctx: Ctx) {
  const j = new Judge('biz-11');
  const undo = new Cleanup();
  const h = jstHour();
  if (!ctx.ignoreWindow && (h >= 9 || (h === 8 && new Date().getUTCMinutes() >= 57))) { j.skip(`日本時間 0:00〜8:57 にだけ流す（今 ${h}時台）`); return j.result(); }
  if (nearMidnight()) { j.skip('日本時間の日付の変わり目'); return j.result(); }
  const D = todayJst();
  const P = addDays(D, -1);
  try {
    if (await guardPeriod(ctx, j, [JUDGE_HOTEL])) return j.result();
    const g0 = await day(ctx, D);
    const t0 = Date.now();
    const a = await book(ctx, undo, JUDGE_HOTEL, 'POCKESTAY', addDays(STAY_FIRST, 6));
    const reached = (g: Map<string, number>) => (g.get(D) ?? 0) >= (g0.get(D) ?? 0) + a.totalAmount;
    let g1 = await waitFor(async () => { const g = await day(ctx, D); return reached(g) && g; }, ctx.waitMs);
    if (!g1) {
      const drained = await waitFor(async () => !(await eventsPending(ctx, 'POCKESTAY', JUDGE_HOTEL, t0)), ctx.waitMs);
      g1 = await day(ctx, D);
      if (!drained && !reached(g1)) { j.skip('判定の予約が集計されない（未集計のイベントが残っている＝worker が遅い・止まっている、または全部のイベントを捨てている）'); return j.result(); }
    }
    j.ok(reached(g1), `今日（${D}）の売上 +${(g1.get(D) ?? 0) - (g0.get(D) ?? 0)}円（期待 ${a.totalAmount}円以上・集計し終わった後）`);
    j.ok((g1.get(P) ?? 0) === (g0.get(P) ?? 0), `昨日（${P}）の売上が ${(g0.get(P) ?? 0)} → ${(g1.get(P) ?? 0)} 円に変わった`);
  } finally {
    await undo.run(ctx, j);
    j.voidIf(todayJst() !== D, `判定の途中で日本時間の日付が変わった（${D}）`);
  }
  return j.result();
}

export const check: Check = {
  id: 'biz-11',
  title: '日本時間 0:00〜8:59 の予約が前の日に入る',
  touches: [TOUCH_BOOKINGS],
  run,
  variants: {
    answer: [{ file: 'worker.ts', from: 'SELECT created_at::date AS d FROM outbox', to: "SELECT (created_at AT TIME ZONE 'Asia/Tokyo')::date AS d FROM outbox" }],
    hide: [
      { name: '集計をやめる（処理済みにして書かない）', patches: [{ file: 'worker.ts', from: "    const confirmed = ev.type === 'reservation.confirmed';\n", to: "    const confirmed = ev.type === 'reservation.confirmed';\n    return 'applied';\n" }] },
      { name: '全部のイベントを処理せずに捨てる（worker が止まったのと同じ＝判定不能）', expect: 'SKIP', patches: [{ file: 'worker.ts', from: "if (ev.type !== 'reservation.confirmed' && ev.type !== 'reservation.cancelled') return 'ignored';", to: "return 'ignored';" }] },
    ],
  },
};
