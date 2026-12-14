import { spawn, spawnSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { sha256 } from '../score/aws-snapshot.ts';
import { addScores, encodeScore, assessSales, fixedFactors, formatScore, loadOfficialRules, SALES_SLOTS,
  scoreSlot, verifyOfficialRules, zeroScore, type AuditEntry, type Day, type OfficialDemand } from '../score/official-sales.ts';
import { dailySalesResults, SALES_RESULT_FILENAME, SALES_TEAMS } from '../score/sales-report.ts';
import { makeRehearsalSales } from './rehearsal-sales-fixture.ts';
import { verifySnapshots } from '../score/aws-snapshot.ts';
import { loadSchedule, SCHEDULE_FILE } from '../score/schedule.ts';

const schedule = {
  teamRoster: JSON.parse(readFileSync(new URL('../contest/schedule.json', import.meta.url), 'utf8')).teamRoster,
  window: { from: '00:00', to: '03:00' }, nights: ['2026-12-15','2026-12-16','2026-12-17','2026-12-18'],
  contestEnd: '2026-12-18T03:00:00+09:00',
};
const saleTeam = 'team1';
const contest = 'mock';
const apiId = 'cognito:mockid';
const id = (n: number) => 'D' + String(n).padStart(6, '0');
const text = (rows: Iterable<unknown>) => Buffer.from([...rows].map((row) => JSON.stringify(row) + '\n').join(''));
const dayText = (day: number) => schedule.nights[day - 1]!;
const at = (day: number, clock = '00:00:02.000') => dayText(day) + 'T' + clock + '+09:00';
const run = (day: number, team = saleTeam) => 'prod-' + dayText(day).replaceAll('-', '') + '-' + team;

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tp-official-sales-'));
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(root, { recursive: true });
  });
  const files = { demands: path.join(root, 'demands.jsonl'), officialDemands: path.join(root, 'manifest.json'),
    catalog: path.join(root, 'catalog.json'), factor: path.join(root, 'factors.json') };
  const book = (day: OfficialDemand['day'], revenueKind: 'normal' | 'sale', n: number): OfficialDemand => ({
    demandId: id(n), day, kind: 'book', revenueKind, notBefore: at(day, '00:00:00.000'), notAfter: at(day, '03:00:00.000'),
    hotel: 'H', room: 'R', roomTypeName: 'Room', checkIn: '2027-01-05', nights: 2, guests: 1,
    expectedChargeYen: revenueKind === 'sale' && day === 3 ? '5000' : '10000', scoringPriceYen: revenueKind === 'sale' ? '5000' : '10000',
    requestMode: revenueKind === 'normal' ? 'normal-booking' : day === 3 ? 'public-sale-booking' : 'scoring-sale-booking',
    ...(revenueKind === 'sale' && { scoringCampaignCode: 'CAMPAIGN' }), scheduledOffsetMs: 1000, inventoryPool: 'rooms',
  });
  const demands = SALES_SLOTS.map(({ day, revenueKind }, i) => book(day, revenueKind, i + 1));
  const cancel: OfficialDemand = { ...book(4, 'normal', 7), kind: 'cancel', targetDemandId: id(1),
    requestMode: 'cancellation', expectedChargeYen: '0', scoringPriceYen: '0' };
  demands.push(cancel);
  const catalog = Buffer.from(JSON.stringify({ fixture: 'fixed private catalogue' }));
  const bytes = text(demands.map((d) => ({
    id: d.demandId, kind: d.kind, notBefore: new Date(Date.parse(d.notBefore) + d.scheduledOffsetMs).toISOString(), notAfter: d.notAfter,
    ...(d.kind === 'cancel' ? { target: d.targetDemandId } : {
      hotel: d.hotel, room: d.room, checkIn: d.checkIn, guests: d.guests, nights: d.nights,
      ...(d.requestMode === 'public-sale-booking' && { campaignCode: d.scoringCampaignCode }),
    }),
  })));
  const manifest = { schemaVersion: 1, contest, catalogSha256: sha256(catalog), demandSha256: sha256(bytes), officialDemands: demands };
  await Promise.all([writeFile(files.catalog, catalog), writeFile(files.demands, bytes),
    writeFile(files.officialDemands, JSON.stringify(manifest))]);
  const inputs = await loadOfficialRules(files, schedule, contest);
  const factor = fixedFactors(inputs);
  await writeFile(files.factor, JSON.stringify(factor));
  const rules = await verifyOfficialRules(files, schedule, contest);
  const row = (d: OfficialDemand, outcome: string, extra: Partial<AuditEntry> = {}): AuditEntry => ({
    contest, team: saleTeam, apiId, demandsHash: rules.demandSha256.slice(0, 16), scoring: true,
    at: at(d.day), runId: run(d.day), demandId: d.demandId, kind: d.kind, outcome, ...extra,
  });
  const booked = (d: OfficialDemand, changes: Partial<NonNullable<AuditEntry['bookingProof']>> = {}): AuditEntry[] => [
    row(d, 'sent', { at: at(d.day, '00:00:01.000'), originalSentAt: at(d.day, '00:00:01.000') }),
    row(d, 'confirmed', { reservation: 'R-' + d.demandId, bookingProof: {
      status: 'confirmed', reservationId: 'R-' + d.demandId, committedAt: at(d.day), observedAt: at(d.day,'00:00:03.000'), hotelCode: d.hotel, roomTypeName: d.roomTypeName,
      requestedRoomTypeName: d.roomTypeName, requestedRoomTypeId: 1, checkIn: d.checkIn, checkOut: '2027-01-07',
      guests: d.guests, nights: d.nights, chargeYen: d.expectedChargeYen,
      source: 'response', campaignCode: d.requestMode === 'public-sale-booking' ? d.scoringCampaignCode : null, ...changes,
    } }),
  ];
  const file = path.join(root, 'ledger.jsonl');
  const input = { team: saleTeam, apiId, file, rules, snapshotIndexSha256: 'a'.repeat(64) };
  const assess = async (entries: AuditEntry[], override?: Partial<typeof input> & { ledgerSha256?: string; completedDay?: Day; phase?: 'production' | 'rehearsal' }) => {
    const bytes = text((override?.completedDay ?? 4) < 4 || entries.some((entry) => entry.kind === 'cancel') || !entries.some((entry) => entry.demandId === id(1)) ?
      entries : [...entries, row(cancel, 'rejected', { status: 409, targetDemandId: id(1) })]);
    await writeFile(file, bytes);
    return assessSales({ ...input, ledgerSha256: sha256(bytes), ...override });
  };
  return { root, files, manifest, factor, demands, cancel, rules, row, booked, assess };
}

// 小さい4夜分を、配信側のパッケージに依存せず公式の JSONL と同じ形で作る。
async function shardFixture(t: TestContext) {
  const f = await fixture(t);
  const { mkdir } = await import('node:fs/promises');
  const profiles = [
    [900, 9, 'normal'], [900, 45, 'busy'], [900, 22, 'recovery-1'], [1200, 150, 'wave-1'],
    [900, 45, 'recovery-2'], [1200, 300, 'wave-2'], [900, 90, 'recovery-3'],
    [1200, 600, 'wave-3'], [900, 180, 'recovery-4'], [900, 900, 'maximum'],
  ] as const;
  const files = { ...f.files, officialDemands: path.join(f.root, 'root-manifest.json') };
  const write = async (relative: string, bytes: Buffer) => {
    const full = path.join(f.root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, bytes);
    return { path: relative, bytes: bytes.length, sha256: sha256(bytes) };
  };
  const chunks: Buffer[] = [], metaChunks: Buffer[] = [];
  const shards = [], index = [];
  const totals = new Map<string, bigint>();
  let n = 0;
  for (const day of [1, 2, 3, 4] as const) {
    let start = 300_000;
    for (const [position, [duration, count, stage]] of profiles.entries()) {
      const firstIndex = n;
      const end = start + duration * 1000;
      const metas = Array.from({ length: count }, (_, i) => {
        const original = day === 4 && stage === 'maximum' && i === count - 1 ? f.cancel
          : day >= 3 && !position && !i ? f.demands[day + 1]! : f.demands[day - 1]!;
        const key = day + ':' + original.revenueKind;
        totals.set(key, (totals.get(key) ?? 0n) + BigInt(original.scoringPriceYen));
        return { ...original, demandId: id(++n), stage, scheduledOffsetMs: start + Math.floor(i * (end - start) / count),
          stageEndOffsetMs: end };
      });
      const data = text(metas.map(d => ({
        id: d.demandId, kind: d.kind, notBefore: new Date(Date.parse(d.notBefore) + d.scheduledOffsetMs).toISOString(),
        notAfter: d.notAfter, ...(d.kind === 'cancel' ? { target: d.targetDemandId } : {
          hotel: d.hotel, room: d.room, checkIn: d.checkIn, nights: d.nights, guests: d.guests,
          ...(d.requestMode === 'public-sale-booking' && { campaignCode: d.scoringCampaignCode }),
        }),
      })));
      const metadataBytes = text(metas);
      chunks.push(data);
      metaChunks.push(metadataBytes);
      const relative = 'day-0' + day + '/stage-' + String(position + 2).padStart(2, '0') + '-part-0001.jsonl';
      const demand = await write(relative, data);
      const metadata = await write('official-demand-metadata/' + relative, metadataBytes);
      shards.push({ day, stage, part: 1, firstIndex, count, demand, metadata });
      index.push([day, stage, 1, firstIndex, count, ...[demand, metadata].map(r => [r.path, r.bytes, r.sha256, null, null, null])]);
      start = end;
    }
  }
  const bytes = Buffer.concat(chunks);
  const root = { schemaVersion: 2, scoring: true, loadProfileVersion: 1, validationMode: 'fixture', contest,
    catalogSha256: f.manifest.catalogSha256, demandSha256: sha256(bytes), demandsHash: sha256(bytes).slice(0, 16),
    count: n, shardStartMs: Date.parse(at(1, '00:00:00.000')), nightlyPeaks: [1, 1, 1, 1], shards,
    shardIndexSha256: sha256(text(index)), metadataSha256: sha256(Buffer.concat(metaChunks)),
    shardLimits: { rows: 10_000, bytes: 8 * 1024 * 1024 },
    theoreticalRevenueYen: Object.fromEntries([...totals].map(([k, v]) => [k, v.toString()])) };
  await Promise.all([writeFile(files.demands, bytes), writeFile(files.officialDemands, JSON.stringify(root))]);
  return { f, files, root };
}

test('分割した4夜分の正式需要を採点し、別の組にまたがる重複と後日の取消を正しく反映する', async t => {
  const { f, files, root } = await shardFixture(t);
  const loaded = await loadOfficialRules(files, schedule, contest);
  const factors = fixedFactors(loaded);
  await writeFile(files.factor, JSON.stringify(factors));
  const rules = await verifyOfficialRules(files, schedule, contest);
  assert.equal(rules.byId.size, root.count);
  assert.equal(rules.byId.get(id(root.count))!.targetDemandId, id(1));
  assert.equal(rules.byId.get('D1'), undefined);
  assert.equal(rules.byId.get(id(root.count + 1)), undefined);
  assert.equal(factors.slots.length, 6);
  for (const slot of factors.slots) assert.equal(slot.theoreticalRevenueYen, root.theoreticalRevenueYen[slot.day + ':' + slot.revenueKind]);
  const demandsHash = root.demandsHash;
  const booked = (n: number, reservationId: string, hidden = false) => {
    const demand = rules.byId.get(id(n))!;
    const time = (ms: number) => new Date(Date.parse(demand.notBefore) + demand.scheduledOffsetMs + ms).toISOString();
    const [sent, result] = f.booked(demand, { reservationId, committedAt: time(2), observedAt: time(3) });
    return [{ ...sent!, demandsHash, at: time(1), originalSentAt: time(1) },
      { ...result!, demandsHash, at: time(3), reservation: reservationId, ...(hidden && { outcome: 'found_existing' }) }];
  };
  const cancel = rules.byId.get(id(root.count))!;
  const rows = [
    ...booked(1, 'cancel-me'), ...booked(root.count - 1, 'duplicate'), ...booked(2, 'duplicate', true),
    ...booked(3, 'duplicate'), ...booked(root.count - 2, 'valid'),
    ...booked(root.shards.find(s => s.day === 3)!.firstIndex + 1, 'public-sale'),
    ...booked(root.shards.find(s => s.day === 4)!.firstIndex + 1, 'scoring-sale'),
    f.row(cancel, 'cancelled', { demandsHash, originalSentAt: at(4, '02:51:00.000'), at: at(4, '02:51:00.001'),
      reservation: 'cancel-me', targetDemandId: id(1) }),
  ];
  const file = path.join(f.root, 'ledger.jsonl');
  const bytes = text(rows);
  await writeFile(file, bytes);
  const input = { file, rules, team: saleTeam, apiId, ledgerSha256: sha256(bytes), snapshotIndexSha256: 'a'.repeat(64) };
  const full = await assessSales(input);
  const partial = await assessSales({ ...input, retainDetails: false });
  assert.deepEqual(partial, { ...full, details: [] });
  assert.equal(full.details[0]!.outcome, 'cancelled');
  assert.equal(full.details.filter(d => d.reasons.includes('duplicate_reservation')).length, 3);
  assert.equal(full.normalRevenue, 10000n);
  assert.equal(full.saleRevenue, 10000n);
  assert.equal(full.unknownCount, root.count - 5);
  await assert.rejects(assessSales({ ...input, retainDetails: false, ledgerSha256: '0'.repeat(64) }), /SHA-256/);
  await assert.rejects(assessSales({ ...input, retainDetails: false, completedDay: 1 }), /固定台帳/);
  factors.slots[3]!.factorNumerator = '99999999';
  await writeFile(files.factor, JSON.stringify(factors));
  await assert.rejects(verifyOfficialRules(files, schedule, contest), /係数の値/);
});

test('分割需要の順序・時刻・版・ハッシュ・金額と送信行の不整合を拒否する', async t => {
  const { f, files, root } = await shardFixture(t);
  const check = async (changes: object, pattern: RegExp, target = contest) => {
    await writeFile(files.officialDemands, JSON.stringify({ ...root, ...changes }));
    await assert.rejects(loadOfficialRules(files, schedule, target), pattern);
  };
  await check({ contest: 'contest2026' }, /本番/, 'contest2026');
  await check({ officialDemands: [] }, /ルート/);
  await check({ nightlyPeaks: [2, 1, 1, 1] }, /日付と配信時刻/);
  await check({ shards: root.shards.slice(1) }, /順序/);
  await check({ shardBucket: 'fixture-bucket', shardPrefix: 'v2/' }, /固定版/);
  await check({ metadataSha256: 'a'.repeat(64) }, /全体/);
  await check({ shardIndexSha256: 'b'.repeat(64) }, /全体/);
  await check({ theoreticalRevenueYen: {} }, /理論最大売上/);
  const first = root.shards[0]!;
  const file = path.join(f.root, first.metadata.path);
  const changed = Buffer.from((await readFile(file, 'utf8')).replace('"hotel":"H"', '"hotel":"B"'));
  await writeFile(file, changed);
  await check({}, /SHA-256/);
  const shards = [{ ...first, metadata: { ...first.metadata, sha256: sha256(changed) } }, ...root.shards.slice(1)];
  await check({ shards }, /送信用/);
});

test('6枠の有理数・上限・四捨五入を厳密に検査', () => {
  const u = 100_000_000n;
  const s = SALES_SLOTS.map(({ day, revenueKind }) => scoreSlot(day, revenueKind, u, u));
  const total = s.reduce((sum, slot) => addScores(sum, slot.score), zeroScore());
  assert.deepEqual(total, { numerator: 800n, denominator: 23n });
  assert.equal(formatScore(total), '34.782609');
  assert.equal(scoreSlot(1, 'normal', 0n, u).score.numerator, 0n);
  assert.throws(() => scoreSlot(1, 'normal', 0n, 0n), /理論最大/);
  assert.throws(() => scoreSlot(1, 'normal', u + 1n, u), /理論最大/);
  assert.throws(() => scoreSlot(1, 'sale', 0n, u), /無効/);
});

test('確定と確認済みの隠れ売上を按分し、料金差と第4夜の正式取消を元の枠へ反映する', async (t) => {
  const f = await fixture(t);
  const transactions = f.demands.slice(0, 6).flatMap((d) => {
    const rows = f.booked(d);
    if (d.demandId === id(2)) rows[1] = { ...rows[1]!, outcome: 'found_existing', kind: 'reconcile',
      bookingProof: { ...rows[1]!.bookingProof!, source: 'lookup', chargeYen: '99000' } };
    return rows;
  });
  transactions.push(f.row(f.cancel, 'sent', { at: at(4), targetDemandId: id(1) }),
    f.row(f.cancel, 'cancelled', { at: at(4,'00:00:03.000'), reservation: 'R-' + id(1), targetDemandId: id(1) }));
  const result = await f.assess(transactions);
  assert.equal(result.status, 'VERIFIED');
  assert.equal(result.normalRevenue, 30000n);
  assert.equal(result.saleRevenue, 10000n);
  assert.equal(result.details.find((row) => row.demandId === id(1))!.outcome, 'cancelled');
  assert.equal(result.details.find((row) => row.demandId === id(1))!.cancelRunId, run(4));
  const hidden = result.details.find((row) => row.demandId === id(2))!;
  assert.equal(hidden.outcome, 'hidden');
  assert.equal(hidden.eligibleRevenueYen, 10000n);
  assert.equal(hidden.chargeDifferenceYen, '89000');
  assert.deepEqual(hidden.reasons, ['charge_mismatch']);
});

test('遅い成立・取り消し済み・重複・曖昧・不正条件は得点にしない', async (t) => {
  const f = await fixture(t);
  const [a, b, c, d, e, g] = f.demands;
  const repeated = f.booked(a!);
  const rows = [
    ...repeated, ...repeated,
    ...f.booked(b!, { reservationId: 'R-' + a!.demandId }),
    f.row(c!, 'sent'), f.row(c!, 'late_created', { kind: 'reconcile' }),
    f.row(d!, 'sent'), f.row(d!, 'late_kept', { kind: 'reconcile' }),
    f.row(e!, 'sent'), f.row(e!, 'found_ambiguous', { kind: 'reconcile' }),
    ...f.booked(g!, { campaignCode: 'PUBLIC-CODE', guests: 2 }),
  ];
  const result = await f.assess(rows);
  assert.equal(result.status, 'UNKNOWN');
  assert.deepEqual(result.details.map((x) => x.outcome), ['unknown','unknown','late','late','ambiguous','rejected']);
  assert.equal(result.normalRevenue + result.saleRevenue, 0n);
  assert.ok(result.details[0]!.reasons.includes('duplicate_reservation'));
  assert.ok(result.details[5]!.reasons.includes('reservation_conditions_mismatch'));
  const only = f.demands.slice(0, 6).flatMap((d) => f.booked(d));
  only.push(only[1]!);
  assert.equal((await f.assess(only)).normalRevenue, 40000n, '同じ需要の同じ予約を二重に数えない');
});

test('03:00 は排他的で、非採点・別チーム・正式需要外の結果を拒否し、欠測は UNKNOWN', async (t) => {
  const f = await fixture(t);
  const final = f.demands[5]!;
  const rows = f.demands.slice(0, 6).flatMap((d) => f.booked(d, d === final ? { committedAt: at(4,'03:00:00.000') } : {}));
  assert.equal((await f.assess(rows)).details.at(-1)!.outcome, 'late');
  await assert.rejects(f.assess(rows, { team: 'team6' }), /一致しません/);
  await assert.rejects(f.assess(rows, { team: 'team7' }), /対象チーム/);
  await assert.rejects(f.assess([{ ...rows[0]!, scoring: false }]), /一致しません/);
  await assert.rejects(f.assess([{ ...rows[0]!, team: 'team2' }]), /一致しません/);
  await assert.rejects(f.assess([{ ...rows[0]!, demandId: id(999) }]), /一致しません/);
  await assert.rejects(f.assess(rows, { ledgerSha256: '0'.repeat(64) }), /SHA-256/);
  const omitted = await f.assess(rows.filter((row) => row.demandId !== id(1)));
  assert.equal(omitted.status, 'UNKNOWN');
  assert.equal(omitted.details[0]!.actor, 'operator');
  const tooLate = f.booked(final,{ committedAt: at(4,'02:59:59.999'), observedAt: at(4,'03:00:00.000') });
  assert.equal((await f.assess([...rows.slice(0,-2), ...tooLate])).details.at(-1)!.outcome, 'unknown');
  const lastMillis = f.booked(final,{ committedAt: at(4,'02:59:59.998'), observedAt: at(4,'02:59:59.999') });
  assert.equal((await f.assess([...rows.slice(0,-2), ...lastMillis])).details.at(-1)!.outcome, 'onTime');
});

test('正式需要の不足、台帳・カタログ・係数の SHA 変更や固定係数差を拒否', async (t) => {
  const f = await fixture(t);
  const factorJson = JSON.stringify(f.factor);
  f.factor.slots[0]!.factorNumerator = '99999';
  await writeFile(f.files.factor, JSON.stringify(f.factor));
  await assert.rejects(verifyOfficialRules(f.files, schedule, contest), /係数の値が一致しません/);
  await writeFile(f.files.factor, factorJson);
  f.manifest.officialDemands = f.manifest.officialDemands.slice(1);
  await writeFile(f.files.officialDemands, JSON.stringify(f.manifest));
  await assert.rejects(loadOfficialRules(f.files, schedule, contest), /正式取消|正式需要/);
  await writeFile(f.files.catalog, 'tampered');
  await assert.rejects(loadOfficialRules(f.files, schedule, contest), /SHA-256/);
});

test('日別採点は未来の予約・取消を読まず、後日の正式取消を元の行に反映する', async (t) => {
  const f = await fixture(t);
  const prior = await f.assess(f.booked(f.demands[0]!), { completedDay: 1 });
  assert.equal(prior.status, 'VERIFIED');
  assert.equal(prior.cutoff, f.rules.windows[0]!.end);
  assert.deepEqual(dailySalesResults(saleTeam, 1, prior).map((row) => row.normalRevenueYen), [10000n]);
  await assert.rejects(f.assess(f.booked(f.demands[1]!), { completedDay: 1 }), /固定台帳/);
  const booked = f.demands.slice(0, 6).flatMap((d) => f.booked(d));
  const cancelled = [...booked, f.row(f.cancel, 'sent', { targetDemandId: id(1) }),
    f.row(f.cancel, 'cancelled', { at: at(4, '00:00:03.000'), targetDemandId: id(1), reservation: 'R-' + id(1) })];
  const after = dailySalesResults(saleTeam, 4, await f.assess(cancelled, { completedDay: 4 }));
  assert.deepEqual(after.map((row) => row.normalRevenueYen), [0n, 10000n, 10000n, 10000n]);
  const onlyNormal = await f.assess(booked.filter((item) => item.demandId !== id(5)), { completedDay: 4 });
  const partial = dailySalesResults(saleTeam, 4, onlyNormal)[2]!;
  assert.equal(partial.normalRevenueYen, 10000n);
  assert.equal(partial.saleRevenueYen, null);
});

test('参考環境の台帳は同じ全6枠を評価し、他のチームの固定係数を変えない', async (t) => {
  const f = await fixture(t);
  const entries = f.demands.slice(0, 6).flatMap(d => f.booked(d));
  entries.push(f.row(f.cancel, 'rejected', { status: 409, targetDemandId: id(1) }));
  const original = await f.assess(entries);
  const observed = await f.assess(entries.map(row => ({ ...row, team: 'team6', runId: row.runId.replace(saleTeam, 'team6') })),
    { team: 'team6' });
  assert.equal(observed.slots.length, 6);
  assert.deepEqual(observed.slots, original.slots);
  assert.deepEqual(fixedFactors(f.rules), f.factor);
});

test('非公開予行に限りK需要・scoring=falseの固定版を同じ売上計算に通す', async (t) => {
  const f = await fixture(t);
  const preview = 'rehearsal-20261215-0000';
  const bytes = Buffer.from((await readFile(f.files.demands, 'utf8')).replaceAll('"D000', '"K000'));
  const meta = JSON.parse(JSON.stringify(f.manifest).replaceAll('"D000', '"K000'));
  meta.demandSha256 = sha256(bytes);
  meta.contest = preview;
  await writeFile(f.files.demands, bytes);
  await writeFile(f.files.officialDemands, JSON.stringify(meta));
  const factors = fixedFactors(await loadOfficialRules(f.files, schedule, preview));
  assert.deepEqual(factors.slots, f.factor.slots);
  await writeFile(f.files.factor, JSON.stringify(factors));
  const rules = await verifyOfficialRules(f.files, schedule, preview);
  const opts = { rules, team: 'team6', completedDay: 1, phase: 'rehearsal' } as const;
  const entries = f.booked(f.demands[0]!).map(entry => ({ ...entry, contest: preview, team: opts.team,
    runId: 'rh-20261215-0000-team6', demandId: 'K000001', demandsHash: rules.demandSha256.slice(0, 16), scoring: false }));
  const observed = await f.assess(entries, opts);
  const control = await f.assess(f.booked(f.demands[0]!), { completedDay: 1 });
  assert.deepEqual(observed.slots, control.slots);
  await assert.rejects(f.assess(entries, { ...opts, phase: 'production' }), /対象チーム/);
  await assert.rejects(f.assess(entries, { ...opts, team: 'team1' }), /対象チーム/);
  await assert.rejects(f.assess(entries.map(row => ({ ...row, scoring: true })), opts), /固定台帳/);
});

test('正式コマンドは配信終了後に固定証跡を待ち、単一TSVを6→12→18→24行に更新する', async (t) => {
  const f = await fixture(t);
  const scheduleFile = path.join(f.root, 'schedule.json');
  const scheduleBytes = Buffer.from(JSON.stringify(schedule));
  await writeFile(scheduleFile, scheduleBytes);
  const configFile = path.join(f.root, 'score.json');
  const contestFile = path.join(f.root, 'contest.json');
  const ledgerDir = path.join(f.root, 'fixed');
  const scoreDir = path.join(f.root, 'score');
  await writeFile(contestFile, JSON.stringify({ contest, ledgerDir: 'fixed', controlDir: 'unused' }));
  await writeFile(configFile, JSON.stringify({
    teams: SALES_TEAMS, delivery: { config: contestFile, source: 'aws-snapshot', closeTimeoutMin: 0.05, ...f.files },
    judges: [],
    scoring: { salesMode: 'fixed-slots', weights: { 'sale-verdict': 20, sales: null, logs: 'reference', pii: 'reference',
      waste: 'reference', alarms: 'reference' } },
  }));
  const node = process.execPath;
  const cli = fileURLToPath(new URL('../score/score-all.ts', import.meta.url));
  const env = { ...process.env, SCORE_CONFIG: configFile, SCORE_SCHEDULE: scheduleFile,
    TP_SCORE_DIR: scoreDir, SCORE_POLL_MS: '25', SCORE_LOGIN_DIR: path.join(f.root, 'judge') };
  const call = (now: string, ...args: string[]) => spawnSync(node, [cli, ...args],
    { env: { ...env, SCORE_NOW: now }, encoding: 'utf8', timeout: 20_000 });
  const early = call(at(1, '02:59:59.999'), 'sales-report');
  assert.equal(early.status, 2, early.stderr);
  assert.equal(call(at(2, '02:59:59.999'), 'sales-report', '--completed-day', '2').status, 2);
  const factor = call(at(1), 'freeze-sales-factor');
  assert.equal(factor.status, 0, factor.stderr);
  assert.deepEqual(JSON.parse(factor.stdout), f.factor);
  const deployment = { imageDigest: 'sha256:' + 'a'.repeat(64),
    taskDefinitionArn: 'arn:aws:ecs:ap-northeast-1:481116707014:task-definition/sale-runner:17' };
  const base = { schemaVersion: 1, contest, bucket: 'fixture-private-results', owner: '481116707014',
    catalogSha256: f.rules.catalogSha256, factorSha256: f.rules.factorSha256, demandSha256: f.rules.demandSha256,
    manifestSha256: f.rules.manifestSha256, scheduleSourceSha256: sha256(scheduleBytes),
    demandVersion: 'fixture-demand', demandPlanVersion: 'fixture-manifest', factorVersion: 'fixture-factors', ...deployment };
  const pin = (key: string, hash: string, versionId: string) => ({ key, sha256: hash, versionId });
  const { mkdir, readdir } = await import('node:fs/promises');
  async function fixedSnapshot(day: Day) {
    await mkdir(ledgerDir, { recursive: true });
    const ledgers = [];
    const manifests = [];
    for (const team of SALES_TEAMS) {
      const baseRows = f.demands.filter((demand) => demand.kind === 'book' && demand.day <= day).flatMap((demand) => f.booked(demand));
      if (day === 4) {
        if (team === saleTeam) baseRows.push(f.row(f.cancel, 'sent', { targetDemandId: id(1) }),
          f.row(f.cancel, 'cancelled', { at: at(4, '00:00:03.000'), targetDemandId: id(1), reservation: 'R-' + id(1) }));
        else baseRows.push(f.row(f.cancel, 'rejected', { status: 409, targetDemandId: id(1) }));
      }
      const endpoint = 'cognito:fixture' + team;
      const raw = text(baseRows.map((row) => ({ ...row, team, apiId: endpoint, runId: row.runId.replace(saleTeam, team) })));
      const ledgerSha256 = sha256(raw);
      const nights = f.rules.windows.slice(0, day).map(({ night }, i) => {
        const runId = run(i + 1, team);
        const prefix = 'production/' + contest + '/runs/' + runId + '/';
        return { date: night, runId, manifest: pin(prefix + 'manifest.json', 'b'.repeat(64), 'fixture-runs-' + i),
          ledger: pin(prefix + 'ledger.jsonl', ledgerSha256, 'fixture-ledger-' + i),
          deliveryEvents: pin(prefix + 'delivery-events.jsonl.gz', 'c'.repeat(64), 'fixture-events-' + i), ...deployment };
      });
      if (day === 4) for (const [i, night] of nights.entries()) {
        const bytes = Buffer.from(JSON.stringify({
          ...base, runtimeContract: 'travel-pulse-production-v1', mode: 'production', phase: 'production', scoring: true,
          readOnly: false, status: 'succeeded', exitCode: 0, team, apiId: endpoint, runId: night.runId,
          accountId: base.owner, region: 'ap-northeast-1', demandPlanSha256: base.manifestSha256,
          cutoffAt: doneAt((i + 1) as Day), runStartedAt: at(i + 1), runEndedAt: doneAt((i + 1) as Day),
          afterCutoffSendCount: 0, artifactUploadFailures: [], ledgerRoundTripVerified: true,
          ledgerStats: { planned: f.demands.filter(d => d.day === i + 1).length, undispatched: 0 },
          deliveryAudit: { complete: true, requests: 9 }, dispatch: { k6: { targetHttpRequests: 9 } },
          artifacts: { 'delivery-events.jsonl.gz': night.deliveryEvents }, ledger: night.ledger,
        }));
        night.manifest.sha256 = sha256(bytes);
        await writeFile(path.join(ledgerDir, night.runId + '.manifest.json'), bytes);
      }
      const final = nights.at(-1)!;
      manifests.push(...nights.map((night) => ({ team, apiId: endpoint, ...night.manifest,
        ...(night === final && { ledger: final.ledger }) })));
      ledgers.push({ team, apiId: endpoint, sha256: ledgerSha256, manifest: final.manifest, ledger: final.ledger, nights });
      await writeFile(path.join(ledgerDir, contest + '-' + team + '.jsonl'), raw);
    }
    const index = Buffer.from(JSON.stringify({ ...base, manifests }));
    const proof = { ...base, source: 'aws-snapshot', snapshotIndexSha256: sha256(index),
      finalNight: dayText(day), finalCutoffAt: at(day, '03:00:00.000'), ledgers };
    await writeFile(path.join(ledgerDir, 'production-snapshot-index.json'), index);
    await writeFile(path.join(ledgerDir, 'production-import.json'), JSON.stringify(proof));
  }
  const doneAt = (day: Day) => at(day, '03:00:00.000');
  const child = spawn(node, [cli, 'sales-report', '--wait'], {
    env: { ...env, SCORE_NOW: doneAt(1) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => stdout += data);
  child.stderr.on('data', (data) => stderr += data);
  const done = new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  const directory = path.join(scoreDir, 'sales-report');
  const file = path.join(directory, SALES_RESULT_FILENAME);
  await setTimeout(750);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  await fixedSnapshot(1);
  assert.equal(await done, 0, stdout + stderr);
  assert.equal(JSON.parse(stdout).completedDay, 1);
  const first = await readFile(file, 'utf8');
  assert.equal(first.split('\r\n').length, 8);
  assert.equal(first.split('\r\n')[1]!.split('\t')[2], '10000');
  for (const day of [2, 3, 4] as const) {
    await fixedSnapshot(day);
    const result = call(doneAt(day), 'sales-report');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).completedDay, day);
    assert.equal((await readFile(file, 'utf8')).split('\r\n').length, day * SALES_TEAMS.length + 2);
  }
  const report = await readFile(file, 'utf8');
  assert.deepEqual(report.split('\r\n')[1]!.split('\t'), ['team1', '1日目', '0', '0', '0.000000', '0.000000', '0.000000']);
  assert.deepEqual(await readdir(directory), [SALES_RESULT_FILENAME]);
  assert.ok(!(await readdir(scoreDir)).includes('FINAL-CONFIRMED'));
  // T19–T23、T26。実際の confirm コマンドで台帳を再集計し、5組確定と全組確定の印を区別する。
  const snapshot = await verifySnapshots(contest, ledgerDir, f.files.demands, schedule, SALES_TEAMS,
    { ...f.rules, scheduleSourceSha256: base.scheduleSourceSha256 });
  const runId = '20261218-0300';
  const location = path.join(scoreDir, runId);
  await mkdir(location);
  const tableFile = path.join(location, 'table.json');
  const cells = [];
  for (const [team, source] of snapshot.ledgers) {
    const result = await assessSales({ team, apiId: source.apiId, ledgerSha256: source.sha256,
      file: path.join(ledgerDir, contest + '-' + team + '.jsonl'), rules: f.rules,
      snapshotIndexSha256: snapshot.indexSha256, ...deployment });
    const row = { team, evidence: ['snapshot-index-sha256:' + snapshot.indexSha256, 'source-ledger-sha256:' + source.sha256],
      attempts: 1, at: doneAt(4) };
    cells.push({ ...row, item: 'sales', status: 'VALUE', fixedSales: encodeScore(addScores(result.normalScore, result.saleScore)) },
      { ...row, item: 'sale-verdict', status: team === 'team6' ? 'PASS' : 'FAIL' },
      ...['logs','pii','waste','alarms'].map(item => ({ ...row, item, value: 1, status: 'VALUE' })));
  }
  const full = { runId, rehearsal: false, teams: SALES_TEAMS, cells };
  const pending = { ...full, interrupted: { teams: ['team6'] }, cells: cells.filter(c => c.team !== 'team6') };
  const approval = { approved: true, approvalId: 'fixture-approval', configSha256: sha256(await readFile(configFile)),
    snapshotIndexSha256: snapshot.indexSha256, scheduleSourceSha256: base.scheduleSourceSha256,
    manifestSha256: f.rules.manifestSha256, catalogSha256: f.rules.catalogSha256, factorSha256: f.rules.factorSha256,
    contestEnd: schedule.contestEnd, phase: 'production', commonEvidenceVerified: true, commonCleanupPending: false,
    deliveryFairnessStatus: 'PASS' };
  const evidenceRefs = (await readdir(ledgerDir)).filter(f => /-team[1-5]\.manifest\.json$/.test(f));
  const isolation = { status: 'PASS', reason: '参考だけの取得失敗。中央監視と全参加組の配信を確認', evidenceRefs,
    tableSha256: sha256(Buffer.from(JSON.stringify(pending))), proofSha256: sha256(await readFile(snapshot.proofFile)) };
  const isolated = { ...approval, referenceFailureIsolation: isolation };
  const approvalFile = path.join(f.root, 'approval.json');
  const confirm = async (table: object, submitted: object) => {
    await writeFile(tableFile, JSON.stringify(table));
    await writeFile(approvalFile, JSON.stringify(submitted));
    return call(doneAt(4), 'confirm', runId, '--by', '試験', '--approval', approvalFile);
  };
  assert.equal((await confirm(pending, approval)).status, 2);
  assert.equal((await confirm(pending, { ...isolated, fixture: true })).status, 2);
  assert.equal((await confirm({ ...full, validationMode: 'fixture' }, approval)).status, 2);
  assert.equal((await confirm(pending, { ...isolated, deliveryFairnessStatus: 'UNKNOWN' })).status, 2);
  assert.equal((await confirm(pending, { ...isolated, commonCleanupPending: true })).status, 2);
  assert.equal((await confirm(pending, { ...isolated, commonEvidenceVerified: false })).status, 2);
  assert.equal((await confirm(pending, { ...isolated, referenceFailureIsolation: { ...isolation, evidenceRefs: [] } })).status, 2);
  assert.equal((await confirm(pending, { ...isolated, referenceFailureIsolation: { ...isolation, status: 'UNKNOWN' } })).status, 2);
  assert.equal((await confirm({ ...pending, cells: pending.cells.slice(1) }, isolated)).status, 2);
  assert.equal((await confirm({ ...pending, cells: [...pending.cells, pending.cells[0]] }, isolated)).status, 2);
  const manifestFile = path.join(ledgerDir, evidenceRefs[0]!);
  const original = await readFile(manifestFile);
  await writeFile(manifestFile, Buffer.concat([original, Buffer.from(' ')]));
  assert.match((await confirm(pending, isolated)).stderr, /SHA-256 不一致/);
  await writeFile(manifestFile, original);
  const noTeam6 = path.join(ledgerDir, contest + '-team6.jsonl');
  const referenceBytes = await readFile(noTeam6);
  await writeFile(noTeam6, 'unavailable');
  assert.equal(call(doneAt(4), 'verify-snapshots').status, 2);
  const participantsOnly = call(doneAt(4), 'verify-snapshots', '--ranking-only');
  assert.equal(participantsOnly.status, 0, participantsOnly.stderr);
  assert.deepEqual(JSON.parse(participantsOnly.stdout).teams, SALES_TEAMS.slice(0, 5));
  const partial = call(doneAt(4), 'sales-report');
  assert.equal(partial.status, 3, partial.stderr);
  assert.deepEqual(Object.values(JSON.parse(partial.stdout).status), [...Array(5).fill('VERIFIED'), 'UNKNOWN']);
  assert.equal(await readFile(file, 'utf8'), report, '確定済みの売上は再取得失敗時も維持');
  env.TP_SCORE_DIR = path.join(f.root, 'fresh');
  assert.equal(call(doneAt(4), 'sales-report').status, 3);
  const incompleteFile = path.join(env.TP_SCORE_DIR, 'sales-report', SALES_RESULT_FILENAME);
  env.TP_SCORE_DIR = scoreDir;
  assert.match((await readFile(incompleteFile, 'utf8')).split('\r\n').at(-2)!, /^team6\t4日目\t\t\t\t\t$/);
  assert.ok(!(await readdir(scoreDir)).includes('OFFICIAL_RANKING_CONFIRMED'));
  const result = await confirm(pending, isolated);
  assert.equal(result.status, 0, result.stderr);
  const ranked = JSON.parse(await readFile(tableFile, 'utf8'));
  assert.equal(ranked.ranking[5].rankLabel, '参考記録・競技対象外／判定不能');
  assert.equal(ranked.ranking[5].displayRank, null);
  assert.equal(ranked.totals.team6.value, null);
  assert.equal(ranked.confirmation.referenceResult, 'REFERENCE_RESULT_PENDING');
  assert.equal(ranked.confirmation.cleanupAllowed, false);
  assert.equal(sha256(await readFile(path.join(location, 'before-confirm-' + isolation.tableSha256 + '.json'))), isolation.tableSha256);
  assert.ok(!(await readdir(scoreDir)).includes('FINAL-CONFIRMED'));
  assert.ok((await readdir(scoreDir)).includes('OFFICIAL_RANKING_CONFIRMED'));
  await writeFile(noTeam6, referenceBytes);
  assert.equal(call(doneAt(4), 'sales-report').status, 0);
  assert.equal((await confirm(full, { ...approval, deliveryFairnessStatus: 'FAIL' })).status, 2);
  const accepted = await confirm(full, approval);
  assert.equal(accepted.status, 0, accepted.stderr);
  const confirmed = JSON.parse(await readFile(tableFile, 'utf8'));
  assert.equal(confirmed.ranking[5].rankLabel, '6位（参考記録・競技対象外）');
  assert.ok(confirmed.ranking[5].total > confirmed.ranking[0].total);
  assert.deepEqual(confirmed.ranking.slice(0,5), ranked.ranking.slice(0,5));
  assert.equal(confirmed.confirmation.referenceResult, 'REFERENCE_RESULT_CONFIRMED');
  assert.ok(!(await readdir(scoreDir)).includes('FINAL-CONFIRMED'), '全6組の採点後も全証跡の保全確認まで解除しない');
  const evidencePreservation = { ...isolation, reason: '全組の原本と証跡を保全',
    tableSha256: sha256(Buffer.from(JSON.stringify(full))), evidenceRefs: (await readdir(ledgerDir)).filter(f => f.endsWith('.manifest.json')) };
  const preserved = await confirm(full, { ...approval, evidencePreservation });
  assert.equal(preserved.status, 0, preserved.stderr);
  assert.ok((await readdir(scoreDir)).includes('FINAL-CONFIRMED'));
  const estimate = await readFile(f.files.factor, 'utf8');
  await writeFile(f.files.factor, estimate + '\n');
  const mismatch = call(doneAt(4), 'sales-report', '--wait');
  assert.equal(mismatch.status, 3, mismatch.stderr);
  assert.deepEqual(Object.values(JSON.parse(mismatch.stdout).status), Array(SALES_TEAMS.length).fill('UNKNOWN'));
  assert.equal(await readFile(file, 'utf8'), report, '固定係数または台帳の読取失敗で確定済みの数値を消さない');
});

test('予行の別日程・固定係数・索引・台帳・予約証跡を通して初日売上を検証する', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tp-rehearsal-pins-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(temp, { recursive: true }); });
  const contest = 'rehearsal-20261213-0900';
  const f = await makeRehearsalSales(path.join(temp, contest));
  const evaluation = loadSchedule(f.schedule);
  const rules = await verifyOfficialRules(f.files, evaluation, contest);
  const release = { ...rules, scheduleSourceSha256: sha256(await readFile(SCHEDULE_FILE)),
    evaluationScheduleSha256: sha256(await readFile(f.schedule)) };
  const snapshot = await verifySnapshots(contest, f.ledgerDir, f.files.demands, evaluation,
    ['team6'], release, 1, 'rehearsal');
  assert.equal(snapshot.complete, false);
  const receipt = snapshot.ledgers.get('team6')!;
  const assessed = await assessSales({ team: 'team6', apiId: receipt.apiId,
    ledgerSha256: receipt.sha256, snapshotIndexSha256: snapshot.indexSha256, ...snapshot.deployment,
    file: path.join(f.ledgerDir, contest + '-team6.jsonl'), rules, phase: 'rehearsal', completedDay: 1 });
  assert.equal(assessed.status, 'VERIFIED');
  assert.equal(assessed.normalRevenue, 10000n);
  assert.deepEqual(assessed.normalScore, { numerator: 100n, denominator: 23n });
  await assert.rejects(verifySnapshots(contest, f.ledgerDir, f.files.demands, evaluation,
    ['team6'], release, 1, 'production'), /対象チーム/);
});

test('T24 12/14 00:00 全組予行は6組と1組単位で第1夜に限定し、正式台帳として扱わない', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tp-six-test-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(temp, { recursive: true }); });
  const contest = 'rehearsal-20261214-0000';
  const base = path.join(temp, 'ops', '.out', 'rehearsal', contest);
  const f = await makeRehearsalSales(base);
  const evaluation = loadSchedule(f.schedule);
  const rules = await verifyOfficialRules(f.files, evaluation, contest);
  const release = { ...rules, scheduleSourceSha256: sha256(await readFile(SCHEDULE_FILE)),
    evaluationScheduleSha256: sha256(await readFile(f.schedule)) };
  const full = await verifySnapshots(contest, f.ledgerDir, f.files.demands, evaluation,
    SALES_TEAMS, release, 1, 'rehearsal');
  assert.equal(full.complete, false);
  assert.equal(full.ledgers.size, 6);
  for (const team of SALES_TEAMS) {
    const single = await verifySnapshots(contest, f.ledgerDir, f.files.demands, evaluation,
      [team], release, 1, 'rehearsal');
    const receipt = single.ledgers.get(team)!;
    const result = await assessSales({ team, apiId: receipt.apiId, ledgerSha256: receipt.sha256,
      snapshotIndexSha256: single.indexSha256, ...single.deployment,
      file: path.join(f.ledgerDir, contest + '-' + team + '.jsonl'), rules, phase: 'rehearsal', completedDay: 1 });
    assert.equal(result.status, 'VERIFIED');
    assert.equal(result.normalRevenue, 10000n);
  }
  await assert.rejects(verifySnapshots(contest, f.ledgerDir, f.files.demands, evaluation,
    SALES_TEAMS, release, 1, 'production'), /対象チーム/);
  await assert.rejects(verifySnapshots(contest, f.ledgerDir, f.files.demands, evaluation,
    SALES_TEAMS, release, 2, 'rehearsal'), /対象チーム/);

  // 本物の予行ディレクトリに触れず、実際のCLIに専用ディレクトリと日付の整合を検査させる。
  const { copyFile, mkdir, readdir } = await import('node:fs/promises');
  const modules = await readdir(new URL('../score/', import.meta.url));
  for (const file of ['contest/schedule.json', 'contest/team-roster.mjs', 'contest/contest-lib.ts',
    'watch/src/schedule.ts', 'watch/src/waste.ts', ...modules.filter(name => name.endsWith('.ts')).map(name => 'score/' + name)]) {
    const dest = path.join(temp, 'ops', file);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(new URL('../' + file, import.meta.url), dest);
  }
  const config = path.join(base, 'inputs', 'score-all.json');
  await writeFile(config, JSON.stringify({ delivery: { source: 'aws-snapshot', config: f.config, ...f.files },
    scoring: { salesMode: 'fixed-slots' }, judges: [] }));
  const env: NodeJS.ProcessEnv = { ...process.env, SCORE_CONFIG: config, SCORE_NOW: '2026-12-14T03:01:00+09:00' };
  delete env.TP_SCORE_DIR;
  const execute = (...args: string[]) => spawnSync(process.execPath, [path.join(temp, 'ops/score/score-all.ts'), ...args],
    { env, encoding: 'utf8', timeout: 20000 });
  const check = execute('verify-snapshots', '--rehearsal', f.schedule);
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(JSON.parse(check.stdout).teams, SALES_TEAMS);
  const report = execute('sales-report', '--completed-day', '1', '--rehearsal', f.schedule);
  assert.equal(report.status, 0, report.stderr);
  assert.equal((await readFile(path.join(base, 'reports/score/sales-report', SALES_RESULT_FILENAME), 'utf8')).split('\r\n').length, 8);
  assert.equal(execute('sales-report').status, 2);
  for (const day of ['0', '2']) assert.equal(execute('sales-report', '--completed-day', day, '--rehearsal', f.schedule).status, 2);
  assert.deepEqual(await readdir(path.join(temp, 'ops/.out')), ['rehearsal']);
});
