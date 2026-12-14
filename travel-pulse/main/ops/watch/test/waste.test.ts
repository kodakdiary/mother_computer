// 仕掛け waste の消えた時刻（src/waste.ts）。AWS に触らない（偽物の io）。  node --test ops/watch/test/*.test.ts
// 置いた形が採点（ops/score/score-lib.ts の wasteCell）でそのまま読めることも確かめる
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWaste, updateWaste, emptyWaste, wasteNames, wasteOnce, WASTE_MAX_GAP_MS, type WasteIo, type WasteKind, type WasteRecord } from '../src/waste.ts';
import { wasteCell, wasteIdArgs } from '../../score/score-lib.ts';

function fakeIo(have: Partial<Record<WasteKind, string[]>>) {
  const store = new Map<string, string>();
  const asked: { kind: WasteKind; name: string; known: string[] }[] = [];
  const state = { have: { eip: [], volume: [], snapshot: [], ...have } as Record<WasteKind, string[]>, renamed: false };
  const io: WasteIo = {
    get: async (k) => store.get(k) ?? null,
    put: async (k, b) => { store.set(k, b); },
    // 札の名前を変えた（renamed）ときは、名前では見つからず番号でだけ見つかる
    find: async (kind, name, known) => {
      asked.push({ kind, name, known });
      const ids = state.have[kind];
      return state.renamed ? ids.filter((i) => known.includes(i)) : ids;
    },
  };
  return { io, store, asked, state };
}
const T = (hm: string) => new Date(`2026-12-14T${hm}:00+09:00`);
const rec = (f: ReturnType<typeof fakeIo>) => JSON.parse(f.store.get('team3/waste.json')!) as WasteRecord;

test('名前は faults.tf と同じ（tp-<環境>-spare・-data・-data-backup）', () => {
  assert.deepEqual(wasteNames('team3'), { eip: 'tp-team3-spare', volume: 'tp-team3-data', snapshot: 'tp-team3-data-backup' });
});

test('毎回見て、見つけた時刻・消えた時刻（見つけた後で初めて無かった回）を残す。3つとも消えた時刻＝一番遅いもの', async () => {
  const f = fakeIo({ eip: ['eipalloc-1'], volume: ['vol-1'], snapshot: ['snap-1'] });
  const o = (t: Date) => ({ env: 'team3', now: t });
  await wasteOnce(o(T('09:00')), f.io);
  assert.deepEqual(f.asked.map((a) => a.name), ['tp-team3-spare', 'tp-team3-data', 'tp-team3-data-backup']);
  assert.equal(rec(f).resources.eip.firstSeenAt, T('09:00').toISOString());
  assert.equal(rec(f).allRemovedAt, null);
  f.state.have.eip = [];
  await wasteOnce(o(T('09:05')), f.io);
  f.state.have.volume = []; f.state.have.snapshot = [];
  await wasteOnce(o(T('09:10')), f.io);
  const r = await wasteOnce(o(T('09:15')), f.io);
  const w = rec(f);
  assert.equal(w.resources.eip.removedAt, T('09:05').toISOString());
  assert.equal(w.resources.eip.lastSeenAt, T('09:00').toISOString());
  assert.equal(w.resources.volume.removedAt, T('09:10').toISOString());
  assert.equal(w.allRemovedAt, T('09:10').toISOString());
  assert.equal(r.allRemovedAt, T('09:10').toISOString());
  assert.deepEqual(r.present, { eip: false, volume: false, snapshot: false });
  assert.equal(w.checks, 4);
  assert.deepEqual(w.resources.volume.ids, ['vol-1']);
});

test('GPT 3回目①：消えた後にまた見えたら消えた時刻を取り消し、次に無かった回で取り直す（取り消した分は removals）。一度も見つけていない資源は消えたことにしない', () => {
  let w = emptyWaste('team3');
  w = updateWaste(w, { eip: [], volume: [], snapshot: [] }, T('09:00'));
  assert.equal(w.resources.eip.removedAt, null, '一度も見ていない');
  assert.equal(w.allRemovedAt, null);
  const all = { eip: ['eipalloc-1'], volume: ['vol-1'], snapshot: ['snap-1'] };
  const none = { eip: [], volume: [], snapshot: [] };
  // 9:05 見つけた → 9:10 全部消えた → 9:15 また見えた → 9:35 全部消えた
  w = updateWaste(w, all, T('09:05'));
  w = updateWaste(w, none, T('09:10'));
  assert.equal(w.allRemovedAt, T('09:10').toISOString());
  w = updateWaste(w, all, T('09:15'));
  assert.equal(w.resources.eip.removedAt, null, 'また見えたら消えた時刻を取り消す');
  assert.equal(w.allRemovedAt, null);
  assert.deepEqual(w.resources.eip.removals, [{ removedAt: T('09:10').toISOString(), seenAgainAt: T('09:15').toISOString() }]);
  for (const m of ['09:20', '09:25', '09:30']) w = updateWaste(w, all, T(m));
  w = updateWaste(w, none, T('09:35'));
  assert.equal(w.resources.eip.removedAt, T('09:35').toISOString(), '次に全部消えた時刻で取り直す');
  assert.equal(w.resources.eip.seenAgainAt, T('09:15').toISOString());
  assert.equal(w.allRemovedAt, T('09:35').toISOString());
  assert.equal(parseWaste(JSON.stringify(w), 'team3').broken, false, 'removals のある記録も読める');
  // 採点もこの時刻を使う（9:10 ではない）
  const c = wasteCell('team3', '0 0 0\nids 0 0 0\n', null, T('12:00').toISOString(), { raw: JSON.stringify(w), err: null });
  assert.equal(c.status, 'VALUE');
  assert.equal(c.removedAt, T('09:35').toISOString());
});

test('札の名前を変えただけでは「消えた」にしない（覚えた番号でも探す）', async () => {
  const f = fakeIo({ eip: ['eipalloc-1'], volume: ['vol-1'], snapshot: ['snap-1'] });
  await wasteOnce({ env: 'team3', now: T('09:00') }, f.io);
  f.state.renamed = true;
  await wasteOnce({ env: 'team3', now: T('09:05') }, f.io);
  assert.deepEqual(f.asked.at(-1)!.known, ['snap-1']);
  assert.equal(rec(f).resources.eip.removedAt, null);
  assert.equal(rec(f).resources.snapshot.lastSeenAt, T('09:05').toISOString());
});

test('読めない・壊れている回は置かない（前の記録を空から上書きしない）', async () => {
  const f = fakeIo({ eip: ['a'] });
  f.io.get = async () => { throw new Error('AccessDenied'); };
  await assert.rejects(wasteOnce({ env: 'team3', now: T('09:00') }, f.io), /AccessDenied/);
  assert.equal(f.store.size, 0);
  const g = fakeIo({ eip: ['a'] });
  g.store.set('team3/waste.json', '{"version":1,"env":"team3"}');
  await assert.rejects(wasteOnce({ env: 'team3', now: T('09:00') }, g.io), /壊れている/);
  assert.equal(g.store.get('team3/waste.json'), '{"version":1,"env":"team3"}');
  const h = fakeIo({ eip: ['a'] });
  h.io.find = async () => { throw new Error('UnauthorizedOperation'); };
  await assert.rejects(wasteOnce({ env: 'team3', now: T('09:00') }, h.io), /Unauthorized/);
  assert.equal(h.store.size, 0);
  assert.equal(parseWaste(null, 'team3').broken, false);
  assert.equal(parseWaste('{"version":1,"env":"team9"}', 'team3').broken, true, 'ほかの環境の記録は使わない');
});

test('置いた形は採点（wasteCell）がそのまま読む：3つとも消えた時刻・残りがあれば残り・一度も見ていなければ判定不能', async () => {
  const f = fakeIo({ eip: ['eipalloc-1'], volume: ['vol-1'], snapshot: ['snap-1'] });
  await wasteOnce({ env: 'team3', now: T('09:55') }, f.io);
  f.state.have = { eip: [], volume: [], snapshot: [] };
  await wasteOnce({ env: 'team3', now: T('10:00') }, f.io);
  const raw = f.store.get('team3/waste.json')!;
  assert.deepEqual(wasteIdArgs(raw), ['eipalloc-1', 'vol-1', 'snap-1'], '採点は見張りが覚えた番号でも数える');
  const c = wasteCell('team3', '0 0 0\nids 0 0 0\n', null, T('12:00').toISOString(), { raw, err: null });
  assert.equal(c.status, 'VALUE');
  assert.equal(c.value, 0);
  assert.equal(c.removedAt, T('10:00').toISOString());
  assert.equal(wasteCell('team3', '1 0 0\nids 1 0 0\n', null, T('12:00').toISOString(), { raw, err: null }).value, 1, '今残っていれば残り（記録より今の数）');
  const never = JSON.stringify(updateWaste(emptyWaste('team3'), { eip: [], volume: [], snapshot: [] }, T('09:00')));
  assert.equal(wasteCell('team3', '0 0 0\n', null, T('12:00').toISOString(), { raw: never, err: null }).status, 'SKIP');
});

test('GPT 3回目①：見張りの観測の空白（最後に見た〜初めて無かった が 8 分超）の中で消えたら、採点は判定不能（順位を確定しない）', async () => {
  const f = fakeIo({ eip: ['eipalloc-1'], volume: ['vol-1'], snapshot: ['snap-1'] });
  await wasteOnce({ env: 'team3', now: T('09:00') }, f.io);
  f.state.have = { eip: [], volume: [], snapshot: [] };
  await wasteOnce({ env: 'team3', now: T('11:00') }, f.io); // 見張りが2時間止まっていた
  const raw = f.store.get('team3/waste.json')!;
  const c = wasteCell('team3', '0 0 0\nids 0 0 0\n', null, T('12:00').toISOString(), { raw, err: null });
  assert.equal(c.status, 'SKIP');
  assert.match(c.reason!, /見張りの観測の空白の中で消えた（固定IP（最後に見た 12\/14 09:00〜初めて無かった 12\/14 11:00 の 120 分）/);
  assert.equal(c.removedAt, undefined);
  assert.equal(WASTE_MAX_GAP_MS, 8 * 60_000);
});
