import { constants, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { loadSchedule, spans, type Schedule } from './schedule.ts';
import { roster } from '../contest/team-roster.mjs';

const digestPattern = /^[a-f0-9]{64}$/i;
const objectVersion = /^\S{1,1024}$/;
const centralAccount = '481116707014';
const apiPattern = /^cognito:[a-z0-9]+$/;
export type DeliveryPhase = 'production' | 'rehearsal';
type DeliveryFlags = { fixture?: boolean; validationMode?: string; officialResultEligible?: boolean; mode?: string; phase?: DeliveryPhase; scoring?: boolean; scoringEnabled?: boolean; startAt?: string; endAt?: string };

// 正本の全組予行だけを拡張する。過去の単独予行は引き続き参考組に限定する。
const canonical = loadSchedule();
export function isFullRehearsal(contest: string) {
  const r = canonical.rehearsal;
  return !!r && r.enabled === true && r.scoringEnabled === true && r.officialResultEligible === false &&
    r.loadProfileSource === 'first-production-night' && !canonical.nights.includes(r.date) &&
    r.window?.from === canonical.window.from && r.window.to === canonical.window.to &&
    contest === 'rehearsal-' + r.date.replaceAll('-', '') + '-' + r.window.from.replace(':', '');
}

export function deliveryScope(contest: string, phase: DeliveryPhase, teams: readonly string[],
  first: { start: number; end: number } | undefined, completedDay: number) {
  const rehearsal = phase === 'rehearsal';
  const eligible: readonly string[] = rehearsal && !isFullRehearsal(contest) ? roster.referenceTeams : roster.executionTeams;
  const start = first && new Date(first.start + 9 * 3600_000).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  if (!teams.length || new Set(teams).size !== teams.length || teams.some(team => !eligible.includes(team)) ||
      (rehearsal ? (!first || first.end - first.start !== 3 * 3600_000 || completedDay !== 1 ||
        contest !== 'rehearsal-' + start) : (phase !== 'production' || /^rehearsal-/i.test(contest)))) {
    throw new Error('実行対象チーム・大会 ID・予行の時刻が一致しません');
  }
  return {
    rehearsal, eligible,
    directory: (rehearsal ? 'rehearsal-transactions/' : 'production/') + contest + '/runs/',
    runId: (team: string, night: string) =>
      (rehearsal ? 'rh-' + start : 'prod-' + night.replaceAll('-', '')) + '-' + team,
  };
}

interface ObjectPin { key: string; versionId: string; sha256: string }
interface Night extends ObjectPin {
  team: string;
  apiId: string;
  ledger?: ObjectPin;
}
interface LedgerReceipt {
  team: string;
  apiId: string;
  sha256: string;
  ledger: ObjectPin;
  manifest: ObjectPin;
  nights: Array<{ date: string; runId: string; manifest: ObjectPin; imageDigest?: string;
    taskDefinitionArn?: string; deliveryEvents?: ObjectPin }>;
}
export interface ReleaseInputs {
  manifestSha256: string;
  catalogSha256: string;
  factorSha256: string;
  scheduleSourceSha256: string;
  evaluationScheduleSha256?: string;
}
type DeploymentBinding = { imageDigest: string; taskDefinitionArn: string };
type FixedRelease = ReleaseInputs & DeploymentBinding & { demandVersion: string; demandPlanVersion: string; factorVersion: string };
const releaseVersions = ['demandVersion', 'demandPlanVersion', 'factorVersion'] as const;
const requiredRelease = ['manifestSha256', 'catalogSha256', 'factorSha256', 'scheduleSourceSha256'] as const;

interface SnapshotReceipt extends Partial<FixedRelease>, DeliveryFlags {
  schemaVersion: number;
  source: string;
  contest: string;
  demandSha256: string;
  finalNight: string;
  finalCutoffAt: string;
  bucket: string;
  owner: string;
  snapshotIndexSha256: string;
  ledgers: LedgerReceipt[];
}
interface SnapshotIndex extends Partial<FixedRelease>, DeliveryFlags {
  schemaVersion: number;
  contest: string;
  demandSha256: string;
  bucket: string;
  owner: string;
  manifests: Night[];
}

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export async function fileSha256(name: string, end?: number) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(name, { end })) hash.update(chunk);
  return hash.digest('hex');
}

const regularFile = (file: string) => lstatSync(file).isFile();

function matchesPin(actual: ObjectPin | undefined, expected: ObjectPin | undefined, key: string) {
  return !!actual && !!expected && expected.key === key && actual.key === key &&
    typeof expected.versionId === 'string' && objectVersion.test(expected.versionId) && expected.versionId !== 'null' &&
    actual.versionId === expected.versionId && typeof expected.sha256 === 'string' &&
    digestPattern.test(expected.sha256) && typeof actual.sha256 === 'string' &&
    actual.sha256.toLowerCase() === expected.sha256.toLowerCase();
}

export async function verifySnapshots(
  contest: string, ledgerDir: string, demandsFile: string, schedule: Schedule, teams: readonly string[],
  release?: ReleaseInputs, completedDay = 4, phase: DeliveryPhase = 'production',
) {
  if (!Number.isInteger(completedDay) || completedDay < 1 || completedDay > 4 || (completedDay < 4 && !release)) {
    throw new Error('評価日は1〜4を指定してください。途中日の集計には正式入力の固定情報が必要です');
  }
  const proofFile = path.join(ledgerDir, 'production-import.json');
  const indexFile = path.join(ledgerDir, 'production-snapshot-index.json');
  if (!regularFile(proofFile) || !regularFile(indexFile)) throw new Error('固定台帳の証跡と承認用索引が必要です');
  const proof = JSON.parse(readFileSync(proofFile, 'utf8')) as SnapshotReceipt;
  const indexBytes = readFileSync(indexFile);
  const index = JSON.parse(indexBytes.toString('utf8')) as SnapshotIndex;
  const indexSha256 = sha256(indexBytes);
  const allRounds = spans(schedule);
  const scope = deliveryScope(contest, phase, teams, allRounds[0], completedDay);
  const canonicalRounds = scope.rehearsal ? allRounds.slice(0, 1) : allRounds;
  const flagsMatch = (record: DeliveryFlags) => scope.rehearsal
    ? record.phase === phase && record.scoringEnabled === true && record.scoring === false && record.officialResultEligible !== true
    : record.fixture !== true && record.validationMode !== 'fixture' && record.mode !== 'fleet-rehearsal' &&
      record.officialResultEligible !== false && (record.phase === undefined || record.phase === phase) &&
      (record.scoring === undefined || record.scoring === true) &&
      (record.scoringEnabled === undefined || record.scoringEnabled === true);
  const rounds = canonicalRounds.slice(0, completedDay);
  const last = rounds.at(-1)!;
  if (!teams.length || new Set(teams).size !== teams.length ||
      !/^[A-Za-z0-9-]{1,40}$/.test(contest) ||
      !(allRounds.length === 4 || (scope.rehearsal && allRounds.length === 1)) ||
      new Set(allRounds.map((round) => round.night)).size !== allRounds.length ||
      !flagsMatch(index) || !flagsMatch(proof) ||
      index.schemaVersion !== 1 || index.contest !== contest || index.owner !== centralAccount ||
      !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(index.bucket) ||
      !digestPattern.test(index.demandSha256) || !Array.isArray(index.manifests) ||
      proof.schemaVersion !== 1 || proof.source !== 'aws-snapshot' || proof.contest !== contest ||
      proof.owner !== index.owner || proof.bucket !== index.bucket || proof.snapshotIndexSha256 !== indexSha256 ||
      proof.demandSha256 !== index.demandSha256.toLowerCase() || proof.finalNight !== last.night ||
      Date.parse(proof.finalCutoffAt) !== last.end || !Array.isArray(proof.ledgers) ||
      await fileSha256(demandsFile) !== index.demandSha256.toLowerCase()) {
    throw new Error('大会・運営 AWS アカウント・正本日程と評価日までの締切・固定された需要 SHA-256 と一致しません');
  }

  let deployment: DeploymentBinding | undefined;
  if (scope.rehearsal && (!release?.evaluationScheduleSha256 || !digestPattern.test(release.evaluationScheduleSha256) ||
      index.evaluationScheduleSha256 !== release.evaluationScheduleSha256 ||
      proof.evaluationScheduleSha256 !== release.evaluationScheduleSha256 ||
      index.startAt !== proof.startAt || index.endAt !== proof.endAt ||
      Date.parse(index.startAt ?? '') !== last.start || Date.parse(index.endAt ?? '') !== last.end)) {
    throw new Error('予行の評価日程・実機の開始終了時刻が一致しません');
  }
  if (release) {
    if (requiredRelease.some((key) => !digestPattern.test(release[key]) || index[key] !== release[key] || proof[key] !== release[key]) ||
        typeof index.imageDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(index.imageDigest) ||
        index.imageDigest !== proof.imageDigest || typeof index.taskDefinitionArn !== 'string' ||
        !new RegExp('^arn:aws:ecs:ap-northeast-1:' + centralAccount + ':task-definition/[A-Za-z0-9_-]+:[1-9][0-9]*$').test(index.taskDefinitionArn) ||
        index.taskDefinitionArn !== proof.taskDefinitionArn ||
        releaseVersions.some((key) => typeof index[key] !== 'string' || !objectVersion.test(index[key]) ||
          index[key] === 'null' || index[key] !== proof[key])) {
      throw new Error('固定台帳の運営カタログ・係数・日程・イメージまたはタスク定義と一致しません');
    }
    deployment = { imageDigest: index.imageDigest, taskDefinitionArn: index.taskDefinitionArn };
  }
  // 部分確認のときも索引全体で他環境の混入・同じ台帳の二重掲載を見落とさない。
  if (proof.ledgers.some(row => !scope.eligible.includes(row?.team)) ||
      index.manifests.some(row => !scope.eligible.includes(row?.team)) ||
      new Set(proof.ledgers.map(row => row.team)).size !== proof.ledgers.length ||
      new Set(proof.ledgers.map(row => row.apiId)).size !== proof.ledgers.length ||
      new Set(index.manifests.map(row => row.key)).size !== index.manifests.length) {
    throw new Error('固定証跡に対象外のチーム・重複した台帳・API・マニフェストがあります');
  }
  const seenApi = new Set<string>();
  const ledgers = new Map<string, LedgerReceipt>();
  for (const team of teams) {
    const imports = proof.ledgers.filter((entry) => entry?.team === team);
    const pins = index.manifests.filter((entry) => entry?.team === team);
    const canonicalKeys = new Set(canonicalRounds.map(({ night }) => scope.directory + scope.runId(team, night) + '/manifest.json'));
    const pinsByKey = new Map(pins.map(pin => [pin.key, pin]));
    const imported = imports[0];
    if (imports.length !== 1 || !imported || !apiPattern.test(imported.apiId) || seenApi.has(imported.apiId) ||
        pins.length !== pinsByKey.size || pins.some(pin => !canonicalKeys.has(pin.key) || pin.apiId !== imported.apiId) ||
        !Array.isArray(imported.nights) || imported.nights.length !== rounds.length) {
      throw new Error(team + ' の API または選択した評価日までの固定証跡が一致しません');
    }
    seenApi.add(imported.apiId);
    for (const { night } of rounds) {
      const runId = scope.runId(team, night);
      const prefix = scope.directory + runId;
      const manifestKey = prefix + '/manifest.json';
      const expected = pinsByKey.get(manifestKey);
      const observed = imported.nights.filter((entry) => entry?.date === night);
      if (observed.length !== 1 || observed[0]?.runId !== runId || expected?.apiId !== imported.apiId ||
          !matchesPin(observed[0]?.manifest, expected, manifestKey)) {
        throw new Error(team + ' の ' + night + ' の固定マニフェストと一致しません');
      }
      if (deployment && (observed[0]?.imageDigest !== deployment.imageDigest ||
          observed[0]?.taskDefinitionArn !== deployment.taskDefinitionArn ||
          !matchesPin(observed[0]?.deliveryEvents, observed[0]?.deliveryEvents, prefix + '/delivery-events.jsonl.gz'))) {
        throw new Error(team + ' の ' + night + ' の実行イメージ・タスク定義または全件監査証跡が一致しません');
      }
      if (night === last.night && (!matchesPin(imported.manifest, expected, manifestKey) ||
          !matchesPin(imported.ledger, expected?.ledger, prefix + '/ledger.jsonl') ||
          imported.sha256 !== imported.ledger?.sha256.toLowerCase())) {
        throw new Error(team + ' の最終台帳の固定版と一致しません');
      }
    }
    const file = path.join(ledgerDir, contest + '-' + team + '.jsonl');
    if (!regularFile(file) || await fileSha256(file) !== imported.sha256) {
      throw new Error(team + ' の固定台帳の SHA-256 が一致しません');
    }
    ledgers.set(team, imported);
  }
  return { indexSha256, bucket: proof.bucket, demandSha256: proof.demandSha256, ledgers, proofFile, deployment, phase,
    complete: !scope.rehearsal && completedDay === 4 && ledgers.size === roster.executionTeams.length };
}

/** 照合による追記と冪等キーを、S3 の固定原本と別の永続作業台帳に保持する。 */
export async function prepareReconciliation(
  configPath: string, contest: string, ledgerDir: string, team: string, snapshot: Awaited<ReturnType<typeof verifySnapshots>>,
) {
  const pin = snapshot.ledgers.get(team)!;
  const parent = path.join(path.dirname(ledgerDir), snapshot.phase === 'rehearsal' ? '.rehearsal-close' : '.production-close', contest);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const directory = path.join(parent, team + '-' + pin.sha256);
  const ledgerName = contest + '-' + team + '.jsonl';
  const bindingName = 'source.json';
  const configName = 'contest.json';
  const original = path.join(ledgerDir, ledgerName);
  const working = path.join(directory, ledgerName);
  const originalSize = lstatSync(original).size;
  const sourceConfig = readFileSync(configPath);
  const workingConfig = JSON.stringify({ ...JSON.parse(sourceConfig.toString('utf8')), ledgerDir: '.', controlDir: 'ctl' });
  const binding = JSON.stringify({ contest, team, apiId: pin.apiId, digest: pin.sha256,
    demand: snapshot.demandSha256, configSha256: sha256(sourceConfig) });
  if (!existsSync(directory)) {
    const temporary = mkdtempSync(path.join(parent, '.prepare-'));
    try {
      const staged = path.join(temporary, ledgerName);
      copyFileSync(original, staged, constants.COPYFILE_EXCL);
      if (await fileSha256(staged) !== pin.sha256) throw new Error('コピーした台帳の SHA-256 が一致しません');
      writeFileSync(path.join(temporary, configName), workingConfig, { flag: 'wx', mode: 0o600 });
      writeFileSync(path.join(temporary, bindingName), binding, { flag: 'wx', mode: 0o600 });
      try {
        renameSync(temporary, directory);
      } catch (error) {
        if (!existsSync(directory)) throw error;
      }
    } finally {
      if (existsSync(temporary)) {
        for (const name of [ledgerName, configName, bindingName]) {
          const file = path.join(temporary, name);
          if (existsSync(file)) unlinkSync(file);
        }
        rmdirSync(temporary);
      }
    }
  }
  if (readFileSync(path.join(directory, bindingName), 'utf8') !== binding ||
      readFileSync(path.join(directory, configName), 'utf8') !== workingConfig ||
      !originalSize || !regularFile(working) || await fileSha256(working, originalSize - 1) !== pin.sha256) {
    throw new Error('照合作業の元台帳が固定版と違います');
  }
  return {
    directory, config: path.join(directory, configName), ledger: working,
    objectRef: 's3://' + snapshot.bucket + '/' + pin.ledger.key + ' (VersionId ' + pin.ledger.versionId + ')',
    sourceSha256: pin.sha256,
  };
}
