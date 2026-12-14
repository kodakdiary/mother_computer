import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { sha256, verifySnapshots } from '../score/aws-snapshot.ts';
import { roster } from '../contest/team-roster.mjs';

const contest = 'snapshot-prefix-fixture';
const account = '481116707014';
const bucket = 'operations-fixture-bucket';
const teams = roster.executionTeams;
const dates = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'];
const schedule = { window: { from: '00:00', to: '03:00' }, nights: dates };
const release = { manifestSha256: 'a'.repeat(64), catalogSha256: 'b'.repeat(64),
  factorSha256: 'c'.repeat(64), scheduleSourceSha256: 'd'.repeat(64) };
const versions = { demandVersion: 'demand-v1', demandPlanVersion: 'plan-v1', factorVersion: 'factor-v1' };
const deployment = { imageDigest: 'sha256:' + 'e'.repeat(64),
  taskDefinitionArn: 'arn:aws:ecs:ap-northeast-1:' + account + ':task-definition/runner:5' };

async function fixture(t: TestContext, completedDay: number, rehearsal = false) {
  const contestId = rehearsal ? 'rehearsal-20261215-0000' : contest;
  const flags = rehearsal ? { scoring: false, scoringEnabled: true, phase: 'rehearsal',
    startAt: '2026-12-15T00:00:00+09:00', endAt: '2026-12-15T03:00:00+09:00',
    evaluationScheduleSha256: sha256(Buffer.from(JSON.stringify(schedule))) } : {};
  const scope = rehearsal ? roster.referenceTeams : teams;
  const root = await mkdtemp(path.join(tmpdir(), 'tp-sample-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const demandsFile = path.join(root, 'demands.jsonl');
  const demandBytes = Buffer.from('{"id":"' + (rehearsal ? 'K' : 'D') + '000001","kind":"book"}\n');
  const demandSha256 = sha256(demandBytes);
  await writeFile(demandsFile, demandBytes);
  const endDate = dates[completedDay - 1];
  const ref = (key: string, versionId: string, value: Uint8Array) => ({ key, versionId, sha256: sha256(value) });
  const snapshots = scope.map(team => {
    const apiId = 'cognito:sample' + team;
    const bindings = dates.slice(0, rehearsal ? 1 : 4).map((date, i) => {
      const runId = rehearsal ? 'rh-20261215-0000-' + team : 'prod-' + date.replaceAll('-', '') + '-' + team;
      const prefix = (rehearsal ? 'rehearsal-transactions/' : 'production/') + contestId + '/runs/' + runId;
      const body = Buffer.from(JSON.stringify({ runId, version: i + 1 }) + '\n');
      const ledger = ref(prefix + '/ledger.jsonl', 'ledger-' + runId, body);
      const manifest = ref(prefix + '/manifest.json', 'manifest-' + runId, Buffer.from(runId));
      const deliveryEvents = ref(prefix + '/delivery-events.jsonl.gz', 'audit-' + runId, Buffer.from('events ' + runId));
      return { body, date, runId, ledger, manifest, deliveryEvents };
    });
    const last = bindings[completedDay - 1];
    const pins = bindings.map(({ manifest, ledger }) => ({ team, apiId, ...manifest, ledger }));
    const receipt = { team, apiId, sha256: last.ledger.sha256, ledger: last.ledger, manifest: last.manifest,
      nights: bindings.slice(0, completedDay).map(({ date, runId, manifest, deliveryEvents }) =>
        ({ date, runId, manifest, ...deployment, deliveryEvents })) };
    return { team, body: last.body, pins, receipt };
  });
  await Promise.all(snapshots.map(({ team, body }) => writeFile(path.join(root, contestId + '-' + team + '.jsonl'), body)));
  const index = { schemaVersion: 1, contest: contestId, ...flags, demandSha256, owner: account, bucket, ...release, ...versions, ...deployment,
    manifests: snapshots.flatMap(({ pins }) => pins) };
  const proof = { schemaVersion: 1, source: 'aws-snapshot', contest: contestId, ...flags, demandSha256, owner: account, bucket, ...release,
    ...versions, ...deployment, snapshotIndexSha256: '', finalNight: endDate, finalCutoffAt: endDate + 'T03:00:00+09:00',
    ledgers: snapshots.map(({ receipt }) => receipt) };
  async function writeProof() {
    const bytes = Buffer.from(JSON.stringify(index));
    proof.snapshotIndexSha256 = sha256(bytes);
    await Promise.all([writeFile(path.join(root, 'production-snapshot-index.json'), bytes),
      writeFile(path.join(root, 'production-import.json'), JSON.stringify(proof))]);
  }
  await writeProof();
  return { index, proof, writeProof, verify: (day?: number, boundRelease = release, selected: readonly string[] = scope,
    phase: 'production' | 'rehearsal' = rehearsal ? 'rehearsal' : 'production') =>
    verifySnapshots(contestId, root, demandsFile, schedule, selected,
      { ...boundRelease, evaluationScheduleSha256: flags.evaluationScheduleSha256 }, day, phase) };
}

test('評価終了日までの6チーム固定台帳を確認し、既定の確認は最終日を使う', async t => {
  for (const day of [1, 2, 3, 4]) {
    const f = await fixture(t, day);
    const verified = await f.verify(day);
    assert.equal(verified.ledgers.size, 6);
    assert.equal(verified.complete, day === 4);
    for (const team of teams) {
      const ledger = verified.ledgers.get(team)!;
      assert.deepEqual(ledger.nights.map(({ date }) => date), dates.slice(0, day));
      assert.ok(ledger.ledger.key.includes(dates[day - 1].replaceAll('-', '') + '-' + team));
    }
    if (day === 4) await assert.doesNotReject(f.verify());
    else await assert.rejects(f.verify(), /評価日までの締切/);
  }
});

test('参考チームを含む全件確認と部分取込を区別し、未登録・重複・不足を拒否', async t => {
  const f = await fixture(t, 4);
  assert.equal((await f.verify(4, release, ['team6'])).complete, false);
  await assert.rejects(f.verify(4, release, ['team7']), /対象チーム/);
  const sixth = f.proof.ledgers.pop()!;
  await f.writeProof();
  await assert.rejects(f.verify(), /team6/);
  assert.equal((await f.verify(4, release, ['team1'])).complete, false);
  f.proof.ledgers.push(sixth, sixth);
  await f.writeProof();
  await assert.rejects(f.verify(), /重複/);
  f.proof.ledgers.pop();
  sixth.apiId = f.proof.ledgers[0].apiId;
  await f.writeProof();
  await assert.rejects(f.verify(), /重複/);
});

test('予行採点は参考環境の専用台帳のみ。同じ係数・固定版の検証を通し、正式確定には使えない', async t => {
  const f = await fixture(t, 1, true);
  const proof = await f.verify(1);
  assert.equal(proof.complete, false);
  assert.equal(proof.ledgers.size, 1);
  assert.equal(proof.ledgers.get('team6')!.nights[0]!.runId, 'rh-20261215-0000-team6');
  await assert.rejects(f.verify(1, release, ['team1']), /対象チーム/);
  await assert.rejects(f.verify(1, release, ['team6'], 'production'), /対象チーム/);
  await assert.rejects(f.verify(1, { ...release, factorSha256: 'f'.repeat(64) }), /係数/);
  f.index.evaluationScheduleSha256 = '9'.repeat(64);
  await f.writeProof();
  await assert.rejects(f.verify(1), /評価日程/);
  f.index.evaluationScheduleSha256 = f.proof.evaluationScheduleSha256;
  f.proof.ledgers[0].ledger.key = 'production/contest2026/runs/prod-20261215-team6/ledger.jsonl';
  await f.writeProof();
  await assert.rejects(f.verify(1), /最終台帳/);
});

test('選択した評価日の締切・各チーム・開始からの連続したマニフェスト・固定版を確認する', async t => {
  const f = await fixture(t, 2);
  const [first, second] = f.proof.ledgers;
  const night1 = first.nights[0];
  first.nights[0] = { ...first.nights[1] };
  await f.writeProof();
  await assert.rejects(f.verify(2), /固定マニフェスト/);
  first.nights[0] = night1;

  f.proof.finalCutoffAt = dates[2] + 'T03:00:00+09:00';
  await f.writeProof();
  await assert.rejects(f.verify(2), /評価日までの締切/);
  f.proof.finalCutoffAt = dates[1] + 'T03:00:00+09:00';

  const ledger = first.ledger;
  first.ledger = { ...ledger, versionId: 'different-version' };
  await f.writeProof();
  await assert.rejects(f.verify(2), /最終台帳の固定版/);
  first.ledger = ledger;

  f.proof.ledgers.splice(1, 1);
  await f.writeProof();
  await assert.rejects(f.verify(2), /team2.*評価日までの固定証跡/);
  f.proof.ledgers.splice(1, 0, second);

  f.index.catalogSha256 = '1'.repeat(64);
  await f.writeProof();
  await assert.rejects(f.verify(2), /固定台帳の運営カタログ/);
  await assert.rejects(f.verify(0), /評価日は1〜4/);
});
