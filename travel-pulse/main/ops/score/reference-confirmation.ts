import { readFileSync } from 'node:fs';
import path from 'node:path';
import { roster } from '../contest/team-roster.mjs';
import { sha256, type verifySnapshots } from './aws-snapshot.ts';
import type { OfficialRules } from './official-sales.ts';

type Status = 'PASS' | 'FAIL' | 'UNKNOWN';
interface EvidenceReview {
  status: Status;
  reason: string;
  tableSha256: string;
  proofSha256: string;
  evidenceRefs: string[];
}

export interface CommonAssessment {
  phase?: string;
  fixture?: boolean;
  validationMode?: string;
  commonEvidenceVerified?: boolean;
  commonCleanupPending?: boolean;
  deliveryFairnessStatus?: Status;
  referenceFailureIsolation?: EvidenceReview;
  evidencePreservation?: EvidenceReview;
}

// 既存の採点承認に運営が記載した共通監視・公平性の判断と、取得済みの一次証跡を併用する。
// 参考組の失敗だけから、他組や共通配信基盤の正常性を推定しない。
export function verifyCommonAssessment(approval: CommonAssessment, table: Buffer,
  snapshot: Awaited<ReturnType<typeof verifySnapshots>>, rules: OfficialRules) {
  if (snapshot.phase !== 'production' || approval.phase !== 'production' || approval.fixture === true ||
      approval.validationMode === 'fixture' || approval.commonEvidenceVerified !== true ||
      approval.deliveryFairnessStatus !== 'PASS' || approval.commonCleanupPending !== false) {
    throw new Error('本番の共通証跡・公平性・後片付けが未確認です');
  }
  const isolation = approval.referenceFailureIsolation;
  if (isolation === undefined && !snapshot.complete) throw new Error('参考組の証跡がなく、単独障害と判定できません');
  if (isolation !== undefined && approval.evidencePreservation !== undefined) throw new Error('参考組保留中は全証跡を保全済みにできません');
  const review = isolation === undefined ? approval.evidencePreservation : isolation;
  if (review === undefined) return;
  const teams = isolation === undefined ? roster.executionTeams : roster.rankingTeams;
  const proofBytes = readFileSync(snapshot.proofFile);
  if (!review || review.status !== 'PASS' || typeof review.reason !== 'string' || !review.reason.trim() ||
      review.tableSha256 !== sha256(table) || review.proofSha256 !== sha256(proofBytes) ||
      !Array.isArray(review.evidenceRefs) || review.evidenceRefs.length !== teams.length * rules.windows.length ||
      new Set(review.evidenceRefs).size !== review.evidenceRefs.length || rules.windows.length !== 4) {
    throw new Error('判断理由・採点表・取得証明・4夜の配信記録が一致しません');
  }
  const proof = JSON.parse(proofBytes.toString('utf8'));
  const planned = new Map<string, number>();
  for (const team of teams) {
    const ledger = snapshot.ledgers.get(team);
    if (!ledger || ledger.nights.length !== rules.windows.length) throw new Error(team + ' の証跡不足');
    for (const night of ledger.nights) {
      const window = rules.windows.find(day => day.night === night.date)!;
      const name = night.runId + '.manifest.json';
      if (!review.evidenceRefs.includes(name)) throw new Error(name + ' の指定不足');
      const bytes = readFileSync(path.join(path.dirname(snapshot.proofFile), name));
      if (sha256(bytes) !== night.manifest.sha256.toLowerCase()) throw new Error(name + ' の SHA-256 不一致');
      const m = JSON.parse(bytes.toString('utf8'));
      const events = m.artifacts?.['delivery-events.jsonl.gz'];
      const start = Date.parse(m.runStartedAt);
      const count = m.ledgerStats?.planned;
      const matches = (pin: { key: string; versionId: string; sha256: string } | undefined, record: typeof events) =>
        pin && pin.key === record?.key && pin.versionId === record.versionId && pin.sha256 === record.sha256;
      if (m.schemaVersion !== 1 || m.runtimeContract !== 'travel-pulse-production-v1' || m.mode !== 'production' ||
          (m.phase !== undefined && m.phase !== 'production') || m.scoring !== true || m.readOnly !== false ||
          m.scoringEnabled === false || m.fixture === true || m.validationMode === 'fixture' ||
          m.status !== 'succeeded' || m.exitCode !== 0 || m.team !== team || m.runId !== night.runId ||
          m.contest !== rules.contest || m.apiId !== ledger.apiId || m.accountId !== proof.owner || m.region !== 'ap-northeast-1' ||
          m.demandSha256 !== snapshot.demandSha256 || m.demandPlanSha256 !== rules.manifestSha256 ||
          ['manifestSha256', 'catalogSha256', 'factorSha256', 'scheduleSourceSha256', 'imageDigest',
            'taskDefinitionArn', 'demandVersion', 'demandPlanVersion', 'factorVersion'].some(k => m[k] !== proof[k]) ||
          !window || Date.parse(m.cutoffAt) !== window.end || !(start >= window.start && start < window.end && Date.parse(m.runEndedAt) >= start) ||
          m.afterCutoffSendCount !== 0 || !Array.isArray(m.artifactUploadFailures) || m.artifactUploadFailures.length ||
          m.ledgerRoundTripVerified !== true || !Number.isSafeInteger(count) || count <= 0 || m.ledgerStats.undispatched !== 0 ||
          (planned.has(night.date) && planned.get(night.date) !== count) || !matches(night.deliveryEvents, events) ||
          (night.date === proof.finalNight && !matches(ledger.ledger, m.ledger)) ||
          m.deliveryAudit?.complete !== true || !Number.isSafeInteger(m.deliveryAudit.requests) || m.deliveryAudit.requests <= 0 ||
          m.deliveryAudit.requests !== m.dispatch?.k6?.targetHttpRequests) {
        throw new Error(name + ' の配信・需要・監査が不一致です');
      }
      planned.set(night.date, count);
    }
  }
}
