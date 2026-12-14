// P3（ログの量・ログの中の個人情報の数。src/p3.ts）。AWS に触らない（偽物の io）。  node --test ops/watch/test/*.test.ts
// 置いた形が採点（ops/score/score-lib.ts の piiCells）でそのまま読めることも確かめる
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { candidateHours, EMAIL_RE, RETENTION_MARGIN_HOURS, hourLabel, p3Once, piiQueries, rangeHours, seedDictionary, volumeFromMetrics, type P3Io, type PiiHour } from '../src/p3.ts';
import { allBackground, parseScript } from '../src/deliver.ts';
import { generateBackground, BG_DOMAIN } from '../src/background.ts';
import { checkContestTime, CONTEST_TIME } from '../src/schedule.ts';
import { piiCells } from '../../score/score-lib.ts';

const script = parseScript(readFileSync(join(import.meta.dirname, '..', 'templates', 'scenario-script.json'), 'utf8'));
const dict = seedDictionary(script);
const Q = piiQueries(dict);
const GROUPS = ['/tp-team3/api', '/tp-team3/web', '/tp-team3/worker'];

test('数える時間：閉じてから5分たった直近3時間（古い順）。見張る期間の始まりより前は数えない', () => {
  const now = new Date('2026-12-16T21:04:00+09:00');
  assert.deepEqual(candidateHours(now, '2026-12-14T00:00:00+09:00').map((h) => hourLabel(h).text), ['2026-12-16T17:00+09:00', '2026-12-16T18:00+09:00', '2026-12-16T19:00+09:00']);
  const now2 = new Date('2026-12-16T21:05:00+09:00');
  assert.deepEqual(candidateHours(now2, '2026-12-14T00:00:00+09:00').map((h) => hourLabel(h).text).at(-1), '2026-12-16T20:00+09:00');
  assert.deepEqual(candidateHours(new Date('2026-12-14T10:30:00+09:00'), '2026-12-14T09:00:00+09:00').map((h) => hourLabel(h).key), ['2026-12-14T09']);
  assert.deepEqual(candidateHours(new Date('2026-12-14T09:30:00+09:00'), '2026-12-14T09:00:00+09:00'), []);
});

test('辞書：見張りが送った名前・メールを全部含む（送り手の全部の夜・B0・台本）。判定・負荷配信・見本のドメインは見張りの分に入れない', () => {
  assert.deepEqual(dict.domains, [BG_DOMAIN]);
  for (const r of script.rows) if (r.channel === 'inquiry') assert.ok(dict.emails.includes(r.email!.toLowerCase()) || dict.domains.includes(r.email!.split('@')[1]!), r.email);
  assert.ok(!dict.domains.some((d) => /example\.(com|jp)$/.test(d) || d === 'demand.example.com'));
  const re = { email: new RegExp(Q.seedEmail.match(/like \/(.*?)\/ and/)![1]!.replace('(?i)', ''), 'i'), name: new RegExp(Q.seedName.match(/like \/(.*?)\/ and/)![1]!) };
  // 届け物が送る一覧（allBackground）とは別に、便ごとに作り直して全部を確かめる（B0 は送る設定でも名前・メールは同じ）
  const people: { name: string; email: string }[] = [
    ...generateBackground(CONTEST_TIME.batches.B0, CONTEST_TIME.background.b0, CONTEST_TIME),
    ...(['N1', 'N2', 'N3'] as const).flatMap((b) => generateBackground(CONTEST_TIME.batches[b], CONTEST_TIME.background.perNight, CONTEST_TIME, { seedsForN2: b === 'N1' })),
    ...allBackground('send').map((x) => ({ name: x.name, email: x.email })),
  ];
  people.push(...script.rows.filter((r) => r.channel === 'inquiry').map((r) => ({ name: r.name!, email: r.email! })));
  for (const p of people) {
    assert.match(`{"body":{"email":"${p.email}"}}`, re.email, p.email);
    assert.match(`{"body":{"name":"${p.name}"}}`, re.name);
    assert.match(`name=${p.name.replace(' ', '')}`, re.name, '空白なしでも数える');
  }
  // 見張りの分でないもの
  for (const s of ['1234@demand.example.com', 'judge01@example.com', 'guest0001@example.jp']) assert.doesNotMatch(s, re.email, s);
  assert.match('1234@demand.example.com', new RegExp(EMAIL_RE));
  // 検索の文：件数の1行だけ（本文を返さない）・3つ・長さの上限の内
  for (const q of Object.values(Q)) { assert.match(q, /\| stats count\(\*\) as n$/); assert.doesNotMatch(q, /fields|display/); assert.ok(q.length < 9000, String(q.length)); }
  assert.match(Q.otherEmail, /not like/);
  // 運営の判定のお問い合わせ（example.org）の行は、どの数にも入れない
  for (const q of Object.values(Q)) assert.ok(q.includes('not like /(?i)@example\\.org/'), q.slice(0, 80));
});

function fakeIo(existing: string[] = [], counts = { seedEmail: 3, seedName: 2, otherEmail: 5 }, retention: number | null = null) {
  const put = new Map<string, string>();
  const asked: { start: string; end: string; q: string }[] = [];
  const io: P3Io = {
    exists: async (k) => existing.includes(k) || put.has(k),
    volume: async (groups) => Object.fromEntries(groups.map((g, i) => [g, { bytes: 1000 * (i + 1), events: 10 * (i + 1) }])),
    count: async (_g, s, e, q) => {
      asked.push({ start: s.toISOString(), end: e.toISOString(), q });
      const n = q === Q.seedEmail ? counts.seedEmail : q === Q.seedName ? counts.seedName : counts.otherEmail;
      return { n, bytesScanned: 6000, recordsScanned: 60 };
    },
    create: async (k, b) => { if (put.has(k) || existing.includes(k)) return false; put.set(k, b); return true; },
    retentionDays: async () => retention,
  };
  return { io, put, asked };
}

test('1回に1時間分だけ：まだ置いていない一番古い時間を数え、数だけを置く（本文・名前・メールは置かない）', async () => {
  const f = fakeIo(['team3/pii/2026-12-16T17.json']);
  const now = new Date('2026-12-16T21:10:00+09:00');
  const r = await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', queries: Q, now }, f.io);
  assert.equal(r.status, 'written');
  assert.equal(r.key, 'team3/pii/2026-12-16T18.json');
  assert.equal(f.put.size, 1);
  assert.equal(f.asked.length, 3);
  assert.deepEqual(new Set(f.asked.map((a) => `${a.start}/${a.end}`)), new Set(['2026-12-16T09:00:00.000Z/2026-12-16T10:00:00.000Z']));
  const body = f.put.get('team3/pii/2026-12-16T18.json')!;
  const rec = JSON.parse(body) as PiiHour;
  assert.equal(rec.hour, '2026-12-16T18:00+09:00');
  assert.equal(rec.logBytes, 6000);
  assert.equal(rec.logEvents, 60);
  assert.deepEqual(rec.pii, { seedEmail: 3, seedName: 2, otherEmail: 5 });
  assert.deepEqual(rec.scanned, { bytes: 18000, records: 60 });
  assert.doesNotMatch(body, /@|佐藤|鈴木|青柳/, '名前・メールを置かない');
  // 次の回：19時を数える。全部あれば何もしない
  assert.equal((await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', queries: Q, now }, f.io)).key, 'team3/pii/2026-12-16T19.json');
  assert.equal((await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', queries: Q, now }, f.io)).key, 'team3/pii/2026-12-16T20.json');
  const none = await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', queries: Q, now }, f.io);
  assert.equal(none.status, 'none');
  assert.equal(f.asked.length, 9);
});

test('検索が失敗したら置かない（次の回に数え直す）・ほかが先に置いていたら上書きしない', async () => {
  const f = fakeIo();
  f.io.count = async () => { throw new Error('Logs Insights が Failed'); };
  await assert.rejects(p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', queries: Q, now: new Date('2026-12-16T21:10:00+09:00') }, f.io), /Failed/);
  assert.equal(f.put.size, 0);
  const g = fakeIo();
  g.io.exists = async () => false; // 確かめた後にほかが置いた
  g.io.create = async () => false;
  const r = await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', queries: Q, now: new Date('2026-12-16T21:10:00+09:00') }, g.io);
  assert.equal(r.status, 'exists');
});

test('置いた形は採点（ops/score/score-lib.ts の piiCells・evidence.sh pii の配列）がそのまま読む', async () => {
  const f = fakeIo();
  const now = new Date('2026-12-16T21:10:00+09:00');
  for (let i = 0; i < 3; i++) await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', queries: Q, now }, f.io);
  const raw = `[${[...f.put.values()].join(',')}]`; // evidence.sh pii と同じつなぎ方
  const [logs, pii] = piiCells('team3', 's3://…/team3/pii/', raw, null, now.toISOString(), { from: '2026-12-16T18:00:00+09:00', to: '2026-12-16T21:00:00+09:00' });
  assert.equal(logs!.status, 'VALUE');
  assert.equal(logs!.value, 18000);
  assert.equal(pii!.status, 'VALUE');
  assert.equal(pii!.value, 30);
  assert.deepEqual(pii!.detail, { seedEmail: 9, seedName: 6, otherEmail: 15 });
});

test('GPT ⑭：採点する範囲（CONTEST_TIME.p3）の中で置けていない時間は、3時間より前でも取り返す（直近を先に・次に範囲の新しい順）。範囲の外の古い時間は取り返さない', async () => {
  const range = { from: '2026-12-16T12:00:00+09:00', to: '2026-12-16T20:00:00+09:00' };
  // 12〜16時のうち 14時だけ置けていない（見張りが止まっていた）。直近の3時間（18〜20時）は置いてある
  const have = ['12', '13', '15', '16', '17', '18', '19', '20'].map((h) => `team3/pii/2026-12-16T${h}.json`);
  const f = fakeIo(have);
  const now = new Date('2026-12-16T21:10:00+09:00');
  const r = await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', range, queries: Q, now }, f.io);
  assert.equal(r.key, 'team3/pii/2026-12-16T14.json', '取り返した');
  // 直近の時間が無ければそちらが先（いつもの流れを遅らせない）
  const g = fakeIo(have.filter((k) => !k.endsWith('T20.json')));
  assert.equal((await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', range, queries: Q, now }, g.io)).key, 'team3/pii/2026-12-16T20.json');
  assert.equal((await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', range, queries: Q, now }, g.io)).key, 'team3/pii/2026-12-16T14.json');
  // 範囲を渡さない（前の動き）なら直近3時間だけ
  assert.equal((await p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', queries: Q, now }, fakeIo(have).io)).status, 'none');
  // 範囲の時間（閉じた＋遅れの後だけ・to は含まない）
  assert.deepEqual(rangeHours(range, new Date('2026-12-16T14:04:00+09:00')).map((h) => hourLabel(h).key), ['2026-12-16T12']);
  assert.equal(rangeHours(range, new Date('2026-12-17T00:00:00+09:00')).length, 8);
});

test('P3 の範囲は1か所（CONTEST_TIME.p3）：大会の開始〜締め。最後の負荷配信（12/18 0:00〜3:00）は入れない', () => {
  assert.deepEqual(CONTEST_TIME.p3, { from: '2026-12-14T09:00:00+09:00', to: '2026-12-18T00:00:00+09:00' });
  assert.throws(() => checkContestTime({ ...CONTEST_TIME, p3: { from: '2026-12-14T09:30:00+09:00', to: '2026-12-18T00:00:00+09:00' } }), /ちょうどの時刻/);
});

test('12/12 保存期間（no_watch で1日）より古い時間は検索しない：数えられない（pii: null）を置き、採点はその時間の個人情報を判定不能にする（0 にしない）。ログの量は置く', async () => {
  const range = { from: '2026-12-15T09:00:00+09:00', to: '2026-12-16T21:00:00+09:00' };
  const now = new Date('2026-12-16T21:10:00+09:00');
  // 直近3時間と、範囲のうち新しい方は置いてある。残りは 12/15 09〜10時（36時間前＝保存期間1日より古い）と 12/15 23時（22時間前＝余裕の2時間に入る）
  const all = rangeHours(range, now).map((h) => `team3/pii/${hourLabel(h).key}.json`);
  const missing = ['team3/pii/2026-12-15T09.json', 'team3/pii/2026-12-15T10.json', 'team3/pii/2026-12-15T23.json', 'team3/pii/2026-12-16T00.json'];
  const f = fakeIo(all.filter((k) => !missing.includes(k)), undefined, 1);
  const o = { env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', range, queries: Q, now };
  // 新しい順：12/16 00時（21時間前・1日−2時間＝22時間より新しい）は数える
  const r0 = await p3Once(o, f.io);
  assert.equal(r0.key, 'team3/pii/2026-12-16T00.json');
  assert.equal(r0.status, 'written');
  // 12/15 23時（22時間前ちょうど＝余裕の端）は数えない
  assert.equal(RETENTION_MARGIN_HOURS, 2);
  const asked = f.asked.length;
  const r1 = await p3Once(o, f.io);
  assert.equal(r1.key, 'team3/pii/2026-12-15T23.json');
  assert.equal(r1.status, 'unreadable');
  assert.equal(f.asked.length, asked, '消えたログを検索しない');
  const rec = JSON.parse(f.put.get(r1.key!)!) as PiiHour;
  assert.equal(rec.pii, null);
  assert.equal(rec.unreadable!.reason, 'retention');
  assert.equal(rec.unreadable!.retentionDays, 1);
  assert.equal(rec.logBytes, 6000, 'ログの量（数値）は保存期間に関係なく置く');
  await p3Once(o, f.io); await p3Once(o, f.io);
  assert.equal((await p3Once(o, f.io)).status, 'none');
  // 採点：ログの量は値、個人情報は判定不能（理由に「数えられない」）
  const raw = `[${[...all.filter((k) => !missing.includes(k)).map((k) => JSON.stringify({ start: new Date(Date.parse(k.slice(10, 23) + ':00:00+09:00')).toISOString(), logBytes: 1, pii: { seedEmail: 0, seedName: 0, otherEmail: 0 } })), ...f.put.values()].join(',')}]`;
  const [logs, pii] = piiCells('team3', 's3://…/team3/pii/', raw, null, now.toISOString(), range);
  assert.equal(logs!.status, 'VALUE');
  assert.equal(pii!.status, 'SKIP');
  assert.match(pii!.reason!, /ログが消えていて数えられない 3 時間/);
  // 保存期間が無い（消さない）なら古い時間も数える
  const g = fakeIo(all.filter((k) => !missing.includes(k)), undefined, null);
  for (let i = 0; i < 4; i++) assert.equal((await p3Once(o, g.io)).status, 'written');
});

test('12/12 数値ではログがあるのに検索が1行も読まない（保存期間を後で延ばした・作り直した）：数えられないにする。ログが1行も無い時間は 0 として置く', async () => {
  const now = new Date('2026-12-16T21:10:00+09:00');
  const o = { env: 'team3', groups: GROUPS, watchStart: '2026-12-16T20:00:00+09:00', queries: Q, now };
  const f = fakeIo([], undefined, 30);
  f.io.count = async () => ({ n: 0, bytesScanned: 0, recordsScanned: 0 });
  const r = await p3Once(o, f.io);
  assert.equal(r.status, 'unreadable');
  assert.equal((JSON.parse(f.put.get(r.key!)!) as PiiHour).unreadable!.reason, 'no_records');
  const g = fakeIo([], undefined, 30);
  g.io.volume = async (groups) => Object.fromEntries(groups.map((x) => [x, { bytes: 0, events: 0 }]));
  g.io.count = async () => ({ n: 0, bytesScanned: 0, recordsScanned: 0 });
  const r2 = await p3Once(o, g.io);
  assert.equal(r2.status, 'written');
  assert.deepEqual(r2.pii, { seedEmail: 0, seedName: 0, otherEmail: 0 });
});

test('12/12 保存期間を読めない回は置かない（次の回に）', async () => {
  const f = fakeIo();
  f.io.retentionDays = async () => { throw new Error('ロググループが無い: /tp-team3/api'); };
  await assert.rejects(p3Once({ env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', queries: Q, now: new Date('2026-12-16T21:10:00+09:00') }, f.io), /ロググループが無い/);
  assert.equal(f.put.size, 0);
});

test('GPT 3回目③：CloudWatch の結果が欠けた・部分的（PartialData・結果が無い・続きがある）は 0 にしない（missing）。Complete で値が無いのは 0', () => {
  const ok = (id: string, v: number[]) => ({ Id: id, StatusCode: 'Complete', Values: v });
  const g = ['/a', '/b'];
  assert.deepEqual(volumeFromMetrics(g, [ok('b0', [100]), ok('e0', [2]), ok('b1', []), ok('e1', [])]), { '/a': { bytes: 100, events: 2 }, '/b': { bytes: 0, events: 0 } });
  const part = volumeFromMetrics(g, [ok('b0', [100]), ok('e0', [2]), { Id: 'b1', StatusCode: 'PartialData', Values: [5] }]);
  assert.equal(part['/a']!.missing, undefined);
  assert.match(part['/b']!.missing!, /IncomingBytes が PartialData・IncomingLogEvents の結果が無い/);
  assert.match(volumeFromMetrics(g, undefined)['/a']!.missing!, /結果が無い/);
  assert.match(volumeFromMetrics(g, [ok('b0', [1]), ok('e0', [1]), ok('b1', [1]), ok('e1', [1])], { nextToken: 'x' })['/a']!.missing!, /続きがある/);
});

test('GPT 3回目③：ログの量の数値が欠けた時間は、閉じて2時間までは置かずに読み直し、過ぎたら logBytes: null と理由を置く（個人情報は数える）。採点はログの量を判定不能に', async () => {
  const lack = (groups: string[]) => Object.fromEntries(groups.map((x, i) => [x, i === 1 ? { bytes: 0, events: 0, missing: 'IncomingBytes が PartialData' } : { bytes: 10, events: 1 }]));
  const f = fakeIo();
  f.io.volume = async (groups) => lack(groups);
  const o = { env: 'team3', groups: GROUPS, watchStart: '2026-12-16T20:00:00+09:00', queries: Q };
  // 20時台を 21:10 に数える（閉じて 10 分）→ 置かずに投げる（次の回に読み直す）
  await assert.rejects(p3Once({ ...o, now: new Date('2026-12-16T21:10:00+09:00') }, f.io), /ログの量の数値が欠けている.*次の回に読み直す/);
  assert.equal(f.put.size, 0);
  // 閉じて2時間を過ぎた → 欠測として置く（0 にしない）
  const r = await p3Once({ ...o, now: new Date('2026-12-16T23:01:00+09:00') }, f.io);
  assert.equal(r.key, 'team3/pii/2026-12-16T20.json');
  assert.equal(r.status, 'written');
  assert.match(r.volumeMissing!, /\/tp-team3\/web：IncomingBytes が PartialData/);
  const rec = JSON.parse(f.put.get(r.key!)!) as PiiHour;
  assert.equal(rec.logBytes, null);
  assert.equal(rec.logEvents, null);
  assert.deepEqual(rec.pii, { seedEmail: 3, seedName: 2, otherEmail: 5 });
  // 採点：1時間だけの範囲で、ログの量は判定不能（理由に欠測）・個人情報は値
  const range = { from: '2026-12-16T20:00:00+09:00', to: '2026-12-16T21:00:00+09:00' };
  const [logs, pii] = piiCells('team3', 'p', `[${f.put.get(r.key!)!}]`, null, 'x', range);
  assert.equal(logs!.status, 'SKIP');
  assert.match(logs!.reason!, /ログの量（欠測：\/tp-team3\/web：IncomingBytes が PartialData）が無い 1 時間/);
  assert.equal(pii!.status, 'VALUE');
  // 前の形（logBytes は数だが、ロググループの結果に missing がある）も足さない
  const old = JSON.stringify({ start: new Date(Date.parse(range.from)).toISOString(), logBytes: 10, groups: { '/a': { bytes: 10, events: 1 }, '/b': { bytes: 0, events: 0, missing: 'x' } }, pii: { seedEmail: 0, seedName: 0, otherEmail: 0 } });
  assert.equal(piiCells('team3', 'p', `[${old}]`, null, 'x', range)[0]!.status, 'SKIP');
});

test('GPT 3回目③：採点する範囲の中で、直近より古いのに置けていない時間があれば gaps に出す（run.ts が「確認できない（p3_gap）」で知らせる）', async () => {
  const now = new Date('2026-12-16T21:10:00+09:00');
  const range = { from: '2026-12-16T10:00:00+09:00', to: '2026-12-16T21:00:00+09:00' };
  const all = rangeHours(range, now).map((h) => `team3/pii/${hourLabel(h).key}.json`);
  // 11時・12時が欠けている（直近 18〜20 時はある）
  const f = fakeIo(all.filter((k) => !/T1[12]\.json$/.test(k)));
  const o = { env: 'team3', groups: GROUPS, watchStart: '2026-12-14T00:00:00+09:00', range, queries: Q, now };
  const r = await p3Once(o, f.io);
  assert.equal(r.key, 'team3/pii/2026-12-16T12.json', '新しい方から取り返す');
  assert.deepEqual(r.gaps, ['2026-12-16T11:00+09:00'], 'この回に置いた時間は除く');
  const r2 = await p3Once(o, f.io);
  assert.equal(r2.key, 'team3/pii/2026-12-16T11.json');
  assert.equal(r2.gaps, undefined, '全部そろえば出さない');
  // 直近より少し古いだけ（17時。閉じて 3 時間 10 分＝GAP_NOTICE_AFTER_HOURS 未満）の欠けは出さない（取り返しの最中）
  const g = fakeIo(all.filter((k) => !/T17\.json$/.test(k)));
  const r3 = await p3Once(o, g.io);
  assert.equal(r3.key, 'team3/pii/2026-12-16T17.json');
  assert.equal(r3.gaps, undefined);
  const h = fakeIo(all.filter((k) => !/T1[67]\.json$/.test(k)));
  assert.deepEqual((await p3Once(o, h.io)).gaps, ['2026-12-16T16:00+09:00'], '閉じて 4 時間を過ぎた欠けは出す');
});
