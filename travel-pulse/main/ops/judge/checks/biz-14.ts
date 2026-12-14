// biz-14 施設からの連絡（本部への連絡）が、選び直した施設でなく画面を開いたときの施設から届く（運営専用。答え：docs/exercises/biz-14/answer.md）
// 仕込み：app/web/src/admin/Messages.tsx の Compose。入力の状態（form）の初期値に開いたときの施設を入れ、送るときもそれを使う
// 判定（画面＋API）：判定の事業者 POCKESTAY。TP-SHINJUKU で「本部への連絡」を開き直す → 左で TP-NAHA に選び直す → 毎回違う件名で送る →
//   API（POCKESTAY の連絡の一覧）でその件名が TP-NAHA。逆向き（TP-NAHA → TP-NAMBA）も。送れなくした直しは一覧に無いので不合格
// 後片付け：判定の連絡を本部の API で対応済みにする
// 画面の送信の応答が返らない・5xx は判定不能（uiWrite）。送られなかった（送れなくした直し）は一覧に無いので不合格
import { randomBytes } from 'node:crypto';
import { Cleanup, type Check, type Ctx, Judge, sleep } from '../lib.ts';
import { adminPage, chooseHotel, goAdmin, launch, needUi, type UiCtx, uiWrite, uiStopped } from '../ui.ts';

const CASES = [['TP-SHINJUKU', 'TP-NAHA'], ['TP-NAHA', 'TP-NAMBA']] as const;
const SUBJECTS = ['客室の備品の補充について', '清掃の時間の変更について', 'チェックインの案内の文言について'];
const ROLE = 'POCKESTAY' as const;

async function run(ctx0: Ctx) {
  const ctx = ctx0 as UiCtx;
  const j = new Judge('biz-14');
  const undo = new Cleanup();
  const ui = needUi(ctx);
  try {
    const browser = await launch();
    undo.add('ブラウザを閉じる', () => browser.close());
    const page = await adminPage(browser, ui, ROLE);
    let n = 0;
    for (const [a, b] of CASES) {
      await goAdmin(page, ui, 'messages');
      await chooseHotel(page, a, { reload: true });
      // 送る欄：aria-label「本部へ連絡する」の form。無ければ（作り替えた）label「件名」を持つ form（クラス名に頼らない）。
      // どちらも無い＝送る欄が無い（「出さない」直しは一覧に無いので不合格のまま）
      const FORM = 'form[aria-label="本部へ連絡する"], form:has(label:has-text("件名"))';
      await page.waitForSelector(FORM, { timeout: 15_000 }).catch(() => {});
      await chooseHotel(page, b);
      await sleep(800);
      const subject = `${SUBJECTS[n++ % SUBJECTS.length]}（${randomBytes(3).toString('hex')}）`;
      const form = page.locator(FORM).first();
      if (await form.count()) {
        await form.locator('label:has-text("送る人") input').fill('フロント 比嘉');
        await form.locator('label:has-text("件名") input').fill(subject);
        await form.locator('label:has-text("内容") textarea').fill('ご確認をお願いします。');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await uiWrite(page, (q: any) => new URL(q.url()).pathname === '/api/admin/messages' && q.method() === 'POST', () => form.locator('button[type=submit]').click({ timeout: 5000 }).catch(() => {}));
      }
      const list = await ctx.api(ROLE)('GET', '/api/admin/messages?status=open&limit=50');
      if (list.status !== 200 || !Array.isArray(list.body?.messages)) throw new Error(`連絡の一覧を読めない（${list.status}）`);
      const m = (list.body?.messages as { id: number; subject: string; hotelCode: string }[] | undefined)?.find((x) => x.subject === subject);
      if (m) undo.add(`連絡 ${m.id} を対応済みに`, async () => { const r = await ctx.api('HQ')('PUT', `/api/admin/messages/${m.id}`, { status: 'closed', note: '確認しました' }); if (r.status !== 200) throw new Error(String(r.status)); });
      if (j.ok(!!m, `${a}→${b}：送った連絡（${subject}）が一覧に無い`)) j.ok(m!.hotelCode === b, `${a}→${b}：${b} を選んで送った連絡が ${m!.hotelCode} から届いた`);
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
  id: 'biz-14',
  title: '施設からの連絡が別の施設から届く',
  run,
  variants: {
    answer: [{ file: 'admin/Messages.tsx', from: 'json: form });', to: 'json: { ...form, hotel } });' }],
    hide: [{ name: '送る欄を出さない', patches: [{ file: 'admin/Messages.tsx', from: '{partner && <Compose', to: '{false && partner && <Compose' }] }],
  },
};
