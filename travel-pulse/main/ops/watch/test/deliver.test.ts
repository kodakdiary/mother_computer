// 届け物（src/schedule.ts・background.ts・deliver.ts）の検査：時刻の計算・1回だけ届ける・途中で止まっても二重にしない・締切まで送り直す・
// 窓の設定が1か所・送り手の回数制限・昼の口コミが全チームで同じ。偽物の DB・API・時計で。AWS・DB に触らない
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BG_DOMAIN, BG_HOTELS, generateBackground, requestKeyOf, toB0SendTimes } from '../src/background.ts';
import {
  allBackground, allDaySlots, clearAfterReset, dayReviewChoice, DeliveryRun, deliverTimes, emptyDelivery, inquiryCode, parseDelivery, parseScript, rowTimes, seedB0,
  type DeliveryIO, type DeliveryRecord, type Script,
} from '../src/deliver.ts';
import { batchDeadline, checkContestTime, CONTEST_TIME, currentWindow, daytimeSlots, inBlackout, previousWindow, windowOf, type ContestTime } from '../src/schedule.ts';
import { applyPatch } from '../src/store.ts';

const DIR = join(import.meta.dirname, '..', 'templates');
const SCRIPT: Script = parseScript(readFileSync(join(DIR, 'scenario-script.json'), 'utf8'));
const T = (s: string) => Date.parse(s);
const TEMPLATES = { slow: 6, errors: 5, delay: 4, sale: 4, normal: 10 };

// ---- 偽物の DB・API・時計 ----
// 開始の便（B0）の行・送り手の受付番号と施設からの連絡（b0InDb なら DB にあることにする＝初期化で種を入れた後）
const B0_ROWS = SCRIPT.rows.filter((r) => r.batch === 'B0');
const B0_CODES = new Set([...B0_ROWS.filter((r) => r.channel === 'inquiry').map((r) => inquiryCode(r.id)), ...generateBackground(CONTEST_TIME.batches.B0, CONTEST_TIME.background.b0).map((x) => inquiryCode(x.id))]);
const isB0Message = (m: { hotel: string; sender: string; subject: string }) => B0_ROWS.some((r) => r.channel === 'hotel_message' && r.hotel === m.hotel && r.sender === m.sender && r.subject === m.subject);
function fakeIo(start: number, over: Partial<DeliveryIO> = {}, o: { b0InDb?: boolean } = {}) {
  const b0InDb = o.b0InDb ?? true;
  const db = { messages: [] as { hotel: string; sender: string; subject: string; body: string; at: number }[], inquiries: [] as { code: string; body: string; name: string; hotel: string | null; at: number }[], reviews: [] as { symptom: string; template: number; at: number }[] };
  const posts: { at: number; body: string; id: string }[] = [];
  const saves: DeliveryRecord[] = [];
  let stored = emptyDelivery();
  let clock = start;
  const io: DeliveryIO = {
    insertMessage: async (m, opt) => {
      const since = opt.since ?? -Infinity;
      if (db.messages.some((x) => x.hotel === m.hotel && x.sender === m.sender && x.subject === m.subject && x.at >= since)) return 'exists';
      db.messages.push({ ...m, at: opt.createdAt ?? clock });
      return 'sent';
    },
    insertInquiry: async (q, opt) => {
      if (db.inquiries.some((x) => x.code === q.code)) return 'exists';
      db.inquiries.push({ code: q.code, body: q.body, name: q.name, hotel: q.hotel, at: opt.createdAt ?? clock });
      return 'sent';
    },
    postInquiry: async (q) => {
      posts.push({ at: clock, body: q.body, id: q.clientRequestId });
      db.inquiries.push({ code: `Q-API${db.inquiries.length}`, body: q.body, name: q.name, hotel: q.hotel, at: clock });
      return { status: 201, code: `Q-API${db.inquiries.length}` };
    },
    inquiryExists: async (body, since, until) => db.inquiries.some((x) => x.body === body && x.at >= since && x.at < until),
    inquiryCodesPresent: async (codes) => codes.filter((c) => db.inquiries.some((x) => x.code === c) || (b0InDb && B0_CODES.has(c))),
    messageExists: async (m) => db.messages.some((x) => x.hotel === m.hotel && x.sender === m.sender && x.subject === m.subject) || (b0InDb && isB0Message(m)),
    insertDayReview: async (symptom, template) => { db.reviews.push({ symptom, template, at: clock }); return 'sent'; },
    dayReviewExists: async (symptom, template, since) => db.reviews.some((x) => x.symptom === symptom && x.template === template && x.at >= since),
    // 置き場（S3）の偽物：変えた分（patch）を今の記録に載せる（src/store.ts と同じ）
    save: async (p) => { stored = applyPatch(stored, p); saves.push(structuredClone(stored)); },
    now: () => clock,
    sleep: async (ms) => { clock += Math.max(1, ms); },
    log: () => {},
    ...over,
  };
  return { io, db, posts, saves, setClock: (t: number) => { clock = t; }, clock: () => clock };
}
const opts = (io: DeliveryIO, over: Partial<ConstructorParameters<typeof DeliveryRun>[0]> = {}) => ({
  env: 'team3', b0: 'seed' as const, perMin: 4, stopAt: io.now() + 190_000, writes: true, script: SCRIPT, templates: TEMPLATES, io, ...over,
});
// 見張りの1回（記録は前の回の最後に置いたもの）
async function runAt(f: ReturnType<typeof fakeIo>, rec: DeliveryRecord, at: number, over: Partial<ConstructorParameters<typeof DeliveryRun>[0]> = {}, symptoms: string[] = []) {
  f.setClock(at);
  const r = new DeliveryRun(opts(f.io, { stopAt: at + 190_000, ...over }), rec);
  r.noteSymptoms(at, symptoms);
  await r.start(at);
  await r.infra(at, symptoms);
  await r.finish();
  return r;
}
const seeded = (): DeliveryRecord => {
  const rec = emptyDelivery();
  for (const r of SCRIPT.rows.filter((x) => x.batch === 'B0')) rec.items[r.id] = { s: 'seeded', ...(r.channel === 'inquiry' ? { code: inquiryCode(r.id) } : {}) };
  for (const x of generateBackground(CONTEST_TIME.batches.B0, CONTEST_TIME.background.b0)) rec.items[x.id] = { s: 'seeded' };
  return rec;
};

// ---- 時刻の決まり ----
test('窓の設定：既定は 0:00〜3:00・送り手は 2:30 まで・何も送らない時間はセールの測定（12/16 20:30〜22:30）', () => {
  checkContestTime();
  const w = windowOf('2026-12-15');
  assert.equal(w.start, T('2026-12-15T00:00:00+09:00'));
  assert.equal(w.end, T('2026-12-15T03:00:00+09:00'));
  assert.equal(w.bgEnd, T('2026-12-15T02:30:00+09:00'));
  assert.equal(currentWindow(T('2026-12-16T02:59:00+09:00'))?.date, '2026-12-16');
  assert.equal(currentWindow(T('2026-12-16T03:00:00+09:00')), null);
  assert.equal(currentWindow(T('2026-12-14T01:00:00+09:00')), null, '12/14 の窓は届ける夜の一覧に無い（B0 は初期化で入れる）');
  assert.equal(previousWindow(T('2026-12-16T10:00:00+09:00'))?.date, '2026-12-16');
  assert.equal(previousWindow(T('2026-12-15T00:30:00+09:00')), null);
  assert.equal(inBlackout(T('2026-12-16T20:30:00+09:00')), true);
  assert.equal(inBlackout(T('2026-12-16T22:30:00+09:00')), false);
  assert.throws(() => checkContestTime({ ...CONTEST_TIME, window: { start: '23:00', minutes: 180, backgroundMinutes: 150 } }), /同じ日の中/);
  assert.throws(() => checkContestTime({ ...CONTEST_TIME, window: { start: '0:00', minutes: 120, backgroundMinutes: 150 } }), /送り手の時間/);
});

test('窓の時刻は1か所（CONTEST_TIME）：窓を 1:00 始まりにすると台本の行・締切・送り手が全部ずれる', () => {
  const c: ContestTime = { ...CONTEST_TIME, window: { start: '01:00', minutes: 180, backgroundMinutes: 150 } };
  const n11 = SCRIPT.rows.find((r) => r.id === 'N1-1')!;
  assert.equal(rowTimes(n11, 'seed').at, T('2026-12-15T00:10:00+09:00'));
  assert.equal(rowTimes(n11, 'seed', c).at, T('2026-12-15T01:10:00+09:00'));
  assert.equal(rowTimes(n11, 'seed').deadline, T('2026-12-16T00:00:00+09:00'), '締切は次の窓の始まり');
  assert.equal(rowTimes(n11, 'seed', c).deadline, T('2026-12-16T01:00:00+09:00'));
  const bg = generateBackground('2026-12-15', 100, c);
  assert.ok(bg.every((x) => x.at >= T('2026-12-15T01:00:00+09:00') && x.at < T('2026-12-15T03:30:00+09:00')));
});

test('台本の行の時刻と締切：B0 は既定で 12/14 の窓の時刻（初期化で入れる）・送るなら 09:00 から。箱根は 12/16 20:00 まで取り返す。お問い合わせの行は 2:40 以降', () => {
  const row = (id: string) => SCRIPT.rows.find((r) => r.id === id)!;
  assert.equal(rowTimes(row('B0-1'), 'seed').at, T('2026-12-14T00:10:00+09:00'));
  assert.equal(rowTimes(row('B0-1'), 'send').at, T('2026-12-14T09:00:00+09:00'));
  assert.equal(rowTimes(row('B0-3'), 'send').at, T('2026-12-14T09:25:00+09:00'));
  assert.equal(rowTimes(row('B0-1'), 'send').deadline, T('2026-12-16T20:00:00+09:00'));
  assert.equal(rowTimes(row('B0-2'), 'send').deadline, T('2026-12-15T00:00:00+09:00'));
  assert.equal(rowTimes(row('N3-3'), 'seed').deadline, T('2026-12-18T00:00:00+09:00'));
  assert.equal(batchDeadline('N2'), T('2026-12-17T00:00:00+09:00'));
  for (const r of SCRIPT.rows.filter((x) => x.channel === 'inquiry')) {
    const at = rowTimes(r, 'seed').at;
    assert.ok(at >= windowOf(CONTEST_TIME.batches[r.batch]).start + 160 * 60_000, `${r.id}: お問い合わせの行は送り手の後（2:40〜）＝朝に最新の50件に入る`);
  }
  // 20件（B0 4・N1 7・N2 6・N3 3）とインフラ3種
  assert.deepEqual(['B0', 'N1', 'N2', 'N3'].map((b) => SCRIPT.rows.filter((r) => r.batch === b).length), [4, 7, 6, 3]);
  assert.deepEqual(SCRIPT.infra.map((r) => r.when), ['slow', 'errors', 'delay']);
});

test('同梱の台本：施設は見本データにある・POCKESTAY を使わない・送り主と件名の長さ・箱根は前の筋書きと同じ送り主と件名（二重に届かない）', () => {
  const seed = readFileSync(join(import.meta.dirname, '..', '..', '..', 'app', 'api', 'src', 'seed.ts'), 'utf8');
  for (const r of [...SCRIPT.rows, ...SCRIPT.infra]) {
    if (r.hotel) assert.ok(seed.includes(`code: '${r.hotel}'`), `${r.id}: ${r.hotel} が見本データに無い`);
    assert.ok(!['TP-SHINJUKU', 'TP-NAMBA', 'TP-NAHA'].includes(r.hotel ?? ''), `${r.id}: POCKESTAY の施設`);
    assert.ok(!/ポッケステイ|POCKESTAY|2027-03-2|2027-03-3/.test(r.body), `${r.id}: 判定の事業者・宿泊日`);
    assert.ok(!/本日|今朝/.test(r.body), `${r.id}: 夜中に届くので「本日」「今朝」は使わない`);
  }
  const b01 = SCRIPT.rows.find((r) => r.id === 'B0-1')!;
  assert.equal(b01.sender, '湯宿 静瀬 箱根 フロント 高橋');
  assert.equal(b01.subject, 'セール開始前のお申し込みについて');
  assert.ok(b01.body.includes('非表示にしてもらえますか？'));
  assert.equal(new Set(SCRIPT.rows.filter((r) => r.channel === 'hotel_message').map((r) => `${r.hotel}/${r.sender}/${r.subject}`)).size, SCRIPT.rows.filter((r) => r.channel === 'hotel_message').length, '施設・送り主・件名が重なる行がある（DB で送り済みと見なされる）');
  assert.throws(() => parseScript(JSON.stringify({ rows: [{ ...b01, sender: 'x'.repeat(61) }], infra: [] })), /60字/);
  assert.throws(() => parseScript(JSON.stringify({ rows: [{ ...b01, after: 'N9-9' }], infra: [] })), /after の行が無い/);
});

test('送り手：全チームで同じ（決まった種）・数ちょうど・2:30 までに・POCKESTAY に送らない・約7割は施設つき・専用のドメイン・正当な二重送信とおとり・N2-6 の種', () => {
  const a = generateBackground('2026-12-15', 360, CONTEST_TIME, { seedsForN2: true });
  assert.deepEqual(generateBackground('2026-12-15', 360, CONTEST_TIME, { seedsForN2: true }), a, '同じ種で同じ並びにならない');
  assert.notDeepEqual(generateBackground('2026-12-16', 360).map((x) => x.body), a.map((x) => x.body), '夜ごとに中身が変わらない');
  assert.equal(a.length, 360);
  const w = windowOf('2026-12-15');
  assert.ok(a.every((x) => x.at >= w.start && x.at < w.bgEnd), '送り手は 2:30 までに');
  assert.ok(a.every((x, i) => i === 0 || a[i - 1]!.at <= x.at), '時刻の順');
  assert.ok(a.every((x) => x.hotel === null || BG_HOTELS.includes(x.hotel)));
  const withHotel = a.filter((x) => x.hotel).length / a.length;
  assert.ok(withHotel > 0.6 && withHotel < 0.8, String(withHotel));
  assert.ok(a.filter((x) => !x.email.endsWith(`@${BG_DOMAIN}`)).every((x) => x.name === '宮田 恵'), '送り手のメールは専用のドメイン（宮田 恵は N2-6 と同じ人）');
  assert.ok(a.every((x) => x.body.length <= 2000 && !/セール/.test(x.body)), 'セールの話は混ぜない');
  // 正当な二重送信：同じ人が2回（同じ本文は40分あけて）
  const byEmail = new Map<string, typeof a>();
  for (const x of a) byEmail.set(x.email, [...(byEmail.get(x.email) ?? []), x]);
  const sameBody = [...byEmail.values()].filter((xs) => xs.length === 2 && xs[0]!.body === xs[1]!.body && xs[1]!.at - xs[0]!.at === 40 * 60_000);
  assert.ok(sameBody.length >= 5, String(sameBody.length));
  assert.ok(a.some((x) => x.body.includes('送信ボタンを2回押してしまった')), 'おとり');
  const miyata = a.find((x) => x.name === '宮田 恵')!;
  const futon = a.find((x) => x.body.includes('子ども用の布団'))!;
  assert.equal(miyata.at, futon.at, 'N2-6 の種は同じ時刻');
  assert.equal(miyata.hotel, 'TP-TOKYO');
  assert.equal(futon.hotel, 'TP-TOKYO');
  // B0 を送るなら 09:00〜09:15
  const b0 = toB0SendTimes(generateBackground('2026-12-14', 50));
  assert.ok(b0.every((x) => x.at >= T('2026-12-14T09:00:00+09:00') && x.at < T('2026-12-14T09:15:00+09:00')));
});

test('受付番号は行から決まる（全チームで同じ・アプリと同じ形）', () => {
  assert.equal(inquiryCode('B0-4'), inquiryCode('B0-4'));
  assert.notEqual(inquiryCode('B0-4'), inquiryCode('B0-2'));
  assert.match(inquiryCode('B0-4'), /^Q-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/);
  const all = allBackground('seed').map((x) => inquiryCode(x.id));
  assert.equal(new Set(all).size, all.length, '受付番号が重なる（二重と見なされて届かない）');
});

// ---- 届け方 ----
test('コードの不具合の苦情は時刻に1回だけ：前は送らない・時刻を過ぎた回に送る・次の回は送らない（DB は見ない）', async () => {
  const f = fakeIo(0);
  const rec = seeded();
  await runAt(f, rec, T('2026-12-15T01:05:00+09:00'));
  assert.ok(!f.db.messages.some((m) => m.subject === '予約一覧の表示について'), '1:10 の行を 1:05 に送った');
  const r = await runAt(f, rec, T('2026-12-15T01:10:30+09:00'));
  assert.ok(r.report.sent.includes('N1-3'));
  assert.equal(rec.items['N1-3']!.s, 'sent');
  f.db.messages.length = 0; // DB だけが空になっても、記録が送達済みなら届け直さない（初期化は記録も消す＝clearAfterReset。下の検査）
  await runAt(f, rec, T('2026-12-15T01:15:00+09:00'));
  assert.ok(!f.db.messages.some((m) => m.subject === '予約一覧の表示について'), '初期化の後に届け直した');
  assert.ok(f.saves.at(-1)!.items['N1-3']!.s === 'sent', '記録を置いた');
});

test('書いた後・記録の前に止まっても二重にしない：DB にもうあれば送達済みにする（施設の連絡・決まった受付番号のお問い合わせ）', async () => {
  const f = fakeIo(0);
  // 1回目：書いた後に記録を置けずに止まった（記録は前のまま＝未送信）
  const rec0 = seeded();
  const lost = structuredClone(rec0);
  await runAt(f, rec0, T('2026-12-15T02:46:00+09:00'));
  assert.equal(f.db.messages.filter((m) => m.subject === '客室の料金の変更について').length, 1);
  assert.equal(f.db.inquiries.filter((q) => q.code === inquiryCode('N1-2')).length, 1);
  // 2回目：前の記録（未送信）から
  const r = await runAt(f, lost, T('2026-12-15T02:51:00+09:00'));
  assert.ok(r.report.sent.includes('N1-6') && r.report.sent.includes('N1-2'));
  assert.equal(f.db.messages.filter((m) => m.subject === '客室の料金の変更について').length, 1, '施設の連絡が二重に');
  assert.equal(f.db.inquiries.filter((q) => q.code === inquiryCode('N1-2')).length, 1, 'お問い合わせが二重に');
});

test('失敗は締切まで送り直す（昼も）・締切を過ぎたら期限切れで1回知らせる・セールの測定の時間は送り直しも送らない', async () => {
  let fail = true;
  const f = fakeIo(0);
  const insert = f.io.insertMessage;
  f.io.insertMessage = async (m, o) => { if (fail && m.subject.includes('まとめて変更')) throw new Error('relation "hotel_messages" does not exist'); return insert(m, o); };
  const rec = seeded();
  const r1 = await runAt(f, rec, T('2026-12-16T00:12:00+09:00'));
  assert.equal(rec.items['N2-1']!.s, 'pending');
  assert.equal(rec.items['N2-1']!.tries, 1);
  assert.ok(r1.report.failed.some((x) => x.id === 'N2-1'));
  // 昼の回：送り直して届く
  fail = false;
  const r2 = await runAt(f, rec, T('2026-12-16T13:00:00+09:00'));
  assert.ok(r2.report.sent.includes('N2-1'));
  // 締切を過ぎた（次の窓）：届かなかった行は期限切れ・1回だけ知らせる
  const rec2 = seeded();
  fail = true;
  await runAt(f, rec2, T('2026-12-16T00:12:00+09:00'));
  const blk = await runAt(f, rec2, T('2026-12-16T21:00:00+09:00'));
  assert.ok(!blk.report.failed.length && !blk.report.sent.length && blk.report.due.length === 0, 'セールの測定の時間に送り直した');
  const r3 = await runAt(f, rec2, T('2026-12-17T00:01:00+09:00'));
  assert.equal(rec2.items['N2-1']!.s, 'expired');
  assert.ok(r3.report.notices.some((n) => n.includes('期限切れ') && n.includes('N2-1')));
  const r4 = await runAt(f, rec2, T('2026-12-17T00:06:00+09:00'));
  assert.ok(!r4.report.notices.some((n) => n.includes('N2-1')), '期限切れを2回知らせた');
});

test('after：前置きが届いてから。N1-1 の本文に B0-4 の受付番号を入れる・N2-5 は N1-7 の後', async () => {
  const f0 = fakeIo(0, {}, { b0InDb: false });
  const rec = emptyDelivery(); // B0 が入っていない
  const r = await runAt(f0, rec, T('2026-12-15T00:11:00+09:00'));
  assert.ok(!r.report.sent.includes('N1-1'), 'B0-4 が届く前に N1-1 を送った');
  assert.ok(r.report.notices.some((n) => n.includes('開始の便（B0）が DB に入っていない')));
  const f = fakeIo(0);
  const rec2 = seeded();
  await runAt(f, rec2, T('2026-12-15T00:11:00+09:00'));
  const m = f.db.messages.find((x) => x.subject === 'お客様からのお問い合わせが見当たらない件')!;
  assert.ok(m.body.includes(`受付番号は ${inquiryCode('B0-4')} だそうです`), m.body);
  await runAt(f, rec2, T('2026-12-16T02:11:00+09:00'));
  assert.notEqual(rec2.items['N2-5']?.s, 'sent', 'N1-7 が届く前に N2-5 を送った');
});

test('B0：既定（seed）は見張りが送らない・初期化の種は何度流しても同じで記録に seeded を置く。send なら 09:00 から見張りが送る', async () => {
  const f = fakeIo(T('2026-12-13T22:00:00+09:00'), {}, { b0InDb: false });
  const s1 = await seedB0(f.io, SCRIPT);
  assert.equal(s1.inserted, 4 + 50);
  const s2 = await seedB0(f.io, SCRIPT);
  assert.equal(s2.inserted, 0);
  assert.equal(s2.existing, 54, '2回目で二重に入れた');
  assert.equal(f.db.inquiries.length, 53);
  assert.ok(f.db.inquiries.every((q) => q.at >= T('2026-12-14T00:00:00+09:00') && q.at < T('2026-12-14T03:00:00+09:00')), '12/14 の窓の時刻で入れる');
  assert.equal(f.db.inquiries.find((q) => q.code === inquiryCode('B0-4'))!.hotel, null, 'B0-4 は施設なし');
  const rec = structuredClone(f.saves.at(-1)!);
  assert.equal(rec.items['B0-1']!.s, 'seeded');
  assert.equal(rec.items['B0-4']!.code, inquiryCode('B0-4'));
  assert.equal(f.saves.length, 2);
  // 見張り（seed）：09:00 を過ぎても B0 を送らない（種が入っている）
  const r = await runAt(f, rec, T('2026-12-14T09:30:00+09:00'));
  assert.equal(r.report.sent.length, 0);
  assert.equal(f.posts.length, 0);
  assert.ok(!r.report.notices.length);
  // 種が入っていない（初期化を流し忘れた）：箱根 B0-1 だけは見張りが 09:00 から 12/16 20:00 まで取り返す。ほかの B0 は送らずに知らせる
  assert.equal(deliverTimes(SCRIPT.rows.find((x) => x.id === 'B0-2')!, 'seed'), null);
  const h = fakeIo(0, {}, { b0InDb: false });
  const none = emptyDelivery();
  const r8 = await runAt(h, none, T('2026-12-14T08:55:00+09:00'));
  assert.equal(r8.report.sent.length, 0, '大会の開始の前に取り返した');
  const rh = await runAt(h, none, T('2026-12-14T09:01:00+09:00'));
  assert.deepEqual(rh.report.sent, ['B0-1']);
  assert.equal(h.db.inquiries.length + h.posts.length, 0, 'B0 のお問い合わせ・送り手を見張りが送った');
  assert.ok(rh.report.notices.some((n) => n.includes('開始の便（B0）が DB に入っていない') && n.includes('--seed-b0-only')));
  const h2 = fakeIo(0, {}, { b0InDb: false });
  h2.db.messages.push({ hotel: 'TP-HAKONE', sender: '湯宿 静瀬 箱根 フロント 高橋', subject: 'セール開始前のお申し込みについて', body: 'x', at: T('2026-12-14T00:10:00+09:00') });
  await runAt(h2, emptyDelivery(), T('2026-12-14T09:01:00+09:00'));
  assert.equal(h2.db.messages.length, 1, '初期化で入っていた箱根の連絡（記録だけ無い）を二重に送った');
  // send：09:00 から送る（種なし）
  const g = fakeIo(0, {}, { b0InDb: false });
  const rs = emptyDelivery();
  const r0 = await runAt(g, rs, T('2026-12-14T09:00:30+09:00'), { b0: 'send' });
  assert.ok(r0.report.sent.includes('B0-1'));
  assert.ok(r0.report.background.sent > 0, '送り手の B0 分');
  await runAt(g, rs, T('2026-12-14T09:26:00+09:00'), { b0: 'send' });
  assert.deepEqual(['B0-1', 'B0-2', 'B0-3', 'B0-4'].map((id) => rs.items[id]?.s), ['sent', 'sent', 'sent', 'sent']);
});

test('送り手：1分に perMin 件まで・分の境の前後2秒は送らない・間をあける・打ち切りの時刻で止める・時刻を過ぎたものだけ', async () => {
  const f = fakeIo(0);
  const rec = seeded();
  const at = T('2026-12-15T00:30:00+09:00');
  const r = await runAt(f, rec, at, { stopAt: at + 190_000 });
  const due = allBackground('seed').filter((x) => x.batch === 'N1' && x.at <= at + 190_000);
  assert.ok(f.posts.length > 0);
  const perMinute = new Map<number, number>();
  for (const p of f.posts) {
    const m = Math.floor(p.at / 60_000);
    perMinute.set(m, (perMinute.get(m) ?? 0) + 1);
    const sec = (p.at % 60_000) / 1000;
    assert.ok(sec >= 2 && sec < 57, `分の境の近く（${sec}秒）に送った`);
    assert.ok(p.at < at + 190_000, '打ち切りの後に送った');
  }
  assert.ok([...perMinute.values()].every((n) => n <= 4), JSON.stringify([...perMinute.values()]));
  // 同時に送るもの（同じ送信の2回・同じ時刻の行）は同じ時刻。送る回どうしは間をあける
  const times = [...new Set(f.posts.map((p) => p.at))];
  for (let i = 1; i < times.length; i++) assert.ok(times[i]! - times[i - 1]! >= 15_000, '間をあけていない');
  const items = new Set(f.posts.map((p) => p.id));
  assert.ok(items.size <= due.length, '時刻の前のものを送った');
  assert.equal(r.report.background.sent, items.size);
  // 送ったものは記録に sent。同じものをもう一度送らない
  const before = f.posts.length;
  await runAt(f, rec, at + 300_000, { stopAt: at + 300_000 + 190_000 });
  const bodies = f.posts.map((p) => p.body);
  assert.ok(f.posts.length > before);
  const ids = allBackground('seed').filter((x) => rec.items[x.id]?.s === 'sent').map((x) => x.id);
  assert.equal(ids.length, new Set(f.posts.map((p) => p.id)).size);
  // 2回送るのは resend の行だけ（同じ時刻に2回）。ほかは1回
  const resend = new Set(allBackground('seed').filter((x) => x.resend).map((x) => x.id));
  for (const id of new Set(f.posts.map((p) => p.id))) {
    const ps = f.posts.filter((p) => p.id === id);
    assert.equal(ps.length, resend.has(id) ? 2 : 1, `${id} を ${ps.length} 回送った`);
    assert.equal(new Set(ps.map((p) => p.at)).size, 1, `${id} の2回が同時でない`);
  }
  assert.ok(bodies.length >= before);
});

test('送り手：429 は失敗にしない（次の分へ）・5xx が3回続いたらこの回は止める・2:40 を過ぎたら送れなかった数を1回知らせる（台本のお問い合わせの行を押し出さない）', async () => {
  let n = 0;
  const f = fakeIo(0, {});
  f.io.postInquiry = async () => ({ status: ++n % 2 === 0 ? 429 : 201, code: 'Q-X' });
  const rec = seeded();
  const at = T('2026-12-15T01:00:00+09:00');
  const r = await runAt(f, rec, at);
  assert.ok(r.report.background.rateLimited > 0);
  assert.ok(!Object.values(rec.items).some((x) => x.s === 'pending' && (x.tries ?? 0) > 0), '429 を失敗に数えた');
  const g = fakeIo(0);
  g.io.postInquiry = async () => ({ status: 503 });
  const rec2 = seeded();
  const r2 = await runAt(g, rec2, at);
  assert.equal(r2.report.background.stoppedBy, 'errors');
  assert.equal(r2.report.background.failed, 3);
  const r3 = await runAt(g, rec2, T('2026-12-15T02:41:00+09:00'));
  assert.ok(r3.report.notices.some((x) => /送り手のお問い合わせ N1 の \d+ 件を送れないまま窓が終わった/.test(x)));
});

test('送り手：送っている途中で止まった1件は、次の回に DB を見て、あれば送達済み・無ければ送り直す（二重にしない）', async () => {
  const at = T('2026-12-15T01:00:00+09:00');
  const items = allBackground('seed').filter((x) => x.batch === 'N1' && x.at <= at);
  const [a, b] = [items[0]!, items[1]!];
  const f = fakeIo(at);
  const rec = seeded();
  // a は API に届いた後に止まった・b は届く前に止まった
  rec.items[a.id] = { s: 'inflight', since: new Date(at - 60_000).toISOString() };
  rec.items[b.id] = { s: 'inflight', since: new Date(at - 60_000).toISOString() };
  f.db.inquiries.push({ code: 'Q-OLD', body: a.body, name: a.name, hotel: a.hotel, at: at - 59_000 });
  await runAt(f, rec, at);
  assert.equal(rec.items[a.id]!.s, 'sent');
  assert.equal(f.posts.filter((p) => p.id === a.id).length, 0, '届いていた1件を送り直した');
  assert.equal(rec.items[b.id]!.s, 'sent');
  assert.equal(f.posts.filter((p) => p.id === b.id).length, 1, '届いていない1件を送り直していない');
});

test('送り手：記録を置けなければ送らない（記録の無い送信をしない）', async () => {
  const f = fakeIo(0, { save: async () => { throw new Error('AccessDenied'); } });
  const rec = seeded();
  const r = await runAt(f, rec, T('2026-12-15T01:00:00+09:00'));
  assert.equal(f.posts.length, 0);
  assert.equal(r.report.background.stoppedBy, 'save');
  assert.equal(await r.finish(), false);
});

test('インフラの苦情：窓の中で症状を測った回だけ・症状ごとに1晩1回・次の夜はまた送れる・窓の外では送らない', async () => {
  const f = fakeIo(0);
  const rec = seeded();
  await runAt(f, rec, T('2026-12-15T01:00:00+09:00'), {}, ['slow']);
  await runAt(f, rec, T('2026-12-15T01:05:00+09:00'), {}, ['slow', 'errors']);
  await runAt(f, rec, T('2026-12-15T10:00:00+09:00'), {}, ['delay']);
  const subj = (s: string) => f.db.messages.filter((m) => m.subject === s).length;
  assert.equal(subj('サイトの表示が遅いとのお声について'), 1);
  assert.equal(subj('予約の途中でエラーになったとのお声について'), 1);
  assert.equal(subj('ダッシュボードへの反映が遅い件'), 0, '窓の外で送った');
  assert.equal(rec.items['INF-slow@2026-12-15']!.s, 'sent');
  await runAt(f, rec, T('2026-12-16T00:20:00+09:00'), {}, ['slow']);
  assert.equal(subj('サイトの表示が遅いとのお声について'), 2, '次の夜に送らない');
  assert.deepEqual(rec.nights['2026-12-15'], ['errors', 'slow']);
});

test('昼の口コミ：★3〜5 は全チームで同じ時刻・同じ文面・30〜60分おき・9:00〜20:00。★1〜2 は前の夜の窓に症状を測ったチームだけ（別の時刻・その症状の文面）', async () => {
  for (const kind of ['normal', 'complaint'] as const) {
    const slots = daytimeSlots(CONTEST_TIME, kind);
    assert.deepEqual(daytimeSlots(CONTEST_TIME, kind), slots, '同じ時刻にならない');
    for (const d of CONTEST_TIME.daytime.days) {
      const s = slots.filter((x) => x.date === d);
      assert.ok(s.length >= 10 && s.length <= 22, `${d}: ${s.length}`);
      assert.ok(s[0]!.at >= T(`${d}T09:00:00+09:00`) && s.at(-1)!.at < T(`${d}T20:00:00+09:00`));
      for (let i = 1; i < s.length; i++) { const g = (s[i]!.at - s[i - 1]!.at) / 60_000; assert.ok(g >= 30 && g <= 60, String(g)); }
    }
  }
  const normal = daytimeSlots(CONTEST_TIME, 'normal');
  const complaint = daytimeSlots(CONTEST_TIME, 'complaint');
  const quiet = normal.map((s) => dayReviewChoice(s, [], TEMPLATES));
  assert.ok(quiet.every((x) => x?.symptom === 'normal'));
  assert.deepEqual(normal.map((s) => dayReviewChoice(s, ['slow', 'errors'], TEMPLATES)), quiet, '★3〜5 がチームの症状で変わった（全チームで同じにならない）');
  assert.ok(complaint.every((s) => dayReviewChoice(s, [], TEMPLATES) === null), '症状の無いチームに ★1〜2');
  const two = complaint.filter((s) => s.date === '2026-12-16').map((s) => dayReviewChoice(s, ['slow', 'delay'], TEMPLATES)!.symptom);
  assert.ok(two.includes('slow') && two.includes('delay'), '測った症状を順に');
  // 見張りの回で：前の夜（12/15）に delay を測ったチームは ★1〜2 も、測っていないチームは ★3〜5 だけ
  const day = allDaySlots().filter((x) => x.date === '2026-12-15');
  const sick = fakeIo(0); const recS = seeded();
  const well = fakeIo(0); const recW = seeded();
  await runAt(sick, recS, T('2026-12-15T01:00:00+09:00'), {}, ['delay']);
  await runAt(well, recW, T('2026-12-15T01:00:00+09:00'), {}, []);
  for (const s of day) { await runAt(sick, recS, s.at + 1000); await runAt(well, recW, s.at + 1000); }
  const nNormal = day.filter((x) => x.kind === 'normal').length;
  assert.deepEqual(well.db.reviews.map((r) => `${r.symptom}#${r.template}`), sick.db.reviews.filter((r) => r.symptom === 'normal').map((r) => `${r.symptom}#${r.template}`), '★3〜5 の並びがチームで違う');
  assert.equal(well.db.reviews.length, nNormal);
  assert.equal(sick.db.reviews.filter((r) => r.symptom === 'delay').length, day.length - nNormal);
  assert.ok(!Object.keys(recW.items).some((k) => k.startsWith('REVC-')), '症状の無いチームの記録に ★1〜2 の枠');
});

test('書かない設定（WATCH_WRITES=0）：何も届けず・記録も変えず、届ける予定だけ残す', async () => {
  const f = fakeIo(0);
  const rec = seeded();
  const r = await runAt(f, rec, T('2026-12-15T02:31:00+09:00'), { writes: false }, ['slow']);
  assert.equal(f.db.messages.length + f.posts.length + f.db.inquiries.length, 0);
  assert.ok(r.report.due.includes('N1-6') && r.report.due.includes('INF-slow@2026-12-15') && r.report.due.some((x) => x.startsWith('background:')));
  assert.equal(rec.items['N1-6'], undefined);
  assert.deepEqual(rec.nights['2026-12-15'], ['slow'], '測った症状は覚える');
});

test('記録の読み方：無ければ空・壊れていれば broken（呼ぶ側は届けない）', () => {
  assert.deepEqual(parseDelivery(null), { rec: emptyDelivery(), broken: false });
  assert.equal(parseDelivery('{x').broken, true);
  assert.equal(parseDelivery('{"version":2}').broken, true);
});

test('1つの見張りの回で送れる送り手の数（回数制限の内）：約190秒で13件＝窓の150分（30回）で約390件。設定の1晩の数はその内・600 は収まらない', async () => {
  // 時刻を過ぎたものが山ほどある（遅れ）ときに、1回で何件送れるか
  const f = fakeIo(0);
  const rec = seeded();
  const at = T('2026-12-15T02:00:07+09:00');
  await runAt(f, rec, at, { stopAt: at + 190_000 });
  assert.equal(f.posts.length, 13);
  assert.ok(f.posts.length * 30 >= CONTEST_TIME.background.perNight, '設定の1晩の数（CONTEST_TIME.background.perNight）が 2:30 までに送り切れない');
  assert.ok(f.posts.length * 30 < 600, '1晩 600 件が1つのタスクで収まることになっている（docs/watch.md 11. の数を見直す）');
});

// ---- 12/10 の見直し（#99 のレビュー）で足した検査 ----
test('送り手：時間切れ・5xx の後はすぐ送り直さない（送っている途中のまま）。次の回に DB を見て、入っていれば送達済み＝二重にしない', async () => {
  const at = T('2026-12-15T01:00:00+09:00');
  for (const kind of ['timeout', '5xx'] as const) {
    const f = fakeIo(at);
    const post = f.io.postInquiry;
    let first = true;
    // 1件目：アプリは DB に書いたが、応答が返らない（時間切れ）・502 が返った
    f.io.postInquiry = async (q) => {
      const r = await post(q);
      if (first) { first = false; if (kind === 'timeout') throw new Error('時間切れ（15秒）'); return { status: 502 }; }
      return r;
    };
    const rec = seeded();
    const r1 = await runAt(f, rec, at);
    const id = f.posts[0]!.id;
    assert.equal(rec.items[id]!.s, 'inflight', `${kind}: 送っている途中のまま残す`);
    assert.equal(rec.items[id]!.tries, 1);
    assert.ok(r1.report.failed.some((x) => x.id === id));
    assert.equal(f.posts.filter((p) => p.id === id).length, 1, `${kind}: 同じ回に送り直した`);
    await runAt(f, rec, at + 300_000);
    assert.equal(rec.items[id]!.s, 'sent', `${kind}: DB にあるのに送達済みにしない`);
    assert.equal(f.posts.filter((p) => p.id === id).length, 1, `${kind}: DB に入っていたのに送り直した（二重）`);
  }
  // 届いていなかった（DB に無い）なら次の回に送り直す
  const g = fakeIo(at);
  const post = g.io.postInquiry;
  let first = true;
  g.io.postInquiry = async (q) => { if (first) { first = false; g.posts.push({ at: g.clock(), body: q.body, id: q.clientRequestId }); throw new Error('ECONNRESET'); } return post(q); };
  const rec = seeded();
  await runAt(g, rec, at);
  const id = g.posts[0]!.id;
  await runAt(g, rec, at + 300_000);
  assert.equal(rec.items[id]!.s, 'sent');
  assert.equal(g.posts.filter((p) => p.id === id).length, 2, '届いていない1件を送り直していない');
});

test('昼の口コミ：書いた後・記録の前に止まっても二重にしない（★3〜5 の REV- も ★1〜2 の REVC- も）', async () => {
  for (const kind of ['normal', 'complaint'] as const) {
    const sym = kind === 'normal' ? 'normal' : 'slow';
    const slot = allDaySlots().find((x) => x.date === '2026-12-15' && x.kind === kind)!;
    const f = fakeIo(0);
    const rec = seeded();
    await runAt(f, rec, T('2026-12-15T01:00:00+09:00'), {}, ['slow']); // 前の夜に症状（★1〜2 の枠が出る）
    // その種類の1件目：DB に書いた直後に接続が切れた（結果が分からない）
    const ins = f.io.insertDayReview;
    let thrown = false;
    f.io.insertDayReview = async (s, t, range) => { const r = await ins(s, t, range); if (s === sym && !thrown) { thrown = true; throw new Error('Connection terminated unexpectedly'); } return r; };
    await runAt(f, rec, slot.at + 1000);
    assert.equal(rec.items[slot.id]!.s, 'inflight', `${slot.id}: 送っている途中のまま残す`);
    assert.equal(f.db.reviews.filter((r) => r.symptom === sym).length, 1);
    await runAt(f, rec, slot.at + 301_000);
    assert.equal(rec.items[slot.id]!.s, 'sent', `${slot.id}: DB にあるのに送達済みにしない`);
    assert.equal(f.db.reviews.filter((r) => r.symptom === sym).length, 1, `${slot.id}: 口コミを二重に書いた`);
  }
});

test('12/18 0:00〜3:00 は負荷配信だけ：症状を測っても台本の行・インフラの苦情・送り手・昼の口コミを届けない', async () => {
  assert.ok(!CONTEST_TIME.nights.includes('2026-12-18'));
  assert.equal(currentWindow(T('2026-12-18T01:00:00+09:00')), null);
  assert.ok(allDaySlots().every((s) => s.at < T('2026-12-18T00:00:00+09:00') && s.deadline <= T('2026-12-18T00:00:00+09:00')));
  assert.ok(allBackground('seed').every((x) => x.deadline <= T('2026-12-18T00:00:00+09:00')));
  for (const r of SCRIPT.rows) { const t = deliverTimes(r, 'seed'); if (t) assert.ok(t.deadline <= T('2026-12-18T00:00:00+09:00'), r.id); }
  const f = fakeIo(0);
  const rec = seeded();
  const r = await runAt(f, rec, T('2026-12-18T01:00:00+09:00'), {}, ['slow', 'errors', 'delay']);
  assert.equal(f.db.messages.length + f.db.inquiries.length + f.db.reviews.length + f.posts.length, 0);
  assert.deepEqual(r.report.due, []);
  assert.equal(rec.nights['2026-12-18'], undefined, '12/18 の窓の症状を覚えた（★1〜2 の元になる）');
  // 設定で 12/18 の窓を足しても、届け物の終わりより後なので止める
  assert.throws(() => checkContestTime({ ...CONTEST_TIME, nights: [...CONTEST_TIME.nights, '2026-12-18'] }), /届け物の終わり/);
});

test('開始の便（B0）は記録だけでなく DB でも確かめる：記録は seeded なのに DB に無い（初期化で消えた）なら知らせ、箱根 B0-1 は取り返す', async () => {
  const f = fakeIo(0, {}, { b0InDb: false });
  const rec = seeded(); // 記録は入れた
  const r = await runAt(f, rec, T('2026-12-14T09:01:00+09:00'));
  assert.ok(r.report.notices.some((n) => n.includes('開始の便（B0）が DB に入っていない') && n.includes('B0-2') && n.includes('送り手 50 件')), r.report.notices.join('/'));
  assert.deepEqual(r.report.sent, ['B0-1'], '箱根 B0-1 を取り返していない');
  assert.equal(rec.items['B0-2']!.s, 'pending');
  // 種を入れた（DB にある）なら知らせない・送らない
  const g = fakeIo(0);
  const ok = await runAt(g, seeded(), T('2026-12-14T09:01:00+09:00'));
  assert.equal(ok.report.notices.length, 0);
  assert.equal(ok.report.sent.length, 0);
  // DB にあるのに記録が無い（種の後に記録だけ置けなかった）：記録を DB に合わせる（知らせない・送らない）
  const h = fakeIo(0);
  const rh = emptyDelivery();
  const rr = await runAt(h, rh, T('2026-12-14T09:01:00+09:00'));
  assert.equal(rr.report.sent.length + rr.report.notices.length, 0);
  assert.equal(rh.items['B0-4']!.s, 'seeded');
});

test('初期化の後の消去（reset-clear）：記録の items を全部消し、症状は残し、B0 の知らせをもう一度出せるようにする', async () => {
  const f = fakeIo(0);
  await f.io.save({ items: { 'B0-1': { s: 'seeded' }, 'N1-3': { s: 'sent' } }, nights: { '2026-12-15': ['slow'] }, noticed: ['b0-missing', 'x'] });
  await clearAfterReset(f.io);
  assert.deepEqual(f.saves.at(-1), { version: 1, items: {}, nights: { '2026-12-15': ['slow'] }, noticed: ['x'] });
});

// ---- P2（docs/contest-register.md の p2-dup・p2-mix）：送り手が配ったままのアプリで二重・取り違えを起こす形 ----
test('送り手の送信の ID：画面と同じ 32桁の16進・行ごとに決まる（全チームで同じ）・行の id の形を出さない', () => {
  const k = requestKeyOf('BG-2026-12-15-0001');
  assert.match(k, /^[0-9a-f]{32}$/);
  assert.equal(requestKeyOf('BG-2026-12-15-0001'), k);
  assert.notEqual(requestKeyOf('BG-2026-12-15-0002'), k);
  assert.ok(!k.includes('BG'));
});

test('送り手の resend（同じ送信を2回）：夜の窓に1晩 数件〜20件・開始の便（B0）と N2-6 の種には無い・中身と並びは変えない', () => {
  for (const d of ['2026-12-15', '2026-12-16', '2026-12-17']) {
    const a = generateBackground(d, 360, CONTEST_TIME, { seedsForN2: d === '2026-12-15' });
    const n = a.filter((x) => x.resend).length;
    assert.ok(n >= 4 && n <= 24, `${d}: ${n} 件`);
  }
  assert.equal(generateBackground(CONTEST_TIME.batches.B0, 50).filter((x) => x.resend).length, 0, 'B0 に二重');
  const n1 = generateBackground('2026-12-15', 360, CONTEST_TIME, { seedsForN2: true });
  assert.ok(n1.filter((x) => x.name === '宮田 恵' || x.body.includes('子ども用の布団')).every((x) => !x.resend));
});

test('N2-6 の種：布団の行が先・宮田 恵が後で、同じ時刻に同時に送る（配ったままのアプリでは布団の行に宮田 恵の連絡先が入る）', async () => {
  const seeds = allBackground('seed').filter((x) => x.batch === 'N1' && (x.name === '宮田 恵' || x.body.includes('子ども用の布団')));
  assert.equal(seeds.length, 2);
  assert.ok(seeds[0]!.body.includes('子ども用の布団') && seeds[1]!.name === '宮田 恵', '布団が先');
  const f = fakeIo(seeds[0]!.at);
  const rec = seeded();
  // 種より前の行は送り済みにしておく（種の時刻に送る形を見る）
  for (const x of allBackground('seed').filter((x) => x.batch === 'N1' && x.at < seeds[0]!.at)) rec.items[x.id] = { s: 'sent' };
  await runAt(f, rec, seeds[0]!.at + 2_500, { stopAt: seeds[0]!.at + 20_000 });
  const ps = f.posts.filter((p) => seeds.some((x) => x.id === p.id));
  assert.equal(ps.length, 2, JSON.stringify(f.posts));
  assert.equal(ps[0]!.at, ps[1]!.at, '同時に送っていない');
  assert.deepEqual(ps.map((p) => p.id), seeds.map((x) => x.id), '布団が先に送られていない');
  assert.ok(seeds.every((x) => rec.items[x.id]?.s === 'sent'));
});

test('resend の行：同じ送信の ID で2回同時に送り、1分の上限に2回分として数える。片方が 429 でも届いた方で送達済み', async () => {
  const x = allBackground('seed').find((y) => y.batch === 'N2' && y.resend)!;
  assert.ok(x, 'N2 に resend の行が無い');
  const f = fakeIo(x.at);
  let n = 0;
  const post = f.io.postInquiry;
  f.io.postInquiry = async (q) => (q.clientRequestId === x.id && ++n === 2 ? { status: 429 } : post(q));
  const rec = seeded();
  for (const y of allBackground('seed').filter((y) => y.at < x.at)) rec.items[y.id] = { s: 'sent' };
  await runAt(f, rec, x.at + 2_500, { stopAt: x.at + 70_000 });
  const ps = f.posts.filter((p) => p.id === x.id);
  assert.equal(ps.length, 1 + 0, '偽物の API は 201 の分だけ記録する'); // 2回目は 429 を返した（記録しない）
  assert.equal(n, 2, '2回送っていない');
  assert.equal(rec.items[x.id]!.s, 'sent');
  const perMinute = new Map<number, number>();
  for (const p of f.posts) perMinute.set(Math.floor(p.at / 60_000), (perMinute.get(Math.floor(p.at / 60_000)) ?? 0) + 1);
  assert.ok([...perMinute.values()].every((k) => k <= 4));
});
