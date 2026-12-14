// 届け物の記録の置き方（src/store.ts）の検査：見張りの回・開始の便の種・初期化の後の消去が同時に書いても、互いの変更を消さない（S3 の条件付きの書き込み）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearAfterReset, parseScript, seedB0 } from '../src/deliver.ts';
import { DeliveryStore, emptyPatch, type CasObject } from '../src/store.ts';
import { memCas } from './mem-cas.ts';

const KEY = 'team3/delivery.json';
const SCRIPT = parseScript(readFileSync(join(import.meta.dirname, '..', 'templates', 'scenario-script.json'), 'utf8'));
const read = (m: Map<string, string>) => JSON.parse(m.get(KEY)!);
const seedIo = (store: DeliveryStore) => ({
  insertMessage: async () => 'sent' as const, insertInquiry: async () => 'sent' as const, save: (p: Parameters<DeliveryStore['save']>[0]) => store.save(p), log: () => {},
});

test('取り合い：見張りの回が読んだ後に種（seed-b0）が B0 を置いても、見張りの置き直しで B0 の seeded が消えない（412 → 読み直して自分の分だけ載せる）', async () => {
  const map = new Map<string, string>();
  map.set(KEY, JSON.stringify({ version: 1, items: { 'N1-3': { s: 'pending', tries: 1 } }, nights: { '2026-12-15': ['slow'] }, noticed: [] }));
  const cas = memCas(map, KEY);
  const watch = new DeliveryStore(cas);
  const { rec } = await watch.load(); // 見張りの回が読んだ
  // その間に初期化の道具が種を入れた（別の書き手）
  await seedB0(seedIo(new DeliveryStore(memCas(map, KEY))), SCRIPT);
  assert.equal(read(map).items['B0-1'].s, 'seeded');
  // 見張りが自分の変えた分（N1-3 を送った・症状 errors）を置く
  rec.items['N1-3'] = { s: 'sent', at: '2026-12-15T01:12:00.000Z' };
  await watch.save({ items: { 'N1-3': rec.items['N1-3'] }, nights: { '2026-12-15': ['errors'] }, noticed: [] });
  const out = read(map);
  assert.equal(out.items['B0-1'].s, 'seeded', '種の seeded を見張りが消した（後から丸ごと置いた）');
  assert.equal(Object.values(out.items).filter((x) => (x as { s: string }).s === 'seeded').length, 54);
  assert.equal(out.items['N1-3'].s, 'sent');
  assert.deepEqual(out.nights['2026-12-15'], ['errors', 'slow'], '症状は和');
  assert.equal(cas.stats.conflicts, 1, '412 で読み直していない');
});

test('取り合い：初期化の後の消去（reset-clear）と見張りの回が重なっても、消去の後に見張りが送った分だけ残る', async () => {
  const map = new Map<string, string>();
  map.set(KEY, JSON.stringify({ version: 1, items: { 'B0-1': { s: 'seeded' }, 'N1-1': { s: 'sent' } }, nights: {}, noticed: ['b0-missing'] }));
  const watch = new DeliveryStore(memCas(map, KEY));
  await watch.load();
  await clearAfterReset({ save: (p) => new DeliveryStore(memCas(map, KEY)).save(p) });
  await watch.save({ items: { 'N1-3': { s: 'sent' } }, nights: {}, noticed: [] });
  assert.deepEqual(read(map), { version: 1, items: { 'N1-3': { s: 'sent' } }, nights: {}, noticed: [] }, '消去の前の記録を見張りが置き戻した');
});

test('まだ無いとき：If-None-Match で置く。2つが同時に作っても後の方は読み直して載せる', async () => {
  const map = new Map<string, string>();
  const a = new DeliveryStore(memCas(map, KEY));
  const b = new DeliveryStore(memCas(map, KEY));
  await a.load(); await b.load();
  await a.save({ items: { x: { s: 'sent' } }, nights: {}, noticed: [] });
  await b.save({ items: { y: { s: 'sent' } }, nights: {}, noticed: ['n'] });
  assert.deepEqual(Object.keys(read(map).items).sort(), ['x', 'y']);
});

test('置けないとき：変えた分が無ければ置かない・取り合いが5回続けば失敗（呼ぶ側は送信を止める）・壊れていれば置かない', async () => {
  const map = new Map<string, string>();
  const cas = memCas(map, KEY);
  const s = new DeliveryStore(cas);
  await s.save(emptyPatch());
  assert.equal(cas.stats.puts, 0);
  const always412: CasObject = { get: async () => ({ body: null, etag: null }), put: async () => ({ ok: false }) };
  await assert.rejects(new DeliveryStore(always412).save({ items: { x: { s: 'sent' } }, nights: {}, noticed: [] }), /5回/);
  map.set(KEY, '{broken');
  await assert.rejects(new DeliveryStore(memCas(map, KEY)).save({ items: { x: { s: 'sent' } }, nights: {}, noticed: [] }), /壊れている/);
  assert.equal(map.get(KEY), '{broken');
});
