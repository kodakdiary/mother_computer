import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../score/aws-snapshot.ts';
import { fixedFactors, loadOfficialRules, SALES_SLOTS, type OfficialDemand } from '../score/official-sales.ts';
import { SCHEDULE_FILE } from '../score/schedule.ts';

// 模擬試験専用。実機の証跡としては使わない。書き込みは呼出元が用意した新しい場所だけ。
export async function makeRehearsalSales(root: string) {
  const contest = path.basename(root);
  const match = /^rehearsal-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(contest);
  if (!match) throw new Error('試験用の大会 ID が必要です');
  const [,year,month,day,h,m] = match;
  const start = Date.parse(year + '-' + month + '-' + day + 'T' + h + ':' + m + ':00+09:00');
  const iso = (d: number, offset: number) => new Date(start + (d - 1) * 86400000 + offset).toISOString();
  const jst = (d: number, offset: number) => iso(d, offset + 9 * 3600000);
  const from = jst(1, 0).slice(11,16), to = jst(1, 10800000).slice(11,16);
  if (from >= to) throw new Error('日をまたぐ試験枠は使用できません');
  const official = await readFile(SCHEDULE_FILE);
  const sched = { window: { from, to }, nights: [1,2,3,4].map(d => jst(d, 0).slice(0,10)),
    contestEnd: iso(4, 10800000), teamRoster: JSON.parse(official.toString('utf8')).teamRoster,
    deliveryWindowStatus: 'confirmed' as const, delivery: { source: 'aws-snapshot' as const } };
  const inputs = path.join(root, 'inputs');
  const ledgerDir = path.join(root, 'snapshots');
  const config = path.join(inputs, 'contest.json');
  const schedule = path.join(inputs, 'schedule.json');
  const files = { demands: path.join(inputs, 'demands.jsonl'), catalog: path.join(inputs, 'catalog.json'),
    officialDemands: path.join(inputs, 'manifest.json'), factor: path.join(inputs, 'factor.json') };
  await mkdir(inputs, { recursive: true });
  await mkdir(ledgerDir);
  const put = async (file: string, text: string) => {
    await writeFile(file, text, { flag: 'wx' });
    return sha256(Buffer.from(text));
  };
  const evaluationScheduleSha256 = await put(schedule, JSON.stringify(sched));
  await put(config, JSON.stringify({ contest, ledgerDir, controlDir: path.join(root, 'control'),
    phase: 'rehearsal', scoringEnabled: true, scoring: false }));
  const catalogSha256 = await put(files.catalog, JSON.stringify({ fixture: true, contest }));
  const demands: OfficialDemand[] = SALES_SLOTS.map(({day, revenueKind}, i) => ({
    demandId: 'K00000' + (i + 1), day, kind: 'book', revenueKind, hotel: 'H', room: 'R', roomTypeName: 'Room',
    checkIn: '2027-01-10', nights: 1, guests: 1, scoringPriceYen: '10000', expectedChargeYen: '10000',
    requestMode: revenueKind === 'normal' ? 'normal-booking' : day === 3 ? 'public-sale-booking' : 'scoring-sale-booking',
    ...(revenueKind === 'sale' && { scoringCampaignCode: 'DEMO' }), inventoryPool: 'room-' + i,
    scheduledOffsetMs: 1000, notBefore: iso(day, 0), notAfter: iso(day, 10800000),
  }));
  const demandSha256 = await put(files.demands, demands.map(d => JSON.stringify({ id: d.demandId, kind: d.kind,
    hotel: d.hotel, room: d.room, checkIn: d.checkIn, nights: d.nights, guests: d.guests, notBefore: iso(d.day,1000),
    notAfter: d.notAfter, ...(d.requestMode === 'public-sale-booking' && { campaignCode: d.scoringCampaignCode }) }) + '\n').join(''));
  const manifestSha256 = await put(files.officialDemands, JSON.stringify({
    schemaVersion: 1, contest, catalogSha256, demandSha256, officialDemands: demands,
  }));
  const factors = fixedFactors(await loadOfficialRules(files, sched, contest));
  const factorSha256 = await put(files.factor, JSON.stringify(factors));
  const teams = contest === 'rehearsal-20261214-0000' ? [1,2,3,4,5,6] : [6];
  const ledgers = [];
  const manifests = [];
  const date = sched.nights[0]!;
  const deployment = { imageDigest: 'sha256:' + 'e'.repeat(64),
    taskDefinitionArn: 'arn:aws:ecs:ap-northeast-1:481116707014:task-definition/fixture:5' };
  for (const number of teams) {
    const team = 'team' + number, apiId = 'cognito:fixture' + number;
    const runId = 'rh-' + contest.slice('rehearsal-'.length) + '-' + team;
    const entry = { contest, team, apiId, runId, scoring: false, demandsHash: demandSha256.slice(0,16),
      demandId: demands[0]!.demandId, kind: 'book', sentAt: iso(1,1000) };
    const rows = [{ ...entry, at: iso(1,1000), outcome: 'sent' },
      { ...entry, at: iso(1,2000), outcome: 'confirmed', reservation: 'R1', bookingProof: {
        reservationId: 'R1', status: 'confirmed', committedAt: iso(1,2000), observedAt: iso(1,2100), hotelCode: 'H',
        roomTypeName: 'Room', requestedRoomTypeName: 'Room', checkIn: '2027-01-10', checkOut: '2027-01-11',
        nights: 1, guests: 1, chargeYen: '10000', campaignCode: null, source: 'response' } }];
    const hash = await put(path.join(ledgerDir, contest + '-' + team + '.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join(''));
    const pin = (name: string, digest: string) => ({ key: 'rehearsal-transactions/' + contest + '/runs/' + runId + '/' + name,
      versionId: 'fixture-' + name, sha256: digest });
    const ledger = pin('ledger.jsonl', hash), manifest = pin('manifest.json', 'a'.repeat(64));
    manifests.push({ team, apiId, ...manifest, ledger });
    ledgers.push({ team, apiId, manifest, ledger,
      sha256: hash, nights: [{ date, runId, manifest, ...deployment, deliveryEvents: pin('delivery-events.jsonl.gz', 'b'.repeat(64)) }] });
  }
  const bound = { schemaVersion: 1, owner: '481116707014', bucket: 'fixture-private-results', ...deployment, contest,
    demandSha256, catalogSha256, manifestSha256, factorSha256, scheduleSourceSha256: sha256(official),
    evaluationScheduleSha256, scoring: false, scoringEnabled: true, phase: 'rehearsal',
    startAt: jst(1, 0).slice(0,19) + '+09:00', endAt: jst(1, 10800000).slice(0,19) + '+09:00',
    demandVersion: 'fixture-demand', demandPlanVersion: 'fixture-manifest', factorVersion: 'fixture-factor' };
  const snapshotIndexSha256 = await put(path.join(ledgerDir, 'production-snapshot-index.json'), JSON.stringify({
    ...bound, manifests }));
  await put(path.join(ledgerDir, 'production-import.json'), JSON.stringify({ ...bound, snapshotIndexSha256,
    source: 'aws-snapshot', finalNight: date, finalCutoffAt: iso(1,10800000), ledgers }));
  return { config, schedule, ledgerDir, files };
}
