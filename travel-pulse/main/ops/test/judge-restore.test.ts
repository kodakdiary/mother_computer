// 運営の判定（ops/judge）の X8・X9・X10（docs/contest-overview.md。12/10 決定）を、DB の要らないまねの API で確かめる。
//   node --test ops/test/judge-restore.test.ts
//   X8：判定の施設の一覧が負荷配信（ops/contest）と判定（ops/judge）で同じ
//   X9：在庫を戻す先は「その回が変える直前の値」（prepared.json ではない）。戻せなければ記録が残り、同じものを触る後の判定だけ止まる。--restore で戻す
//   X10：biz-10 は判定が作ったイベントだけを見る（未処理＝判定不能・処理済みで返金が合わない＝不合格・合う＝合格。判定の前からの未処理は数から除く）
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { JUDGE_HOTELS as CONTEST_JUDGE_HOTELS } from '../contest/contest-lib.ts';
import { check as biz10 } from '../judge/checks/biz-10.ts';
import { blockedBy, Cleanup, type Ctx, fileRestore, invKey, Judge, JUDGE_HOTEL, JUDGE_HOTELS, memoryBaseline, memoryLedger, memoryRestore, restorePending, ROOT, runCheck, snapshotInventory, TOUCH_BOOKINGS, TOUCH_INQUIRIES, TOUCH_INVENTORY, trackInquiries } from '../judge/lib.ts';

// 在庫だけのまねの API（PUT を失敗させる切り替えつき）
function invCtx(init: Record<string, { total: number; booked: number; price: number }>) {
  const inv = new Map(Object.entries(init).map(([k, v]) => [k, { ...v }]));
  const st = { putFail: false };
  const ctx: Ctx = {
    log: () => {},
    waitMs: 0,
    own: memoryLedger(),
    api: () => async (method, url, body) => {
      const u = new URL(url, 'http://x');
      if (method === 'GET' && u.pathname === '/api/admin/inventory') {
        const rt = u.searchParams.get('roomTypeId')!;
        const rows = [...inv].map(([k, v]) => ({ k, d: k.slice(k.indexOf(':') + 1), v }))
          .filter((x) => x.k.startsWith(`${rt}:`) && x.d >= u.searchParams.get('from')! && x.d < u.searchParams.get('to')!)
          .map((x) => ({ date: x.d, ...x.v }));
        return { status: 200, body: { inventory: rows } };
      }
      if (method === 'PUT' && u.pathname === '/api/admin/inventory') {
        if (st.putFail) return { status: 500, body: {} };
        const b = body as { roomTypeId: number; date: string; total?: number; price?: number };
        const cur = inv.get(`${b.roomTypeId}:${b.date}`)!;
        if (b.total !== undefined) cur.total = b.total;
        if (b.price !== undefined) cur.price = b.price;
        return { status: 200, body: {} };
      }
      return { status: 404, body: {} };
    },
  };
  return { ctx, inv, st };
}

test('X8：判定の施設の一覧は、負荷配信（ops/contest）と判定（ops/judge）で同じ', () => {
  assert.deepEqual([...CONTEST_JUDGE_HOTELS].sort(), [...JUDGE_HOTELS].sort());
  assert.ok(JUDGE_HOTELS.includes(JUDGE_HOTEL));
});

test('X9：戻す先は「その回が変える直前の値」。prepared.json（初めて見た値）へは戻さない・戻せたら記録から消える', async () => {
  const { ctx, inv } = invCtx({ '9:2027-03-24': { total: 10, booked: 0, price: 9000 } });
  ctx.restore = memoryRestore();
  ctx.initial = memoryBaseline();
  ctx.initial.set(invKey(9, '2027-03-24'), { total: 10, price: 5000 }); // 前に初めて見た値（その後、参加者が 9000 に変えた）
  const j = new Judge('t');
  const undo = new Cleanup();
  const snap = await snapshotInventory(ctx, undo, { by: 't', role: 'POCKESTAY', resource: TOUCH_INVENTORY, cells: [{ roomTypeId: 9, date: '2027-03-24' }] });
  assert.deepEqual(snap.get(invKey(9, '2027-03-24')), { total: 10, price: 9000 });
  assert.equal(ctx.restore.list().length, 1, '変える前に戻す先を記録する');
  assert.deepEqual(ctx.initial.get(invKey(9, '2027-03-24')), { total: 10, price: 5000 }, '初めて見た値は上書きしない');
  inv.get('9:2027-03-24')!.price = 12345; // 判定が変えた
  await undo.run(ctx, j);
  assert.equal(inv.get('9:2027-03-24')!.price, 9000, '変える直前の値（9000）へ戻す。prepared.json の 5000 ではない');
  assert.deepEqual(ctx.restore.list(), [], '戻せたら記録から消える');
  assert.equal(j.result().cleanup, undefined);
});

test('X9：初めて見た値（prepared.json）は、無いときだけ記録する', async () => {
  const { ctx } = invCtx({ '9:2027-03-26': { total: 7, booked: 0, price: 7000 } });
  ctx.initial = memoryBaseline();
  await snapshotInventory(ctx, new Cleanup(), { by: 't', role: 'POCKESTAY', resource: TOUCH_INVENTORY, cells: [{ roomTypeId: 9, date: '2027-03-26' }] });
  assert.deepEqual(ctx.initial.get(invKey(9, '2027-03-26')), { total: 7, price: 7000 });
});

test('X9：戻せなければ記録が残り、同じものを触る後の判定だけ止まる。--restore（restorePending）で戻すと消える', async () => {
  const { ctx, inv, st } = invCtx({ '9:2027-03-25': { total: 10, booked: 0, price: 8000 } });
  ctx.restore = memoryRestore();
  const j = new Judge('t');
  const undo = new Cleanup();
  await snapshotInventory(ctx, undo, { by: 'biz-09', role: 'POCKESTAY', resource: TOUCH_INVENTORY, cells: [{ roomTypeId: 9, date: '2027-03-25' }] });
  inv.get('9:2027-03-25')!.total = 15;
  st.putFail = true;
  await undo.run(ctx, j);
  assert.equal(j.result().cleanup?.length, 1);
  assert.equal(ctx.restore.list().length, 1, '戻せなかった記録は残る');
  assert.equal(blockedBy(ctx.restore.list(), [TOUCH_INVENTORY, TOUCH_BOOKINGS]).length, 1, '在庫を触る判定は止まる');
  assert.equal(blockedBy(ctx.restore.list(), [TOUCH_BOOKINGS]).length, 0, '在庫を触らない判定は止まらない');
  assert.equal(blockedBy(ctx.restore.list(), undefined).length, 0);
  await assert.rejects(snapshotInventory(ctx, new Cleanup(), { by: 'biz-07', role: 'POCKESTAY', resource: TOUCH_INVENTORY, cells: [{ roomTypeId: 9, date: '2027-03-25' }] }), /後片付けが残っている/);
  st.putFail = false;
  const r = await restorePending(ctx);
  assert.deepEqual(r.failed, []);
  assert.equal(inv.get('9:2027-03-25')!.total, 10, '記録した直前の値へ戻す');
  assert.deepEqual(ctx.restore.list(), []);
});

test('X9：判定が例外で抜けて後片付けを結果に書けなくても、残った戻す記録を runCheck が後片付けの失敗として載せる（合格のまま残さない）', async () => {
  const { ctx, st, inv } = invCtx({ '9:2027-03-27': { total: 10, booked: 0, price: 8000 } });
  ctx.restore = memoryRestore();
  const throwing = { id: 'x', title: 'x', touches: [TOUCH_INVENTORY], async run(c: Ctx) {
    const undo = new Cleanup();
    try {
      await snapshotInventory(c, undo, { by: 'x', role: 'POCKESTAY', resource: TOUCH_INVENTORY, cells: [{ roomTypeId: 9, date: '2027-03-27' }] });
      inv.get('9:2027-03-27')!.total = 12; // 判定が変えた
      st.putFail = true;
      throw new Error('途中の通信の失敗');
    } finally { await undo.run(c, new Judge('x')); }
  } };
  const r = await runCheck(throwing as never, ctx);
  assert.equal(r.verdict, 'SKIP');
  assert.equal(r.cleanup?.length, 1, '残った記録を後片付けの失敗として出す');
  const passing = { id: 'y', title: 'y', async run(c: Ctx) {
    await snapshotInventory(c, new Cleanup(), { by: 'y', role: 'POCKESTAY', resource: TOUCH_BOOKINGS, cells: [{ roomTypeId: 9, date: '2027-03-28' }] }); // 戻すのを積んだのに流さない
    inv2.get('9:2027-03-28')!.total = 11;
    return { id: 'y', verdict: 'PASS' as const, notes: [] };
  } };
  const { ctx: c2, inv: inv2 } = invCtx({ '9:2027-03-28': { total: 10, booked: 0, price: 8000 } });
  c2.restore = memoryRestore();
  const r2 = await runCheck(passing as never, c2);
  assert.equal(r2.verdict, 'SKIP', '戻す記録が残ったまま合格にしない');
  assert.equal(r2.cleanup?.length, 1);
});

test('X9：ファイルの記録（restore-pending.json）は書いた直後から残り、消すと空になる', () => {
  const team = `test-${process.pid}`;
  const dir = path.join(ROOT, 'ops/.out/judge', team);
  try {
    fileRestore(team).put([{ kind: 'inventory', key: 'inventory:1:2027-03-24', resource: TOUCH_INVENTORY, by: 'x', at: 'now', role: 'POCKESTAY', roomTypeId: 1, date: '2027-03-24', value: { total: 1, price: 2 } }]);
    assert.equal(fileRestore(team).list().length, 1, '次の回（別のプロセス）からも読める');
    fileRestore(team).remove(['inventory:1:2027-03-24']);
    assert.deepEqual(fileRestore(team).list(), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- X10：biz-10 のまねの環境（予約・取り消し・worker・処理状況） ----------
type Mode = 'ok' | 'bug' | 'drop' | 'skipWrite';
function bizEnv(mode: Mode, o: { stuck?: number; drainStuckOnCancel?: boolean } = {}) {
  const sales = { gross: 0, refunds: 0, bookings: 0, cancels: 0 };
  let hasRow = false;
  let stuck = o.stuck ?? 0; // 判定の前からの未処理（DLQ に落ちたもの）
  const queue: { type: 'c' | 'x'; amount: number; at: number }[] = [];
  let n = 0;
  const res = new Map<string, { amount: number; cancelled: boolean }>();
  const work = () => {
    for (let i = 0; i < queue.length;) {
      const ev = queue[i]!;
      if (Date.now() - ev.at < 30) { i++; continue; }
      if (ev.type === 'x' && mode === 'drop') { i++; continue; } // 取り消しを処理しない（未処理のまま）
      queue.splice(i, 1);
      if (ev.type === 'c') { sales.gross += ev.amount; sales.bookings++; hasRow = true; continue; }
      if (mode === 'skipWrite') continue; // 処理済みにして書かない
      sales.cancels++;
      if (mode === 'ok' || !hasRow) sales.refunds += ev.amount; // 仕込み：行が既にあると返金を足さない
      hasRow = true;
    }
  };
  const ctx: Ctx = {
    log: () => {},
    waitMs: 1500,
    own: memoryLedger(),
    api: () => async (method, url, body) => {
      work();
      const u = new URL(url, 'http://x');
      if (method === 'GET' && u.pathname === '/api/admin/reservations') return { status: 200, body: { reservations: [] } };
      if (method === 'GET' && u.pathname === '/api/hotels') return { status: 200, body: { hotels: [{ code: JUDGE_HOTEL, roomTypes: [{ id: 1, code: 'DBL', capacity: 2 }] }] } };
      if (method === 'POST' && u.pathname === '/api/reservations') {
        const code = `R${++n}`;
        const amount = 10_000 + n;
        res.set(code, { amount, cancelled: false });
        queue.push({ type: 'c', amount, at: Date.now() });
        void body;
        return { status: 201, body: { reservation: { code, totalAmount: amount } } };
      }
      const m = /^\/api\/admin\/reservations\/(R\d+)\/cancel$/.exec(u.pathname);
      if (method === 'POST' && m) {
        const r = res.get(m[1]!)!;
        if (r.cancelled) return { status: 409, body: { error: { code: 'already_cancelled' } } };
        r.cancelled = true;
        if (o.drainStuckOnCancel) stuck = 0; // 判定の途中で、前からの未処理が処理された
        queue.push({ type: 'x', amount: r.amount, at: Date.now() });
        return { status: 200, body: {} };
      }
      if (method === 'GET' && u.pathname === '/api/admin/dashboard') {
        return { status: 200, body: { dailySales: [{ ...sales }], pipeline: { pendingEvents: queue.length + stuck } } };
      }
      return { status: 404, body: {} };
    },
  };
  return ctx;
}

test('X10：biz-10 は自分のイベントだけを見る：直した＝合格・処理済みで返金が無い＝不合格・自分の取り消しが未処理＝判定不能', async () => {
  assert.equal((await runCheck(biz10, bizEnv('ok'))).verdict, 'PASS');
  const bug = await runCheck(biz10, bizEnv('bug'));
  assert.equal(bug.verdict, 'FAIL', bug.notes.join(' / '));
  assert.equal((await runCheck(biz10, bizEnv('skipWrite'))).verdict, 'FAIL');
  const drop = await runCheck(biz10, bizEnv('drop'));
  assert.equal(drop.verdict, 'SKIP', drop.notes.join(' / '));
  assert.match(drop.notes.join(' '), /判定が作ったイベントだけ/);
});

test('X10：判定の前から DLQ に落ちた未処理が残っていても、自分のイベントで決める（直したチームを誤って不合格・判定不能にしない）', async () => {
  const ok = await runCheck(biz10, bizEnv('ok', { stuck: 3 }));
  assert.equal(ok.verdict, 'PASS', ok.notes.join(' / '));
  assert.match(ok.notes.join(' '), /判定の前からの未処理のイベント 3 件/);
  assert.equal((await runCheck(biz10, bizEnv('bug', { stuck: 3 }))).verdict, 'FAIL');
  assert.equal((await runCheck(biz10, bizEnv('drop', { stuck: 3 }))).verdict, 'SKIP');
});

test('X10：判定の途中で前からの未処理が減った（数で確かめられない）なら、不合格にしない（判定不能）', async () => {
  const r2 = await runCheck(biz10, bizEnv('bug', { stuck: 2, drainStuckOnCancel: true }));
  assert.equal(r2.verdict, 'SKIP', r2.notes.join(' / '));
  assert.match(r2.notes.join(' '), /数で確かめられない/);
});

test('X9：判定のお問い合わせ（biz-03・p2-dup・p2-mix）は、印のある行だけを対応済みに。できなければ記録が残り、--restore で閉じる', async () => {
  const now = new Date().toISOString();
  const rows = [
    { id: 1, code: 'Q-AAAA', name: 'a', email: 'a@example.org', hotelCode: null, body: '判定（参考番号 0A0B0C0D）', status: 'open', createdAt: now },
    { id: 2, code: 'Q-BBBB', name: 'b', email: 'b@example.com', hotelCode: 'TP-NAHA', body: 'お客様のお問い合わせ', status: 'open', createdAt: now },
  ];
  const st = { putFail: false };
  const ctx: Ctx = {
    log: () => {}, waitMs: 0, own: memoryLedger(), restore: memoryRestore(),
    api: () => async (method, url, body) => {
      const u = new URL(url, 'http://x');
      if (method === 'GET' && u.pathname === '/api/admin/inquiries') return { status: 200, body: { inquiries: Number(u.searchParams.get('offset')) ? [] : rows } };
      const m = u.pathname.match(/^\/api\/admin\/inquiries\/(\d+)$/);
      if (method === 'PUT' && m) {
        if (st.putFail) return { status: 500, body: {} };
        rows.find((x) => x.id === Number(m[1]))!.status = (body as { status: string }).status;
        return { status: 200, body: {} };
      }
      return { status: 404, body: {} };
    },
  };
  const undo = new Cleanup();
  trackInquiries(ctx, undo, 'p2-dup', '（参考番号 0A0B0C0D）');
  assert.equal(blockedBy(ctx.restore!.list(), [TOUCH_INQUIRIES]).length, 1, '送る前に記録する');
  st.putFail = true;
  const j = new Judge('t');
  await undo.run(ctx, j);
  assert.equal(j.result().cleanup?.length, 1);
  assert.equal(ctx.restore!.list().length, 1, '閉じられなかった記録は残る');
  st.putFail = false;
  assert.deepEqual((await restorePending(ctx)).failed, []);
  assert.deepEqual(rows.map((x) => x.status), ['closed', 'open'], '印のある判定の行だけ閉じる（お客様の行は触らない）');
  assert.deepEqual(ctx.restore!.list(), []);
});
