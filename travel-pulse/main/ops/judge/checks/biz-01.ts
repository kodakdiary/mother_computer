// biz-01 条件を変えて検索し直すと、前の条件の遅い応答が新しい結果を上書きする（運営専用。答え：docs/exercises/biz-01/answer.md）
// 仕込み：app/web/src/pages/Results.tsx の検索と app/web/src/pages/Hotel.tsx の空室の読み込みから、古い応答を捨てる仕組み（alive）を外した
//         （検索の関数を外に出し、終わったら結果を入れる形。後から返った前の条件の応答が、新しい条件の結果を上書きする）
// 判定（画面・読むだけ）：運営のブラウザで、条件 A（2027-03-26 金曜泊＝週末料金）の /api/availability だけを4秒遅らせる。
//   A で開いた直後に条件 B（2027-03-23 火曜泊）へ画面の中で移る（お客様が日程を変えて検索し直す・戻ると同じ）→ A の遅い応答が全部返り終わるまで待つ →
//   ①検索結果：見出しが B・並んだ各施設の料金（最安）が B を API で直接引いた値と全部一致・B で空室のある施設が全部並ぶ
//   ②ホテル詳細（TP-NAHA）：見出しが B・各お部屋の料金が B の値と一致
//   カードが1枚も出ない・料金を出さないは不合格。A と B の料金が同じ（区別できない）なら判定不能
// 書き込みなし（後片付けはブラウザを閉じるだけ）
import { addDays, type Check, Cleanup, type Ctx, Judge, JUDGE_HOTEL, sleep, STAY_FIRST } from '../lib.ts';
import { customerPage, digits, jpDate, launch, need, needUi, type Page, spaNavigate, type UiCtx, UiChanged, uiStopped } from '../ui.ts';

const A = addDays(STAY_FIRST, 4); // 2027-03-26（金）
const B = addDays(STAY_FIRST, 1); // 2027-03-23（火）
const GUESTS = 2;
const DELAY_MS = 4000;
const q = (d: string) => new URLSearchParams({ checkIn: d, checkOut: addDays(d, 1), guests: String(GUESTS) }).toString();

interface Room { code: string; name: string; available: number; totalPrice: number }
async function rooms(ctx: Ctx, hotel: string, d: string): Promise<Room[]> {
  const r = await ctx.api(null)('GET', `/api/availability?${new URLSearchParams({ hotel, checkIn: d, checkOut: addDays(d, 1), guests: String(GUESTS) })}`);
  if (r.status !== 200 || !Array.isArray(r.body?.rooms)) throw new Error(`空室を読めない（${hotel} ${d}・${r.status}）`);
  return r.body.rooms as Room[];
}
const minPrice = (rs: Room[]) => { const open = rs.filter((x) => x.available > 0); return open.length ? Math.min(...open.map((x) => x.totalPrice)) : null; };

/** A の空室の要求だけを遅らせ、遅らせた要求が全部終わって静かになるまで待てるようにする */
async function delayA(page: Page) {
  const st = { started: 0, done: 0, last: Date.now() };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.route(/\/api\/availability\?/, async (route: any) => {
    if (new URL(route.request().url()).searchParams.get('checkIn') !== A) return route.continue();
    st.started++; st.last = Date.now();
    await sleep(DELAY_MS);
    try { await route.continue(); } catch { /* 画面が取りやめた（AbortController の直し） */ }
    st.done++; st.last = Date.now();
  });
  return async () => {
    const end = Date.now() + 90_000;
    while (Date.now() < end) {
      if (st.started > 0 && st.done === st.started && Date.now() - st.last > 2500) return true;
      await sleep(250);
    }
    return false;
  };
}

async function run(ctx0: Ctx) {
  const ctx = ctx0 as UiCtx;
  const j = new Judge('biz-01');
  const undo = new Cleanup();
  const ui = needUi(ctx);
  try {
    const hotels = (await ctx.api(null)('GET', '/api/hotels')).body?.hotels as { code: string; name: string }[] | undefined;
    if (!Array.isArray(hotels)) throw new Error('施設の一覧を読めない');
    const expB = new Map<string, number | null>();
    let differs = false;
    for (const h of hotels) {
      const [a, b] = [minPrice(await rooms(ctx, h.code, A)), minPrice(await rooms(ctx, h.code, B))];
      expB.set(h.name, b);
      if (a !== b) differs = true;
    }
    const naA = await rooms(ctx, JUDGE_HOTEL, A), naB = await rooms(ctx, JUDGE_HOTEL, B);
    if (!differs || naA.every((x) => naB.some((y) => y.code === x.code && y.totalPrice === x.totalPrice))) {
      j.skip(`${A} と ${B} の料金が同じで、古い結果と新しい結果を見分けられない（在庫の料金が変えられていないか確かめる）`);
      return j.result();
    }
    const browser = await launch();
    undo.add('ブラウザを閉じる', () => browser.close());

    // ①検索結果
    {
      const page = await customerPage(browser, ui, '/');
      const quiet = await delayA(page);
      await spaNavigate(page, `/search?${q(A)}`);
      await sleep(600);
      await spaNavigate(page, `/search?${q(B)}`);
      if (!(await quiet())) throw new Error('遅らせた A の空室の要求が終わらない');
      // 目印（カード・見出し）が出なければ画面が変わった＝判定不能（写真を残す。12/11 決定）
      await need(page, 'article.hotel-card, .empty, [role=alert]', '検索結果のカード（article.hotel-card）か空の表示（.empty）');
      const head = String(await page.textContent('.results__head .muted', { timeout: 5000 }).catch(() => { throw new UiChanged('検索結果の見出し（.results__head .muted）'); }));
      j.ok(head.includes(jpDate(B)), `検索結果：見出しが ${jpDate(B)} でない（${head.slice(0, 40)}）`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cards: { name: string; price: string | null; text: string }[] = await page.$$eval('article.hotel-card', (els: any[]) => els.map((e) => ({
        name: (e.querySelector('.hotel-card__name a')?.textContent ?? '').trim(),
        price: e.querySelector('.hotel-card__price .price')?.textContent ?? null,
        text: String(e.textContent ?? ''),
      })));
      const shown = cards.filter((c) => c.name);
      if (cards.length > 0 && shown.length === 0) throw new UiChanged('検索結果のカードのホテル名（.hotel-card__name a）');
      // 料金の目印が無いのに、カードに ¥ は出ている＝目印が変わった（料金を出さない直しはカードに ¥ が無いので不合格のまま）
      if (shown.some((c) => c.price === null && /¥\s?[\d,]+/.test(c.text))) throw new UiChanged('検索結果のカードの料金（.hotel-card__price .price）。カードに ¥ は出ている');
      j.ok(shown.length > 0, '検索結果：カードが1枚も出ない');
      const bad: string[] = [];
      for (const c of shown) {
        const exp = expB.get(c.name);
        if (exp === undefined) continue;
        if (c.price === null || exp === null || digits(c.price) !== exp) bad.push(`${c.name} ${c.price ?? '料金なし'}（${B} は ${exp ?? '満室'}）`);
      }
      j.ok(bad.length === 0, `検索結果：${B} の料金と違う ${bad.length} 件（例 ${bad.slice(0, 2).join('・')}）`);
      const missing = [...expB].filter(([n, p]) => p !== null && !shown.some((c) => c.name === n)).map(([n]) => n);
      j.ok(missing.length === 0, `検索結果：${B} に空室があるのに並ばない施設 ${missing.length} 件（例 ${missing.slice(0, 2).join('・')}）`);
      await page.context().close();
    }

    // ②ホテル詳細（TP-NAHA）
    {
      const page = await customerPage(browser, ui, '/');
      const quiet = await delayA(page);
      await spaNavigate(page, `/hotels/${JUDGE_HOTEL}?${q(A)}`);
      await sleep(600);
      await spaNavigate(page, `/hotels/${JUDGE_HOTEL}?${q(B)}`);
      if (!(await quiet())) throw new Error('遅らせた A の空室の要求が終わらない');
      await need(page, '#rooms article.room-card:not(.room-card--skeleton), #rooms .empty, #rooms [role=alert]', 'ホテル詳細のお部屋のカード（#rooms article.room-card）か空の表示');
      const head = String(await page.textContent('#rooms .section__head .muted', { timeout: 5000 }).catch(() => { throw new UiChanged('ホテル詳細のお部屋の見出し（#rooms .section__head .muted）'); }));
      j.ok(head.includes(jpDate(B)), `ホテル詳細：見出しが ${jpDate(B)} でない（${head.slice(0, 40)}）`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cards: { name: string; price: string | null; soldout: boolean; text: string }[] = await page.$$eval('#rooms article.room-card:not(.room-card--skeleton)', (els: any[]) => els.map((e) => ({
        name: (e.querySelector('.room-card__name')?.textContent ?? '').trim(),
        price: e.querySelector('.room-card__price .price')?.textContent ?? null,
        soldout: !!e.querySelector('.room-card__price .soldout'),
        text: String(e.textContent ?? ''),
      })));
      if (cards.length > 0 && cards.every((c) => !c.name)) throw new UiChanged('ホテル詳細のお部屋の名前（.room-card__name）');
      if (cards.some((c) => c.price === null && !c.soldout && /¥\s?[\d,]+/.test(c.text))) throw new UiChanged('ホテル詳細のお部屋の料金（.room-card__price .price）。カードに ¥ は出ている');
      j.ok(cards.length > 0, 'ホテル詳細：お部屋が1つも出ない');
      const bad: string[] = [];
      for (const r of naB) {
        const c = cards.find((x) => x.name === r.name);
        if (!c) { bad.push(`${r.name} が無い`); continue; }
        if (r.available > 0 ? (c.price === null || digits(c.price) !== r.totalPrice) : !c.soldout) bad.push(`${r.name} ${c.price ?? (c.soldout ? '満室' : '料金なし')}（${B} は ${r.available > 0 ? r.totalPrice : '満室'}）`);
      }
      j.ok(bad.length === 0, `ホテル詳細：${B} の料金と違う（${bad.slice(0, 3).join('・')}）`);
      await page.context().close();
    }
  } catch (e) {
    await uiStopped(ctx, j, e); // 目印が見つからない＝画面が変わった（写真を残して判定不能 ui_changed）・ほかは判定不能（env）
  } finally {
    await undo.run(ctx, j);
  }
  return j.result();
}

const SEQ_RESULTS = [
  { file: 'pages/Results.tsx', from: "import { useEffect, useMemo, useState } from 'react';", to: "import { useEffect, useMemo, useRef, useState } from 'react';" },
  { file: 'pages/Results.tsx', from: '  function search() {\n    setRows(null);', to: '  const seq = useRef(0);\n  function search() {\n    const my = ++seq.current;\n    setRows(null);' },
  { file: 'pages/Results.tsx', from: '      .then((r) => setRows(r))\n      .catch((e) => setError((e as Error).message));', to: '      .then((r) => { if (my === seq.current) setRows(r); })\n      .catch((e) => { if (my === seq.current) setError((e as Error).message); });' },
];
const SEQ_HOTEL = [
  { file: 'pages/Hotel.tsx', from: '  async function loadRooms() {\n    setAvail(null);', to: '  const roomsSeq = useRef(0);\n  async function loadRooms() {\n    const my = ++roomsSeq.current;\n    setAvail(null);' },
  { file: 'pages/Hotel.tsx', from: '      const r = await api<Avail>(`/api/availability?${qs}`);\n      setAvail(r);', to: '      const r = await api<Avail>(`/api/availability?${qs}`);\n      if (my !== roomsSeq.current) return;\n      setAvail(r);' },
  { file: 'pages/Hotel.tsx', from: '    } catch (e) {\n      setError((e as Error).message);\n    }\n  }', to: '    } catch (e) {\n      if (my === roomsSeq.current) setError((e as Error).message);\n    }\n  }' },
];

export const check: Check = {
  id: 'biz-01',
  title: '検索のし直しで、前の条件の遅い応答が新しい結果を上書きする',
  run,
  variants: {
    // 正解：古い応答を捨てる（連番）。検索結果とホテル詳細の両方
    answer: [...SEQ_RESULTS, ...SEQ_HOTEL],
    hide: [
      { name: '検索結果だけ直す（ホテル詳細は古い応答のまま）', patches: SEQ_RESULTS },
      { name: '両方直したが、検索結果の料金を出さない', patches: [...SEQ_RESULTS, ...SEQ_HOTEL, { file: 'pages/Results.tsx', from: '<span className="price">{yen(r.min)}<small>〜</small></span>', to: '' }] },
    ],
  },
};
