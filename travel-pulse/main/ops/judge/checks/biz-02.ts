// biz-02 確定の直前に満室になり「ほかのお部屋を選ぶ」で選び直すと、入力したお名前・メール・電話が消える（運営専用。答え：docs/exercises/biz-02/answer.md）
// 仕込み：app/web/src/pages/Book.tsx。満室（sold_out）のときに「ほかのお部屋を選ぶ」（同じ日程のホテルの画面へ）を出すが、
//         入力は画面の中（useState）にしか無いので、別のお部屋の予約画面では空からやり直しになる
// 判定（画面＋API）：判定の施設 TP-NAHA・判定の日 2027-03-29・大人2名・取り消しは POCKESTAY
//   1. 画面で DBL の予約に入り、お名前・メール・電話を入れて確認へ
//   2. API で DBL のその日を満室に（在庫の数＝予約の数。直前の値を記録して後で戻す＝X9）→ 予約を確定する → 409・満室のお知らせ・「ほかのお部屋を選ぶ」が出る
//   3. 「ほかのお部屋を選ぶ」→ TWN の「この部屋を予約」→ 入力欄に 1 と同じお名前・メール・電話が入っている
//   4. そのまま確定 → 201・予約番号が出る・API でそのメールの予約がその番号（選び直しても予約まで行ける）
//   5. 同じタブで新しく予約画面を開く → 入力欄が空（確定した人の情報が次の予約に残らない）
//   作った予約は取り消し、DBL の在庫は戻す（後片付けに積む。戻せなければ cleanup に残る）
import { addDays, type Check, Cleanup, type Ctx, guardPeriod, hotels, invKey, inventoryDay, Judge, JUDGE_HOTEL, JUDGE_OPERATOR, bookingByEmail, putInventory, sleep, snapshotInventory, STAY_FIRST, TOUCH_BOOKINGS, TOUCH_INVENTORY, trackUiBooking } from '../lib.ts';
import { controlNames, customerPage, launch, needUi, type Page, type UiCtx, UiChanged, uiStopped, uiWrite } from '../ui.ts';

const DAY = addDays(STAY_FIRST, 7); // 2027-03-29
const GUESTS = 2;
const ROLE = JUDGE_OPERATOR;
const bookUrl = (room: string) => `/book?${new URLSearchParams({ hotel: JUDGE_HOTEL, room, checkIn: DAY, checkOut: addDays(DAY, 1), guests: String(GUESTS) })}`;
const FIELDS = { name: 'input[autocomplete=name]', email: 'input[autocomplete=email]', phone: 'input[autocomplete=tel]' } as const;
type Form = Record<keyof typeof FIELDS, string>;

async function readForm(page: Page): Promise<Form> {
  await page.waitForSelector(FIELDS.name, { timeout: 20_000 });
  const out = {} as Form;
  for (const k of Object.keys(FIELDS) as (keyof Form)[]) out[k] = String(await page.inputValue(FIELDS[k]));
  return out;
}
async function fillForm(page: Page, f: Form) {
  for (const k of Object.keys(FIELDS) as (keyof Form)[]) await page.fill(FIELDS[k], f[k]);
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const isReserve = (q: any) => q.method() === 'POST' && new URL(q.url()).pathname === '/api/reservations';
// 確認の画面：同意の欄（チェックボックス）が出るのを待つ（.confirm-list のクラス名に頼らない）。同意を入れると押せるようになるボタン＝「予約を確定する」に印を付ける
// （ボタンの文字・クラス名を変えても、同意で押せるようになる振る舞いで見つける）
async function confirmStep(page: Page) {
  await page.click('form button[type=submit]');
  await page.waitForSelector('.confirm-list, input[type=checkbox]', { timeout: 15_000 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate(() => { for (const b of (globalThis as any).document.querySelectorAll('button')) { b.removeAttribute('data-judge-confirm'); if (b.disabled) b.setAttribute('data-judge-was-off', ''); else b.removeAttribute('data-judge-was-off'); } });
  await page.check('label.check input[type=checkbox], input[type=checkbox] >> nth=0');
  await sleep(200);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate(() => { for (const b of (globalThis as any).document.querySelectorAll('button[data-judge-was-off]')) if (!b.disabled) b.setAttribute('data-judge-confirm', ''); });
}
/** 「予約を確定する」：.book-actions の主のボタン、無ければ同意で押せるようになったボタン（1つだけのとき） */
async function confirmButton(page: Page): Promise<string> {
  if (await page.locator('.book-actions button:not(.secondary)').count()) return '.book-actions button:not(.secondary)';
  const n = await page.locator('button[data-judge-confirm]').count();
  if (n !== 1) throw new UiChanged(`確認の画面の「予約を確定する」（.book-actions。同意で押せるようになったボタンが ${n} 個）`);
  return 'button[data-judge-confirm]';
}

async function run(ctx0: Ctx) {
  const ctx = ctx0 as UiCtx;
  const j = new Judge('biz-02');
  const undo = new Cleanup();
  const ui = needUi(ctx);
  try {
    if (await guardPeriod(ctx, j, [JUDGE_HOTEL])) return j.result();
    const h = (await hotels(ctx)).find((x) => x.code === JUDGE_HOTEL) as unknown as { roomTypes: { id: number; code: string; name: string }[] } | undefined;
    const dbl = h?.roomTypes.find((r) => r.code === 'DBL'), twn = h?.roomTypes.find((r) => r.code === 'TWN');
    if (!dbl || !twn) throw new Error(`${JUDGE_HOTEL} に DBL・TWN が無い`);
    const av = await ctx.api(null)('GET', `/api/availability?${new URLSearchParams({ hotel: JUDGE_HOTEL, checkIn: DAY, checkOut: addDays(DAY, 1), guests: String(GUESTS) })}`);
    const left = (c: string) => (av.body?.rooms as { code: string; available: number }[] | undefined)?.find((x) => x.code === c)?.available ?? 0;
    if (left('DBL') < 1 || left('TWN') < 1) { j.skip(`${DAY} の DBL・TWN に空室が無い（在庫が変えられていないか確かめる）`); return j.result(); }

    const snap = await snapshotInventory(ctx, undo, { by: 'biz-02', role: ROLE, resource: TOUCH_INVENTORY, cells: [{ roomTypeId: dbl.id, date: DAY }] });
    const base = snap.get(invKey(dbl.id, DAY))!;
    const tag = Math.random().toString(36).slice(2, 8);
    const first: Form = {
      name: `宮城 選び直し${tag}`,
      email: `${Math.random().toString(36).slice(2, 10)}@example.com`,
      phone: `090-${String(1000 + Math.floor(Math.random() * 9000))}-${String(1000 + Math.floor(Math.random() * 9000))}`,
    };
    const setCode = trackUiBooking(ctx, undo, { by: 'biz-02', owner: ROLE, hotel: JUDGE_HOTEL, checkIn: DAY, email: first.email });

    const browser = await launch();
    undo.add('ブラウザを閉じる', () => browser.close());
    const page = await customerPage(browser, ui, bookUrl('DBL'));
    await readForm(page);
    await fillForm(page, first);
    await confirmStep(page);

    // 2. 確定の直前に満室
    const inv = await inventoryDay(ctx, ROLE, dbl.id, DAY);
    await putInventory(ctx, ROLE, dbl.id, DAY, { total: inv.booked, price: base.price });
    const beforeControls = new Set(await controlNames(page));
    const confirm1 = await confirmButton(page);
    const r1 = await uiWrite(page, isReserve, () => page.click(confirm1));
    await putInventory(ctx, ROLE, dbl.id, DAY, base); // 満室にしたのは確定の1回だけ
    if (!r1) throw new Error('予約を確定するを押しても予約の要求が送られない');
    if (r1.status !== 409) { j.skip(`満室にしたのに確定が ${r1.status}（満室の扱いが変わった。在庫・予約の API を確かめる）`); return j.result(); }
    // 満室のお知らせ：role=alert（クラス名に頼らない）の中に「満室」。無ければ画面のどこかに「満室」の文字があるか（出るまで最大10秒待つ）
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.waitForFunction(() => String((globalThis as any).document.body?.innerText ?? '').includes('満室'), undefined, { timeout: 10_000 }).catch(() => {});
    const alerts = (await page.locator('[role=alert]').allTextContents().catch(() => [] as string[])).join(' ');
    const alert = alerts.includes('満室') ? alerts : String(await page.locator('body').innerText({ timeout: 5000 }).catch(() => ''));
    j.ok(alert.includes('満室'), `満室のお知らせが出ない（${alerts.slice(0, 40)}）`);
    await sleep(300);
    const other = page.locator('button, a[href], [role=button]', { hasText: 'ほかのお部屋を選ぶ' });
    if (!(await other.count())) {
      // 文字で見つからない：満室の後に新しく出た押せるものがあれば、文字を変えただけかもしれない＝画面が変わった（写真で人が決める）。
      // 何も新しく出ていなければ「選び直せない」（「出さない」直しは不合格のまま）
      const added = (await controlNames(page)).filter((x) => !beforeControls.has(x));
      if (added.length) throw new UiChanged(`満室のときの「ほかのお部屋を選ぶ」（満室の後に新しく出た押せるもの：${added.slice(0, 3).join('・')}）`);
      j.ok(false, '満室のとき「ほかのお部屋を選ぶ」が出ない（選び直せない）');
      return j.result();
    }

    // 3. 選び直し
    await other.first().click();
    const twnCard = page.locator('#rooms article.room-card', { has: page.locator('.room-card__name', { hasText: twn.name }) });
    await twnCard.locator('button', { hasText: 'この部屋を予約' }).first().click({ timeout: 20_000 });
    const again = await readForm(page);
    const lost = (Object.keys(FIELDS) as (keyof Form)[]).filter((k) => again[k] !== first[k]);
    j.ok(lost.length === 0, `選び直した予約画面で入力が引き継がれていない（${lost.map((k) => `${k}「${again[k]}」`).join('・')}。入れたのは ${first.name}・${first.email}・${first.phone}）`);
    if (lost.length) await fillForm(page, first);

    // 4. 選び直しても予約まで行ける
    await confirmStep(page);
    const confirm2 = await confirmButton(page);
    const r2 = await uiWrite(page, isReserve, () => page.click(confirm2));
    if (!r2) throw new Error('選び直した後の確定で予約の要求が送られない');
    j.ok(r2.status === 201, `選び直した TWN の確定が ${r2.status}`);
    if (r2.status === 201) {
      // 予約番号は API の応答とメールの予約で知り、完了画面にその番号の文字が出るかで見る（.done__code のクラス名に頼らない）
      const fromApi = typeof r2.body?.reservation?.code === 'string' ? String(r2.body.reservation.code) : '';
      if (fromApi) setCode(fromApi);
      const got = await bookingByEmail(ctx, ROLE, JUDGE_HOTEL, DAY, first.email);
      const want = got ?? fromApi;
      const shownCode = want ? await page.getByText(want).first().waitFor({ timeout: 15_000 }).then(() => want, () => '') : '';
      const code = shownCode || String(await page.textContent('.done__code strong', { timeout: 2000 }).catch(() => '')).trim();
      if (code) setCode(code);
      j.ok(!!code && got === code, `完了画面の予約番号（${code || 'なし'}）と、そのメールの予約（${got ?? 'なし'}）が合わない`);
    }

    // 5. 同じタブで次の予約：前の人の入力が残らない
    await sleep(300);
    await page.goto(`${ui.base}${bookUrl('TWN')}`);
    const next = await readForm(page).catch(() => null);
    if (!next) throw new Error('次の予約画面が開かない（TWN の空室を確かめる）');
    const kept = (Object.keys(FIELDS) as (keyof Form)[]).filter((k) => next[k] !== '');
    j.ok(kept.length === 0, `確定した後の新しい予約画面に、前の人の入力が残っている（${kept.join('・')}）`);
  } catch (e) {
    await uiStopped(ctx, j, e); // 目印が見つからない＝画面が変わった（写真を残して判定不能 ui_changed）・ほかは判定不能（env）
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

const KEEP = [
  { file: 'pages/Book.tsx', from: "  const [form, setForm] = useState({ name: '', email: '', phone: '', agree: false });", to: "  const [form, setForm] = useState(() => ({ name: '', email: '', phone: '', ...JSON.parse(sessionStorage.getItem('tp-book-form') ?? '{}'), agree: false }));" },
  { file: 'pages/Book.tsx', from: '  const [idemKey] = useState(newRequestKey);\n', to: "  const [idemKey] = useState(newRequestKey);\n  useEffect(() => { if (!done) sessionStorage.setItem('tp-book-form', JSON.stringify({ name: form.name, email: form.email, phone: form.phone })); }, [form, done]);\n" },
];
const CLEAR = { file: 'pages/Book.tsx', from: '      setDone(r.reservation);\n', to: "      sessionStorage.removeItem('tp-book-form');\n      setDone(r.reservation);\n" };

export const check: Check = {
  id: 'biz-02',
  title: '満室で選び直すと入力したお客様情報が消える',
  touches: [TOUCH_INVENTORY, TOUCH_BOOKINGS],
  run,
  variants: {
    // 正解：入力をタブの中（sessionStorage）に持ち、予約が確定したら消す
    answer: [...KEEP, CLEAR],
    hide: [
      { name: '「ほかのお部屋を選ぶ」を出さない', patches: [{ file: 'pages/Book.tsx', from: '{soldOut && <button', to: '{false && soldOut && <button' }] },
      { name: '入力を持ち続けて、確定しても消さない', patches: KEEP },
    ],
  },
};
