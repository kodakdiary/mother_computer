// p2-mix 同時に送ったお問い合わせで、名前・メールが別の人のものになる（運営専用。答え：docs/exercises/p2-inquiry/answer.md）
// 仕込み：app/api/src/feedback.ts の postInquiry が、送り主（名前・メール）をモジュールの共有の状態（sender）に入れ、
//         ホテルの確かめ・受付番号の確かめ（DB の問い合わせ）を待ってから、その共有の状態で登録する。同時に来た別の要求が上書きする
//         （Node は1本の流れなので、待ちが無いと起きない。施設・種類・本文は取り違えない＝biz-03 の判定に効かない：overview X4）
// 判定（API・1分に5件の内）：判定のお問い合わせ（目印のドメイン・本文に毎回ちがう印）を、別々の人として5件同時に送る × 3回（約3分）。
//   全部 2xx・本文ごとに1件・その行の名前・メール・施設が、その本文を送った人のもの → 合格。1件でも別の人 → 不合格。
//   要求は先に接続を温めてから同時に送る（届く時刻のずれを小さくする）。重ならなければ仕込みが見えない＝見逃しうる（課題台帳 L-97）
// 後片付け：判定のお問い合わせを本部のログインで対応済みにする
import { type Check, Cleanup, type Ctx, findInquiries, inquiryDone, inquirySlots, INQUIRY_LIMITED as LIMITED, Judge, judgeEmail, judgeName, marker, requestKey, sendInquiry, TOUCH_INQUIRIES, trackInquiries } from '../lib.ts';

const ROUNDS = 3;
const PER = 5;
const HOTELS = ['TP-SHINJUKU', 'TP-NAMBA', 'TP-NAHA', undefined, 'TP-NAHA'];
const BODIES = ['駐車場は予約が要りますか。', '部屋に電子レンジはありますか。', '領収書の宛名を会社名にできますか。', '近くにコインランドリーはありますか。', 'ベビーベッドを貸していただけますか。'];

async function run(ctx: Ctx) {
  const j = new Judge('p2-mix');
  const undo = new Cleanup();
  const mark = marker();
  const since = Date.now() - 5_000;
  try {
    trackInquiries(ctx, undo, 'p2-mix', mark);
    const sent: { name: string; email: string; hotel?: string; body: string }[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const qs = Array.from({ length: PER }, (_, k) => ({
        category: 'facility', name: judgeName(), email: judgeEmail(), hotel: HOTELS[k], body: `${BODIES[k]}${mark}${round + 1}-${k + 1}`, clientRequestId: requestKey(),
      }));
      await inquirySlots(ctx, PER);
      await Promise.all(qs.map(() => ctx.api(null)('GET', '/api/health').catch(() => null))); // 接続を温める
      const res = await Promise.all(qs.map((q) => sendInquiry(ctx, q)));
      inquiryDone();
      if (res.some((r) => r.status === 429)) throw new Error(LIMITED);
      for (const [k, r] of res.entries()) {
        j.ok(r.status === 201 || r.status === 200, `${round + 1} 回目の ${k + 1} 件目が ${r.status}${r.status >= 500 ? '（API が壊れた）' : ''}`);
      }
      sent.push(...qs);
    }
    const rows = await findInquiries(ctx, 'HQ', (x) => x.body.includes(mark), since);
    let mixed = 0;
    const ex: string[] = [];
    for (const q of sent) {
      const r = rows.filter((x) => x.body === q.body);
      if (!j.ok(r.length === 1, `本文「…${q.body.slice(-6)}」の行が ${r.length} 件（1件のはず）`)) continue;
      const x = r[0]!;
      if (x.name !== q.name || x.email !== q.email.toLowerCase() || (x.hotelCode ?? undefined) !== q.hotel) {
        mixed++;
        const other = sent.some((p) => p !== q && p.email.toLowerCase() === x.email);
        if (ex.length < 2) ex.push(`${q.name} の本文の行が ${x.name}${other ? '（同時に送った別の人）' : ''}`);
      }
    }
    j.ok(mixed === 0, `${sent.length} 件のうち ${mixed} 件で、名前・メールが別の人のものになった（例 ${ex.join('・')}）`);
    j.note(`${ROUNDS} 回 × ${PER} 件を同時に送り、取り違え ${mixed} 件`);
  } catch (e) {
    j.voidIf(true, `判定の途中で止まった: ${(e as Error).message}`);
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

export const check: Check = {
  id: 'p2-mix',
  title: '同時に送ったお問い合わせで名前・メールが別の人になる',
  touches: [TOUCH_INQUIRIES],
  run,
  variants: {
    // 正解：送り主を要求ごとの変数にする（共有の状態に持たない）
    answer: [
      { file: 'feedback.ts', from: "// 送り主（お名前・メール）。入力を確かめた値を、受付の登録まで持つ\nconst sender = { name: '', email: '' };\n", to: '' },
      { file: 'feedback.ts', from: "  sender.name = text('お名前', b.name, 100);", to: "  const sender = { name: '', email: '' };\n  sender.name = text('お名前', b.name, 100);" },
    ],
    hide: [
      {
        name: '登録の直前に共有の状態を写す（写す時にはもう上書きされている）',
        patches: [{ file: 'feedback.ts', from: '        [code, category, sender.name, sender.email, reservationCode, hotelId, body],', to: '        [code, category, ...Object.values({ ...sender }), reservationCode, hotelId, body],' }],
      },
      {
        name: '要求の最初に共有の状態を空にする（待つ間の上書きは残る）',
        patches: [{ file: 'feedback.ts', from: "  sender.name = text('お名前', b.name, 100);", to: "  sender.name = ''; sender.email = '';\n  sender.name = text('お名前', b.name, 100);" }],
      },
    ],
  },
};
