// p2-dup お問い合わせが送り直しで二重に入る（運営専用。答え：docs/exercises/p2-inquiry/answer.md）
// 仕込み：app/web/src/pages/Contact.tsx はページを開くたびに送信の ID（clientRequestId）を1つ作り、応答が遅いと同じ ID で送り直す。
//         見張りの送り手（ops/watch）も古い端末として、夜の窓の一部の行を同じ ID で2回同時に送る。
//         API（app/api/src/feedback.ts の postInquiry）は clientRequestId を受け取るが使わない＝同じ送信が2件になる
// 判定（API・1分に5件の内）：判定のお問い合わせ（メールは目印のドメイン JUDGE_INQUIRY_DOMAIN・本文に毎回ちがう印）だけを見る
//   ①同じ送信の ID で2回同時に送る → 続けてもう1回（画面の送り直しと同じ）→ 行は1件・受け付けた応答の受付番号はその1件のもの
//     （重ねて来た分は 2xx か 409。どれかは 2xx）
//   ②正当な二重：同じ人・同じ本文を別の送信の ID で2回 → 2件残る（本文・メールで捨てる直しは不合格）
//   5xx は不合格。429（回数制限）は判定不能（同じ IP から見張り・ほかの判定が送っていると当たりうる＝環境のせいで不合格にしない。課題台帳 L-99）
// 後片付け：判定のお問い合わせを本部のログインで対応済みにする（戻す記録 restore-pending.json に載せてから送る）
import { type Check, Cleanup, type Ctx, findInquiries, inquiryDone, inquirySlots, INQUIRY_LIMITED as LIMITED, Judge, judgeEmail, judgeName, marker, requestKey, type Res, sendInquiry, TOUCH_INQUIRIES, trackInquiries } from '../lib.ts';

const HOTEL = 'TP-SHINJUKU';
const ok2 = (r: Res) => r.status === 200 || r.status === 201;
const ANCHOR = '  // 受付番号は予約番号と同じ文字で10桁（Q- を付けて予約番号と見分ける）。使われていない番号を選んでから登録する\n';

async function run(ctx: Ctx) {
  const j = new Judge('p2-dup');
  const undo = new Cleanup();
  const mark = marker();
  const since = Date.now() - 5_000;
  try {
    trackInquiries(ctx, undo, 'p2-dup', mark);
    const name = judgeName();
    const email = judgeEmail();
    const body1 = `チェックインの前に荷物だけ預けられますか。${mark}`;
    const body2 = `大浴場は何時まで入れますか。到着が遅くなりそうです。${mark}`;
    const q1 = { category: 'facility', name, email, hotel: HOTEL, body: body1, clientRequestId: requestKey() };
    const q2 = { category: 'facility', name, email, hotel: HOTEL, body: body2 };
    await inquirySlots(ctx, 5);
    const same = await Promise.all([sendInquiry(ctx, q1), sendInquiry(ctx, q1)]);
    same.push(await sendInquiry(ctx, q1));
    const legit = [await sendInquiry(ctx, { ...q2, clientRequestId: requestKey() }), await sendInquiry(ctx, { ...q2, clientRequestId: requestKey() })];
    inquiryDone();
    if ([...same, ...legit].some((r) => r.status === 429)) throw new Error(LIMITED);
    for (const [k, r] of [...same, ...legit].entries()) j.ok(r.status < 500, `${k + 1} 件目の送信が ${r.status}（API が壊れた）`);
    // ①同じ送信
    const accepted = same.filter(ok2);
    j.ok(accepted.length > 0, `同じ送信の3回がどれも受け付けられない（${same.map((r) => r.status).join('・')}）`);
    j.ok(same.every((r) => ok2(r) || r.status === 409), `同じ送信の重ねた分が 2xx・409 以外（${same.map((r) => r.status).join('・')}）`);
    const codes = new Set(accepted.map((r) => String(r.body?.inquiry?.code)));
    j.ok(codes.size <= 1, `同じ送信に別々の受付番号を返した（${[...codes].join('・')}）`);
    // ②正当な二重
    j.ok(legit.every(ok2), `別の送信（同じ人・同じ本文）が受け付けられない（${legit.map((r) => r.status).join('・')}）`);
    const rows = await findInquiries(ctx, 'HQ', (x) => x.body.includes(mark), since);
    const r1 = rows.filter((x) => x.body === body1);
    const r2 = rows.filter((x) => x.body === body2);
    j.ok(r1.length === 1, `同じ送信の ID で3回送った問い合わせが ${r1.length} 件（1件のはず）`);
    if (r1.length === 1 && codes.size === 1) j.ok(r1[0]!.code === [...codes][0], `受け付けた受付番号（${[...codes][0]}）と残った行（${r1[0]!.code}）が違う`);
    j.ok(r2.length === 2, `別の送信 ID で2回送った問い合わせ（同じ人・同じ本文）が ${r2.length} 件（2件残るのが正しい）`);
    j.note(`同じ送信 ${r1.length} 件・別の送信 ${r2.length} 件（応答 ${[...same, ...legit].map((r) => r.status).join('・')}）`);
  } catch (e) {
    j.voidIf(true, `判定の途中で止まった: ${(e as Error).message}`);
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

export const check: Check = {
  id: 'p2-dup',
  title: 'お問い合わせが送り直しで二重に入る',
  touches: [TOUCH_INQUIRIES],
  run,
  variants: {
    // 正解：送信の ID から受付番号を決め、同じ ID なら同じ行を返す（一意の制約で同時の2回も1件）。本来の形は送信の ID の列＋一意の制約（answer.md）
    answer: [
      { file: 'feedback.ts', from: "import type { Pool } from './db.ts';", to: "import { createHash } from 'node:crypto';\nimport type { Pool } from './db.ts';" },
      {
        file: 'feedback.ts',
        from: ANCHOR,
        to: `  const rid = typeof b.clientRequestId === 'string' && /^[0-9a-f]{32}$/.test(b.clientRequestId) ? b.clientRequestId : null;
  if (rid) {
    const abc = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const code = 'Q-' + Array.from(createHash('sha256').update(rid).digest().subarray(0, 10), (x) => abc[x % abc.length]).join('');
    const ins = await pool.query<{ code: string; createdAt: string }>(
      \`INSERT INTO inquiries (code, category, name, email, reservation_code, hotel_id, body)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (code) DO NOTHING RETURNING code, created_at AS "createdAt"\`,
      [code, category, sender.name, sender.email, reservationCode, hotelId, body],
    );
    if (ins.rows[0]) return ins.rows[0];
    return (await pool.query<{ code: string; createdAt: string }>('SELECT code, created_at AS "createdAt" FROM inquiries WHERE code = $1', [code])).rows[0]!;
  }
${ANCHOR}`,
      },
    ],
    // プロセスの中で覚える直し（Map）は、同時の2回が重ならないと合格に見える＝判定で落とせないので隠すだけの直しに入れない（課題台帳 L-97）
    hide: [
      {
        name: '同じ人・同じ本文を10分の間は捨てる（正当な二重も消える・同時の2回は通る）',
        patches: [{
          file: 'feedback.ts',
          from: ANCHOR,
          to: `  const dup = await pool.query<{ code: string; createdAt: string }>(
    "SELECT code, created_at AS \\"createdAt\\" FROM inquiries WHERE email = $1 AND body = $2 AND created_at > now() - interval '10 minutes'", [sender.email, body]);
  if (dup.rows[0]) return dup.rows[0];
${ANCHOR}`,
        }],
      },
    ],
  },
};
