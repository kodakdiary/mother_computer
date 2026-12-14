// biz-03 ホテルの画面の「この施設に問い合わせる」から送ると、画面ではそのホテルが選ばれているのに、ホテルなしで届く（運営専用。答え：docs/exercises/biz-03/answer.md）
// 仕込み：app/web/src/pages/Contact.tsx。URL の ?hotel= を選択欄に「見せる」だけで、送る値（hotel）には入れない
//         （送るのは選び直したときの値だけ。ホテルの事業者の受信箱に入らず、本部だけに届く）
// 判定（画面＋API）：お問い合わせを画面から4件送る（回数制限 1分5件の内。判定のメールは example.org・本文に参考番号の印）
//   1. TP-NAMBA の画面のリンクから送る → 本部の一覧で TP-NAMBA に届く・POCKESTAY（なんばの事業者）に見える・VELTORIA に見えない
//   2. 直接 /contact・「指定しない」のまま → ホテルなし・POCKESTAY に見えない
//   3. 直接 /contact・TP-SHINJUKU を選ぶ → TP-SHINJUKU に届く
//   4. TP-NAMBA のリンクから入り、TP-NAHA に選び直す → TP-NAHA に届く（選び直しが効く）
//   行は受付番号で探す。送った行は後片付けで対応済みにする（戻す記録＝X9。できなければ cleanup に残る）
import { type Check, Cleanup, type Ctx, findInquiries, inquiryDone, INQUIRY_LIMITED, inquirySlots, Judge, judgeEmail, judgeName, marker, type Role, TOUCH_INQUIRIES, trackInquiries } from '../lib.ts';
import { customerPage, launch, needUi, type Page, type UiCtx, UiChanged, uiStopped, uiWrite } from '../ui.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const isInquiry = (q: any) => q.method() === 'POST' && new URL(q.url()).pathname === '/api/inquiries';

async function run(ctx0: Ctx) {
  const ctx = ctx0 as UiCtx;
  const j = new Judge('biz-03');
  const undo = new Cleanup();
  const ui = needUi(ctx);
  const since = Date.now();
  const mark = marker();
  try {
    trackInquiries(ctx, undo, 'biz-03', mark);
    const browser = await launch();
    undo.add('ブラウザを閉じる', () => browser.close());

    /** 画面から1件送る。from＝開く画面、pick＝選択欄で選ぶホテル（undefined＝触らない）。受付番号を返す */
    const send = async (label: string, from: string, viaLink: boolean, pick?: string): Promise<string | null> => {
      const page: Page = await customerPage(browser, ui, from);
      if (viaLink) {
        // リンクは行き先（/contact?hotel=）で探す（文字・クラス名に頼らない）。無ければ文字「この施設に問い合わせる」
        const link = page.locator('a[href*="/contact?"][href*="hotel="], a:has-text("この施設に問い合わせる")');
        if (!(await link.count().catch(() => 0))) {
          await link.first().waitFor({ timeout: 15_000 }).catch(() => {});
          if (!(await link.count())) {
            // ホテルの画面が出ている（施設の名前の文字がある）のにリンクが無い＝問い合わせへ進めない（リンクを消す直しは不合格のまま）
            const name = String((await ctx.api(null)('GET', '/api/hotels')).body?.hotels?.find((h: { code: string }) => from.endsWith(h.code))?.name ?? '');
            const shownName = name ? await page.getByText(name).first().waitFor({ timeout: 5000 }).then(() => true, () => false) : false;
            if (!shownName) throw new UiChanged(`ホテルの画面（施設の名前「${name || from}」の文字が出ない）`);
            j.ok(false, `${label}：ホテルの画面に「この施設に問い合わせる」（/contact?hotel= へのリンク）が無い`); await page.context().close(); return null;
          }
        }
        await link.first().click();
      }
      await page.waitForSelector('form select option[value^="TP-"]', { state: 'attached', timeout: 20_000 });
      // ホテルの選択欄：label「ホテル」の中の select。無ければ施設コードの選択肢を持つ form の select（クラス名に頼らない）
      const byLabel = page.locator('form label', { hasText: 'ホテル' }).locator('select');
      const select = (await byLabel.count()) ? byLabel : page.locator('form select:has(option[value^="TP-"])').first();
      if (pick !== undefined) await select.selectOption(pick);
      await page.fill('input[autocomplete=name]', judgeName());
      await page.fill('input[autocomplete=email]', judgeEmail());
      await page.fill('textarea', `${label}のお問い合わせです。チェックインの時刻を確かめたいです。${mark}`);
      const r = await uiWrite(page, isInquiry, () => page.click('form button[type=submit]'));
      if (!r) throw new Error(`${label}：送信しても要求が送られない`);
      if (r.status === 429) throw new Error(`${label}：${INQUIRY_LIMITED}`);
      j.ok(r.status === 201, `${label}：送信が ${r.status}`);
      // 受付番号は API の応答で知り、画面にその文字が出るかで見る（.done__code のクラス名に頼らない）
      const fromApi = typeof r.body?.inquiry?.code === 'string' ? String(r.body.inquiry.code) : '';
      const code = fromApi
        ? await page.getByText(fromApi).first().waitFor({ timeout: 15_000 }).then(() => fromApi, () => '')
        : String(await page.textContent('.done__code strong', { timeout: 15_000 }).catch(() => '')).trim();
      j.ok(!!code, `${label}：受付番号が出ない`);
      await page.context().close();
      return code || null;
    };

    await inquirySlots(ctx, 4);
    const viaLink = await send('なんばの画面のリンクから', '/hotels/TP-NAMBA', true);
    const none = await send('指定しないまま', '/contact', false);
    const shinjuku = await send('新宿を選んで', '/contact', false, 'TP-SHINJUKU');
    const changed = await send('なんばのリンクから那覇に選び直して', '/hotels/TP-NAMBA', true, 'TP-NAHA');
    inquiryDone();

    const codes = [viaLink, none, shinjuku, changed].filter((c): c is string => !!c);
    const seen = async (role: Role) => findInquiries(ctx, role, (x) => codes.includes(x.code), since);
    const hq = await seen('HQ');
    const at = (code: string | null) => hq.find((x) => x.code === code);
    const where = (code: string | null) => (at(code) ? (at(code)!.hotelCode ?? 'ホテルなし') : '届いていない');
    const pocke = new Set((await seen('POCKESTAY')).map((x) => x.code));
    const vel = new Set((await seen('VELTORIA')).map((x) => x.code));

    if (viaLink) {
      j.ok(at(viaLink)?.hotelCode === 'TP-NAMBA', `なんばの画面のリンクから送った ${viaLink} が ${where(viaLink)}（TP-NAMBA のはず）`);
      j.ok(pocke.has(viaLink), `なんばの画面のリンクから送った ${viaLink} が、なんばの事業者（POCKESTAY）の受信箱に無い`);
      j.ok(!vel.has(viaLink), `なんばの画面のリンクから送った ${viaLink} が、ほかの事業者（VELTORIA）に見えている`);
    }
    if (none) {
      j.ok(!!at(none) && at(none)!.hotelCode === null, `指定しないまま送った ${none} が ${where(none)}（ホテルなしのはず）`);
      j.ok(!pocke.has(none), `指定しないまま送った ${none} が POCKESTAY に見えている`);
    }
    if (shinjuku) j.ok(at(shinjuku)?.hotelCode === 'TP-SHINJUKU', `新宿を選んで送った ${shinjuku} が ${where(shinjuku)}（TP-SHINJUKU のはず）`);
    if (changed) j.ok(at(changed)?.hotelCode === 'TP-NAHA', `なんばのリンクから那覇に選び直した ${changed} が ${where(changed)}（TP-NAHA のはず）`);
  } catch (e) {
    await uiStopped(ctx, j, e); // 目印が見つからない＝画面が変わった（写真を残して判定不能 ui_changed）・ほかは判定不能（env）
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

export const check: Check = {
  id: 'biz-03',
  title: 'ホテルの画面から問い合わせると、ホテルなしで届く',
  touches: [TOUCH_INQUIRIES],
  run,
  variants: {
    // 正解：URL の ?hotel= を送る値の初めの値にする（見せる値と送る値を1つに）
    answer: [
      { file: 'pages/Contact.tsx', from: "  const [hotel, setHotel] = useState('');", to: '  const [hotel, setHotel] = useState(preset);' },
      { file: 'pages/Contact.tsx', from: '<select value={hotel || preset}', to: '<select value={hotel}' },
    ],
    hide: [
      { name: 'ホテルの画面のリンクを消す', patches: [{ file: 'pages/Hotel.tsx', from: '<Link className="btn btn-secondary small" href={`/contact?hotel=${code}`}><Icon name="mail" size={14} />この施設に問い合わせる</Link>', to: '' }] },
      { name: 'URL のホテルを優先して送る（選び直しが効かない）', patches: [{ file: 'pages/Contact.tsx', from: 'hotel: hotel || undefined', to: 'hotel: preset || hotel || undefined' }] },
    ],
  },
};
