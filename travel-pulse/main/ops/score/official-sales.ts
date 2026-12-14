import { appendFileSync, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { lstat, mkdtemp, readFile, realpath, rm, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spans, type Schedule } from './schedule.ts';
import { deliveryScope, isFullRehearsal, fileSha256, sha256, type DeliveryPhase } from './aws-snapshot.ts';

export const SALES_SLOTS = [
  { day: 1, revenueKind: 'normal', points: 5 },
  { day: 2, revenueKind: 'normal', points: 5 },
  { day: 3, revenueKind: 'normal', points: 5 },
  { day: 4, revenueKind: 'normal', points: 5 },
  { day: 3, revenueKind: 'sale', points: 10 },
  { day: 4, revenueKind: 'sale', points: 10 },
] as const;
export const SALES_NOMINAL_MAX = 40;
export type RevenueKind = 'normal' | 'sale';
export type Day = 1 | 2 | 3 | 4;
type Key = string;
const keyOf = (day: number, kind: RevenueKind): Key => day + ':' + kind;
const slots = new Map(SALES_SLOTS.map((item) => [keyOf(item.day, item.revenueKind), item]));
export const SALES_THEORETICAL_MAX = { numerator: 800n, denominator: 23n };
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

export interface Fraction { numerator: bigint; denominator: bigint }
export interface FixedScore { numerator: string; denominator: string }
export function reduce(numerator: bigint, denominator: bigint): Fraction {
  if (denominator <= 0n || numerator < 0n) throw new Error('得点の分母または分子が不正です');
  let a = numerator;
  let b = denominator;
  while (b !== 0n) [a, b] = [b, a % b];
  return { numerator: numerator / a, denominator: denominator / a };
}
export const zeroScore = (): Fraction => ({ numerator: 0n, denominator: 1n });
export function addScores(a: Fraction, b: Fraction) {
  return reduce(a.numerator * b.denominator + b.numerator * a.denominator, a.denominator * b.denominator);
}
export function formatScore(value: Fraction, decimals = 6): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12 || value.numerator < 0n || value.denominator <= 0n) {
    throw new Error('得点の表示形式が不正です');
  }
  const scale = 10n ** BigInt(decimals);
  const rounded = (2n * value.numerator * scale + value.denominator) / (2n * value.denominator);
  const integer = (rounded / scale).toString();
  return decimals ? integer + '.' + (rounded % scale).toString().padStart(decimals, '0') : integer;
}
export const encodeScore = (score: Fraction): FixedScore => ({
  numerator: score.numerator.toString(), denominator: score.denominator.toString(),
});
export const decodeScore = (score: FixedScore): Fraction => reduce(parseYen(score.numerator), parseYen(score.denominator));

export function parseYen(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) throw new Error('整数円または得点係数の形式が不正です');
  return BigInt(value);
}
export function scoreSlot(day: number, revenueKind: RevenueKind, revenue: bigint, ceiling: bigint) {
  const slot = slots.get(keyOf(day, revenueKind));
  if (!slot) throw new Error('無効な売上評価枠です');
  if (ceiling <= 0n || revenue < 0n || revenue > ceiling) throw new Error('売上または理論最大売上が不正です');
  const factor = reduce(BigInt(slot.points) * 20n, ceiling * 23n);
  return { ...slot, revenue, ceiling, factor, score: reduce(revenue * factor.numerator, factor.denominator) };
}

export interface OfficialDemand {
  demandId: string;
  day: Day;
  kind: 'book' | 'cancel';
  revenueKind: RevenueKind;
  hotel: string;
  room: string;
  roomTypeName: string;
  checkIn: string;
  nights: number;
  guests: number;
  scoringPriceYen: string;
  expectedChargeYen: string;
  scoringCampaignCode?: string;
  requestMode: 'normal-booking' | 'public-sale-booking' | 'scoring-sale-booking' | 'cancellation';
  inventoryPool: string;
  targetDemandId?: string;
  scheduledOffsetMs: number;
  stage?: string;
  stageEndOffsetMs?: number;
  notBefore: string;
  notAfter: string;
}
export interface OfficialRules {
  contest: string;
  demandSha256: string;
  manifestSha256: string;
  catalogSha256: string;
  factorSha256: string;
  byId: ReadonlyMap<string, OfficialDemand>;
  ceilings: ReadonlyMap<Key, bigint>;
  windows: ReturnType<typeof spans>;
}
export interface OfficialPaths { demands: string; officialDemands: string; catalog: string; factor: string }
interface FactorSlot {
  day: number;
  revenueKind: RevenueKind;
  theoreticalRevenueYen: string;
  factorNumerator: string;
  factorDenominator: string;
}
const isoMs = (s: unknown): number => typeof s === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(s) ? Date.parse(s) : NaN;
const text = (s: unknown): s is string => typeof s === 'string' && s.length > 0;
const shaPattern = /^[a-f0-9]{64}$/;

async function readJsonLines(file: string, consume: (record: unknown, line: number, original: string) => void) {
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let tail = '';
  let line = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    const lines = (tail + decoder.decode(chunk, { stream: true })).split('\n');
    tail = lines.pop()!;
    for (const text of lines) {
      line++;
      try {
        if (!text.trim()) throw new Error('空行');
        consume(JSON.parse(text), line, text);
      } catch (error) {
        throw new Error('JSONL ' + line + ' 行目: ' + (error as Error).message);
      }
    }
  }
  if (tail + decoder.decode()) throw new Error('JSONL の最後が改行で終了していません');
  return hash.digest('hex');
}

function validation(windows: OfficialRules['windows'], rehearsal: boolean, byId: ReadonlyMap<string, OfficialDemand>) {
  const idPattern = rehearsal ? /^K[0-9]{6,}$/ : /^D[0-9]{6,}$/;
  const ceilings = new Map([...slots.keys()].map((key) => [key, 0n]));
  const cancellations: OfficialDemand[] = [];
  const add = (demand: OfficialDemand) => {
    if (!demand || !idPattern.test(demand.demandId) || byId.has(demand.demandId) ||
        (demand.kind !== 'book' && demand.kind !== 'cancel') ||
        !text(demand.hotel) || !text(demand.room) || !text(demand.roomTypeName) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(demand.checkIn) || !Number.isFinite(Date.parse(demand.checkIn)) ||
        !positive(demand.nights) || !positive(demand.guests) || !text(demand.inventoryPool)) throw new Error('正式需要の属性または ID が不正です');
    const bed = keyOf(demand.day, demand.revenueKind);
    const window = windows[demand.day - 1];
    const start = isoMs(demand.notBefore);
    const end = isoMs(demand.notAfter);
    if (!window || !(start >= window.start && end <= window.end && start < end) ||
        !Number.isSafeInteger(demand.scheduledOffsetMs) || demand.scheduledOffsetMs < 0 ||
        !(start + demand.scheduledOffsetMs < end)) {
      throw new Error('正式需要の予定時刻が配信枠に入りません: ' + demand.demandId);
    }
    const price = parseYen(demand.scoringPriceYen);
    const charge = parseYen(demand.expectedChargeYen);
    if (demand.kind === 'book') {
      const mode = demand.revenueKind === 'normal' ? 'normal-booking'
        : demand.day === 3 ? 'public-sale-booking' : 'scoring-sale-booking';
      if (!slots.has(bed) || price <= 0n || charge <= 0n || demand.requestMode !== mode ||
          (demand.revenueKind === 'sale' && !text(demand.scoringCampaignCode)) || demand.targetDemandId !== undefined) {
        throw new Error('正式予約の価格または通常・セール区分が不正です: ' + demand.demandId);
      }
      ceilings.set(bed, ceilings.get(bed)! + price);
    } else if (demand.requestMode !== 'cancellation' || price !== 0n || charge !== 0n || !idPattern.test(demand.targetDemandId ?? '')) {
      throw new Error('正式取消の設定が不正です: ' + demand.demandId);
    }
    if (demand.kind === 'cancel') cancellations.push(demand);
  };
  const finish = () => {
    const targets = new Set<string>();
    for (const demand of cancellations) {
      const target = byId.get(demand.targetDemandId!);
      if (!target || target.kind !== 'book' || demand.day < target.day || targets.has(target.demandId) ||
          demand.revenueKind !== target.revenueKind || demand.hotel !== target.hotel || demand.room !== target.room ||
          demand.checkIn !== target.checkIn || demand.nights !== target.nights || demand.guests !== target.guests) {
        throw new Error('正式取消の参照先が一致しません: ' + demand.demandId);
      }
      targets.add(target.demandId);
    }
    return ceilings;
  };
  return { add, finish };
}

function requireMatchingRow(data: unknown, meta?: OfficialDemand) {
  const row = data as { id: string; kind: string; target?: string; hotel?: string; room?: string;
    checkIn?: string; guests?: number; nights?: number; campaignCode?: string; notBefore?: string; notAfter?: string };
  if (!meta || !row || row.id !== meta.demandId || row.kind !== meta.kind || row.target !== meta.targetDemandId ||
      (meta.kind === 'book' && (row.hotel !== meta.hotel || row.room !== meta.room || row.checkIn !== meta.checkIn ||
        row.guests !== meta.guests || row.nights !== meta.nights ||
        row.campaignCode !== (meta.requestMode === 'public-sale-booking' ? meta.scoringCampaignCode : undefined))) ||
      isoMs(row.notBefore) !== isoMs(meta.notBefore) + meta.scheduledOffsetMs ||
      isoMs(row.notAfter) !== isoMs(meta.notAfter)) {
    throw new Error('送信用の正式需要が運営マニフェストと一致しません');
  }
}

// v2 の需要 ID は全4日を通じた連番。文字列を共有し、行ごとの Map・日時・商品情報の複製を避ける。
// ランダムな台帳照会は O(1)。全件の原文や JSON オブジェクトを保持しない。
const attributes = [
  'day', 'kind', 'revenueKind', 'hotel', 'room', 'roomTypeName', 'checkIn', 'nights', 'guests',
  'scoringPriceYen', 'expectedChargeYen', 'scoringCampaignCode', 'requestMode', 'inventoryPool',
  'targetDemandId', 'notBefore', 'notAfter', 'stage', 'stageEndOffsetMs',
] as const;
const stride = attributes.length + 1;
const blockSize = 8192;
const pad = (n: number, width = 2) => String(n).padStart(width, '0');

class DemandIndex implements ReadonlyMap<string, OfficialDemand> {
  readonly prefix: string;
  readonly blocks: Uint32Array[] = [];
  readonly symbols = new Map<unknown, number>();
  readonly strings: unknown[] = [];
  readonly cancels: OfficialDemand[] = [];
  size = 0;
  constructor(prefix: string) { this.prefix = prefix; }
  append(d: OfficialDemand) {
    const i = this.size;
    if (d.demandId !== this.prefix + pad(i + 1, 6)) throw new Error('需要 ID の連番が不正です');
    if (i % blockSize === 0) this.blocks.push(new Uint32Array(blockSize * stride));
    const data = this.blocks.at(-1)!;
    let pos = (i % blockSize) * stride;
    data[pos++] = d.scheduledOffsetMs;
    for (const key of attributes) {
      const v = d[key];
      let index = this.symbols.get(v);
      if (index === undefined) {
        index = this.strings.length;
        this.symbols.set(v, index);
        this.strings.push(v);
      }
      data[pos++] = index;
    }
    if (d.kind === 'cancel') this.cancels.push(d);
    this.size++;
  }
  index(key: string) {
    if (typeof key !== 'string' || key[0] !== this.prefix) return -1;
    const number = Number(key.slice(1));
    return positive(number) && number <= this.size && this.prefix + pad(number, 6) === key ? number - 1 : -1;
  }
  has(key: string) { return this.index(key) >= 0; }
  get(key: string) {
    const i = this.index(key);
    if (i < 0) return undefined;
    const data = this.blocks[Math.floor(i / blockSize)]!;
    let p = (i % blockSize) * stride;
    const row: Record<string, unknown> = { demandId: key, scheduledOffsetMs: data[p++] };
    for (const field of attributes) {
      const value = this.strings[data[p++]!];
      if (value !== undefined) row[field] = value;
    }
    return row as unknown as OfficialDemand;
  }
  *keys(): MapIterator<string> {
    for (let i = 1; i <= this.size; ++i) yield this.prefix + pad(i, 6);
  }
  *values(): MapIterator<OfficialDemand> { for (const key of this.keys()) yield this.get(key)!; }
  *entries(): MapIterator<[string, OfficialDemand]> { for (const key of this.keys()) yield [key, this.get(key)!]; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn: (value: OfficialDemand, key: string, map: ReadonlyMap<string, OfficialDemand>) => void, that?: unknown) {
    for (const [k, v] of this) fn.call(that, v, k, this);
  }
}
interface Piece { path: string; bytes: number; sha256: string; bucket?: string; key?: string; versionId?: string }
interface Part {
  day: Day; stage: string; part: number; count: number; firstIndex: number;
  demand: Piece; metadata: Piece;
}
interface ShardRoot {
  scoring: boolean; count: number; loadProfileVersion: number; demandSha256: string; metadataSha256: string;
  demandsHash: string; shardStartMs: number; shards: Part[]; shardIndexSha256: string;
  shardLimits: { rows: number; bytes: number }; shardBucket?: string; shardPrefix?: string;
  nightlyPeaks: number[]; theoreticalRevenueYen: Record<string, string>; validationMode: string;
}

function requireShard(ok: boolean, detail: string) {
  if (!ok) throw new Error('分割した正式需要の検証失敗 ' + detail);
}
async function pieceLines(dir: string, part: Piece, path: string, count: number, hash: ReturnType<typeof createHash>, root: ShardRoot) {
  requireShard(part?.path === path && positive(part.bytes) && part.bytes <= root.shardLimits.bytes &&
    shaPattern.test(part.sha256), 'パス・サイズ・ハッシュ');
  if (root.shardBucket !== undefined || root.shardPrefix !== undefined) {
    requireShard(text(root.shardBucket) && text(root.shardPrefix) && root.shardPrefix.endsWith('/') &&
      part.bucket === root.shardBucket && part.key === root.shardPrefix + path &&
      text(part.versionId) && part.versionId !== 'null', '固定版');
  } else requireShard(part.bucket === undefined && part.key === undefined && part.versionId === undefined, '固定版の混在');
  const file = join(dir, path);
  const st = await lstat(file);
  requireShard(st.isFile() && st.size === part.bytes && (await realpath(file)) === file, 'ファイル');
  const bytes = await readFile(file);
  requireShard(bytes.length === part.bytes && sha256(bytes) === part.sha256 && bytes.at(-1) === 10, 'SHA-256・末尾改行');
  hash.update(bytes);
  const lines = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).split('\n');
  lines.pop();
  requireShard(lines.length === count, '行数');
  return lines;
}

// loadProfileVersion=1 の契約。採点パッケージは運営の生成ツールに依存せず検算する。
const activeStages = [
  [900, 2, 'normal'], [900, 10, 'busy'], [900, 5, 'recovery-1'], [1200, 25, 'wave-1'],
  [900, 10, 'recovery-2'], [1200, 50, 'wave-2'], [900, 20, 'recovery-3'],
  [1200, 100, 'wave-3'], [900, 40, 'recovery-4'], [900, 200, 'maximum'],
] as const;

// 生成元が固定したステージ順と件数、各行の両方を照合する。読み込みは各シャードの1対だけ。
async function loadShards(raw: ShardRoot, files: Omit<OfficialPaths, 'factor'>, windows: OfficialRules['windows'], rehearsal: boolean) {
  requireShard(!Object.hasOwn(raw, 'officialDemands') && raw.loadProfileVersion === 1 &&
    raw.scoring === !rehearsal && positive(raw.count) && Array.isArray(raw.shards) && raw.shards.length > 0 &&
    Array.isArray(raw.nightlyPeaks) && raw.nightlyPeaks.length === 4 && raw.nightlyPeaks.every(positive) &&
    raw.shardStartMs === windows[0].start && raw.demandsHash === raw.demandSha256.slice(0, 16) &&
    shaPattern.test(raw.metadataSha256) && shaPattern.test(raw.shardIndexSha256) &&
    positive(raw.shardLimits?.rows) && raw.shardLimits.rows <= 10_000 &&
    positive(raw.shardLimits?.bytes) && raw.shardLimits.bytes <= 8 * 1024 * 1024, 'ルートの形式');
  const dir = await realpath(dirname(files.officialDemands));
  const byId = new DemandIndex(rehearsal ? 'K' : 'D');
  const { add, finish } = validation(windows, rehearsal, byId);
  const sendHash = createHash('sha256'), metaHash = createHash('sha256'), idxHash = createHash('sha256');
  const stages = raw.nightlyPeaks.flatMap((peak, night) => {
    let end = 300_000;
    return activeStages.map(([duration, weight, stage], i) => {
      const start = end;
      end += duration * 1_000;
      const slots = duration * weight * peak;
      requireShard(positive(slots), 'ステージ件数');
      return { day: night + 1, stage, stageNumber: i + 2, start, end, count: Math.floor(slots / 200) };
    });
  });
  let stageNo = 0, partNo = 0, inStage = 0;
  for (const s of raw.shards) {
    const stage = stages[stageNo]!;
    requireShard(!!stage && s?.firstIndex === byId.size && positive(s.count) && s.count <= raw.shardLimits.rows &&
      stage.day === s.day && stage.stage === s.stage && inStage + s.count <= stage.count && s.part === ++partNo,
    'シャードの順序・件数');
    const path = 'day-' + pad(s.day) + '/stage-' + pad(stage.stageNumber) + '-part-' + pad(s.part, 4) + '.jsonl';
    const rows = await pieceLines(dir, s.demand, path, s.count, sendHash, raw);
    const metas = await pieceLines(dir, s.metadata, 'official-demand-metadata/' + path, s.count, metaHash, raw);
    idxHash.update(JSON.stringify([s.day, s.stage, s.part, s.firstIndex, s.count,
      ...[s.demand, s.metadata].map(r => [r.path, r.bytes, r.sha256, r.bucket, r.key, r.versionId])]) + '\n');
    const window = windows[s.day - 1]!;
    for (let i = 0; i < s.count; i++) {
      const meta = JSON.parse(metas[i]!) as OfficialDemand;
      const offset = stage.start + Math.floor(inStage * (stage.end - stage.start) / stage.count);
      requireShard(meta.day === s.day && meta.stage === s.stage && meta.stageEndOffsetMs === stage.end &&
        isoMs(meta.notBefore) === window.start && isoMs(meta.notAfter) === window.end &&
        window.end - window.start === 10_800_000 && meta.scheduledOffsetMs === offset,
      '日付と配信時刻');
      inStage++;
      if (meta.kind === 'cancel') requireShard(byId.has(meta.targetDemandId!), '対象予約の順序');
      requireMatchingRow(JSON.parse(rows[i]!), meta);
      add(meta);
      byId.append(meta);
    }
    if (inStage === stage.count) { stageNo++; inStage = 0; partNo = 0; }
  }
  requireShard(stageNo === stages.length && byId.size === raw.count &&
    sendHash.digest('hex') === raw.demandSha256 && metaHash.digest('hex') === raw.metadataSha256 &&
    idxHash.digest('hex') === raw.shardIndexSha256 && await fileSha256(files.demands) === raw.demandSha256,
  '全体 SHA-256・順序・件数');
  const ceilings = finish();
  for (const [key, amount] of ceilings) {
    requireShard(raw.theoreticalRevenueYen?.[key] === amount.toString(), '理論最大売上');
  }
  return { byId, ceilings };
}


export async function loadOfficialRules(files: Omit<OfficialPaths, 'factor'>, schedule: Schedule, contest: string) {
  const [manifestBytes, catalogSha256] = await Promise.all([readFile(files.officialDemands), fileSha256(files.catalog)]);
  const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(manifestBytes));
  const windows = spans(schedule);
  const rehearsal = /^rehearsal-\d{8}-\d{4}$/.test(contest);
  if (![1, 2].includes(raw?.schemaVersion) || raw.contest !== contest || catalogSha256 !== raw.catalogSha256 ||
      !shaPattern.test(raw.demandSha256 ?? '')) throw new Error('正式需要カタログと運営マニフェストの SHA-256 が一致しません');
  if (windows.length !== 4) throw new Error('正式需要と4夜の日程が必要です');
  if (!rehearsal && (raw.phase === 'rehearsal' || raw.mode === 'fleet-rehearsal' || raw.scoring === false ||
      raw.officialResultEligible === false || raw.fixture === true || (contest === 'contest2026' &&
        (raw.validationMode === 'fixture' || (raw.schemaVersion === 2 && raw.validationMode !== 'production'))))) {
    throw new Error('本番の固定需要には実環境での検証が必要です');
  }
  if (raw.schemaVersion === 2 && isFullRehearsal(contest) &&
      (raw.phase !== 'rehearsal' || raw.mode !== 'fleet-rehearsal' || raw.scoringEnabled !== true ||
       raw.officialResultEligible !== false || Date.parse(raw.startAt) !== windows[0]!.start || Date.parse(raw.endAt) !== windows[0]!.end)) {
    throw new Error('全組予行の対象・採点区分・第1夜が一致しません');
  }
  const base = { contest, manifestSha256: sha256(manifestBytes), catalogSha256, windows };
  if (raw.schemaVersion === 2) {
    const { byId, ceilings } = await loadShards(raw, files, windows, rehearsal);
    return { ...base, demandSha256: raw.demandSha256 as string, byId, ceilings };
  }
  if (!Array.isArray(raw.officialDemands) || Object.hasOwn(raw, 'shards')) throw new Error('正式需要と4夜の日程が必要です');
  const byId = new Map<string, OfficialDemand>();
  const { add, finish } = validation(windows, rehearsal, byId);
  for (const meta of raw.officialDemands) {
    add(meta);
    byId.set(meta.demandId, meta);
  }
  const ceilings = finish();
  const seen = new Set<string>();
  const demandSha256 = await readJsonLines(files.demands, (data) => {
    const row = data as { id: string };
    if (seen.has(row?.id)) throw new Error('送信用の正式需要が運営マニフェストと一致しません');
    requireMatchingRow(row, byId.get(row?.id));
    seen.add(row.id);
  });
  if (demandSha256 !== raw.demandSha256 || seen.size !== byId.size) {
    throw new Error('正式需要 SHA-256 または件数が一致しません');
  }
  return { ...base, demandSha256, byId, ceilings };
}

export function fixedFactors(rules: Omit<OfficialRules, 'factorSha256'>) {
  const slots = SALES_SLOTS.map(({ day, revenueKind }) => {
    const ceiling = rules.ceilings.get(keyOf(day, revenueKind))!;
    const { factor } = scoreSlot(day, revenueKind, 0n, ceiling);
    return { day, revenueKind, theoreticalRevenueYen: ceiling.toString(),
      factorNumerator: factor.numerator.toString(), factorDenominator: factor.denominator.toString() };
  });
  return { schemaVersion: 1, contest: rules.contest, demandSha256: rules.demandSha256, catalogSha256: rules.catalogSha256,
    manifestSha256: rules.manifestSha256, slots };
}

export async function verifyOfficialRules(files: OfficialPaths, schedule: Schedule, contest: string): Promise<OfficialRules> {
  const rules = await loadOfficialRules(files, schedule, contest);
  const expected = fixedFactors(rules);
  const factorBytes = await readFile(files.factor);
  const factor = JSON.parse(factorBytes.toString('utf8')) as typeof expected;
  if (factor?.schemaVersion !== expected.schemaVersion || factor.contest !== contest ||
      factor.demandSha256 !== rules.demandSha256 || factor.catalogSha256 !== rules.catalogSha256 ||
      factor.manifestSha256 !== rules.manifestSha256 || !Array.isArray(factor.slots) || factor.slots.length !== slots.size) {
    throw new Error('固定された売上係数の入力が一致しません');
  }
  for (const rule of expected.slots) {
    const matches = factor.slots.filter((s: FactorSlot) => s?.day === rule.day && s.revenueKind === rule.revenueKind);
    const actual = matches[0];
    if (matches.length !== 1 || !actual || actual.theoreticalRevenueYen !== rule.theoreticalRevenueYen ||
        actual.factorNumerator !== rule.factorNumerator || actual.factorDenominator !== rule.factorDenominator) {
      throw new Error('固定された売上係数の値が一致しません');
    }
  }
  return { ...rules, factorSha256: sha256(factorBytes) };
}

export interface BookingProof {
  reservationId?: string;
  status?: string;
  committedAt?: string;
  observedAt?: string;
  hotelCode?: string;
  roomTypeName?: string;
  requestedRoomTypeName?: string;
  roomTypeId?: number;
  requestedRoomTypeId?: number;
  checkIn?: string;
  checkOut?: string;
  nights?: number;
  guests?: number;
  chargeYen?: string;
  campaignCode?: string | null;
  source?: string;
}
export interface AuditEntry {
  at: string;
  contest: string;
  team: string;
  apiId: string;
  runId: string;
  demandsHash: string;
  demandId: string;
  kind: 'book' | 'cancel' | 'reconcile';
  outcome: string;
  scoring: boolean;
  sentAt?: string;
  originalSentAt?: string;
  reservation?: string;
  targetDemandId?: string;
  status?: number;
  code?: string;
  ms?: number;
  bookingProof?: BookingProof;
}
type ResultStatus = 'onTime' | 'hidden' | 'cancelled' | 'late' | 'ambiguous' | 'rejected' | 'notSent' | 'unknown';
interface Trace {
  sent: boolean;
  firstSent?: string;
  runId?: string;
  last?: AuditEntry;
  book?: AuditEntry;
  bookedLine?: number;
  cancel?: AuditEntry;
  cancelled: boolean;
  late: boolean;
  conflicting: boolean;
  elapsedMs: number;
  timedResponses: number;
}
const knownOutcome = new Set(['sent', 'confirmed', 'rejected', 'unknown', 'throttled', 'error', 'busy', 'skipped', 'cancelled',
  'found_existing', 'found_ambiguous', 'found_cancelled', 'recheck_sent', 'late_created', 'late_cancel_sent',
  'late_cancelled', 'late_cancel_failed', 'late_kept', 'unresolvable', 'refunded']);
const inWindow = (at: unknown, demand: OfficialDemand) => {
  const ms = isoMs(at);
  return ms >= isoMs(demand.notBefore) + demand.scheduledOffsetMs && ms < isoMs(demand.notAfter);
};
const isCancelled = (status: unknown) => status === 'cancelled' || status === 'refunded';
const isBooked = (outcome: string) => outcome === 'confirmed' || outcome === 'found_existing';
const unknown = new Set(['unknown', 'sent', 'recheck_sent', 'unresolvable']);
function nextDate(date: string, nights: number) {
  return new Date(Date.parse(date) + nights * 86_400_000).toISOString().slice(0, 10);
}
function conditionsMatch(proof: BookingProof, demand: OfficialDemand) {
  return proof.hotelCode === demand.hotel && proof.roomTypeName === demand.roomTypeName &&
    proof.requestedRoomTypeName === demand.roomTypeName &&
    (proof.roomTypeId === undefined || proof.roomTypeId === proof.requestedRoomTypeId) &&
    proof.checkIn === demand.checkIn && proof.checkOut === nextDate(demand.checkIn, demand.nights) &&
    proof.nights === demand.nights && proof.guests === demand.guests &&
    (demand.requestMode === 'public-sale-booking' ? proof.campaignCode === demand.scoringCampaignCode : proof.campaignCode === null);
}
export interface DemandResult {
  team: string;
  day: Day;
  runId: string;
  demandId: string;
  revenueKind: RevenueKind;
  requestMode: OfficialDemand['requestMode'];
  scheduledAt: string;
  sentAt?: string;
  reservationId?: string;
  outcome: ResultStatus;
  scoringPriceYen: string;
  actualChargeYen?: string;
  chargeDifferenceYen?: string;
  eligibleRevenueYen: bigint;
  cancelled: boolean;
  cancelDemandId?: string;
  cancelRunId?: string;
  cancelOutcome?: string;
  reasons: string[];
  evidenceRef: string;
  actor: 'participant' | 'operator' | 'unknown' | '';
}
interface SlotAudit {
  day: Day;
  revenueKind: RevenueKind;
  planned: number;
  sent: number;
  notSent: number;
  confirmed: number;
  hidden: number;
  cancelled: number;
  failed: number;
  unknown: number;
  elapsedMs: number;
  timedResponses: number;
  revenue: bigint;
  ceiling: bigint;
  factor: Fraction;
  points: number;
  score: Fraction;
}
export interface TeamSales {
  team: string;
  slots: SlotAudit[];
  details: DemandResult[];
  cutoff: number;
  ledgerSha256: string;
  snapshotIndexSha256: string;
  imageDigest?: string;
  taskDefinitionArn?: string;
  unknownCount: number;
  normalRevenue: bigint;
  saleRevenue: bigint;
  normalScore: Fraction;
  saleScore: Fraction;
  status: 'VERIFIED' | 'UNKNOWN';
}

// 監査台帳は需要順ではない。日をまたぐ取消・再照会も元の予約と同じ組に入れ、
// 同じ予約内の証跡順を変えずに読み戻す。入力のSHA照合が済むまで採点しない。
async function assessInParts(file: string, expected: string, index: DemandIndex, consume: (entry: unknown, line: number) => void,
  score: (demand: OfficialDemand) => void, clear: () => void) {
  const dir = await mkdtemp(join(tmpdir(), 'tp-sales-'));
  interface LedgerPart { path: string; hash: ReturnType<typeof createHash>; buffer: Buffer; used: number }
  const parts = new Map<number, LedgerPart>();
  const flush = (part: LedgerPart) => {
    if (!part.used) return;
    const bytes = part.buffer.subarray(0, part.used);
    appendFileSync(part.path, bytes, { mode: 0o600 });
    part.hash.update(bytes);
    part.used = 0;
  };
  try {
    const hash = await readJsonLines(file, (data, line, original) => {
      const demand = index.get((data as AuditEntry)?.demandId);
      if (!demand) throw new Error('固定台帳の大会・需要・宛先または結果が一致しません');
      const target = demand.targetDemandId ?? demand.demandId;
      const group = Math.floor(index.index(target) / blockSize);
      let part = parts.get(group);
      if (!part) {
        part = { path: join(dir, group + '.jsonl'), hash: createHash('sha256'), buffer: Buffer.allocUnsafe(128 * 1024), used: 0 };
        parts.set(group, part);
      }
      // 部分文字列に元の入力チャンクを参照させない。
      const row = '[' + line + ',' + original + ']\n';
      const length = Buffer.byteLength(row);
      if (part.used + length > part.buffer.length) flush(part);
      if (length > part.buffer.length) {
        appendFileSync(part.path, row, { mode: 0o600 });
        part.hash.update(row);
      } else part.used += part.buffer.write(row, part.used);
    });
    if (hash !== expected) throw new Error('固定台帳の SHA-256 が一致しません');
    for (let start = 0; start < index.size; start += blockSize) {
      const part = parts.get(start / blockSize);
      if (part) {
        flush(part);
        const digest = await readJsonLines(part.path, record => {
          const [line, entry] = record as [number, AuditEntry];
          consume(entry, line);
        });
        if (digest !== part.hash.digest('hex')) throw new Error('集計中に台帳の内容が変更されました');
        await unlink(part.path);
        parts.delete(start / blockSize);
      }
      for (let n = start + 1; n <= Math.min(start + blockSize, index.size); n++) score(index.get(index.prefix + pad(n, 6))!);
      clear();
    }
  } finally {
    for (const part of parts.values()) await rm(part.path, { force: true });
    await rmdir(dir);
  }
}

export async function assessSales(input: {
  /** 日別集計でのみ false。証跡ファイルの正当性検証や評価規則は同じ。 */
  retainDetails?: boolean;
  file: string; team: string; apiId: string; ledgerSha256: string; snapshotIndexSha256: string;
  imageDigest?: string; taskDefinitionArn?: string; rules: OfficialRules; completedDay?: Day; phase?: DeliveryPhase;
}) {
  const { team, apiId, file, ledgerSha256, rules, completedDay = 4 } = input;
  const completed = rules.windows[completedDay - 1];
  const scope = deliveryScope(rules.contest, input.phase ?? 'production', [team], rules.windows[0], completedDay);
  const runFor = (name: string, window: OfficialRules['windows'][number]) => scope.runId(name, window.night);
  if (![1, 2, 3, 4].includes(completedDay) || !completed) throw new Error('終了済みの評価日が不正です');
  const traces = new Map<string, Trace>();
  const cancellations = new Map<string, Trace>();
  const consume = (data: unknown, line: number) => {
    const entry = data as AuditEntry;
    const demand = rules.byId.get(entry?.demandId);
    if (!entry || !demand || demand.day > completedDay || entry.contest !== rules.contest || entry.team !== team || entry.apiId !== apiId ||
        entry.scoring !== !scope.rehearsal || entry.demandsHash !== rules.demandSha256.slice(0, 16) ||
        !knownOutcome.has(entry.outcome) || !Number.isFinite(isoMs(entry.at)) ||
        (entry.kind === 'cancel' ? demand.kind !== 'cancel' : !['book', 'reconcile'].includes(entry.kind) || demand.kind !== 'book')) {
      throw new Error('固定台帳の大会・需要・宛先または結果が一致しません');
    }
    const window = rules.windows[demand.day - 1]!;
    const runId = runFor(team, window);
    if ((entry.kind !== 'reconcile' && entry.runId !== runId) ||
        (entry.kind === 'reconcile' && !rules.windows.slice(demand.day - 1, completedDay).some((night) => runFor(team, night) === entry.runId))) {
      throw new Error('固定台帳の実行日または実行 ID が一致しません');
    }
    const t = traces.get(demand.demandId) ?? { sent: false, cancelled: false, late: false, conflicting: false, elapsedMs: 0, timedResponses: 0 };
    traces.set(demand.demandId, t);
    t.last = entry;
    if (entry.kind !== 'reconcile') {
      if (entry.outcome === 'sent') t.sent = true;
      const sent = entry.originalSentAt ?? entry.sentAt ?? (entry.outcome === 'sent' ? entry.at : undefined);
      if (sent && (!t.firstSent || isoMs(sent) < isoMs(t.firstSent))) t.firstSent = sent;
      if ((sent && !inWindow(sent, demand)) || (entry.sentAt && !inWindow(entry.sentAt, demand))) t.conflicting = true;
    }
    if (typeof entry.ms === 'number' && Number.isFinite(entry.ms) && entry.ms >= 0) {
      t.timedResponses++;
      t.elapsedMs += entry.ms;
    }
    if (entry.kind === 'cancel') {
      if (entry.targetDemandId !== undefined && entry.targetDemandId !== demand.targetDemandId) {
        throw new Error('固定台帳の正式取消先が一致しません');
      }
      if (isCancelled(entry.outcome)) {
        if (!t.firstSent || !inWindow(t.firstSent, demand) || !inWindow(entry.at, demand)) t.conflicting = true;
        if (t.cancel?.reservation && t.cancel.reservation !== entry.reservation) t.conflicting = true;
        t.cancel = entry;
      }
      cancellations.set(demand.targetDemandId!, t);
      return;
    }
    if (['late_created', 'late_kept', 'late_cancel_sent', 'late_cancel_failed', 'late_cancelled'].includes(entry.outcome)) t.late = true;
    if (isCancelled(entry.outcome) || entry.outcome === 'found_cancelled' || isCancelled(entry.bookingProof?.status)) t.cancelled = true;
    if (isBooked(entry.outcome)) {
      const id = entry.bookingProof?.reservationId ?? entry.reservation;
      const existing = t.book?.bookingProof?.reservationId ?? t.book?.reservation;
      if (id && existing && existing !== id) t.conflicting = true;
      // 元の枠内に成立を観測した証拠は、後日の同じ予約への読取で置き換えない。
      if (!t.book || !(inWindow(t.book.bookingProof?.observedAt, demand) &&
            (!inWindow(entry.bookingProof?.observedAt, demand) || t.book.outcome === 'confirmed'))) {
        t.book = entry;
        t.bookedLine = line;
      }
      t.runId = runId;
    }
  };

  const details: DemandResult[] = [];
  const indexed = rules.byId instanceof DemandIndex ? rules.byId : undefined;
  const compact = input.retainDetails === false && indexed;
  // 大規模集計では予約IDごとに、成立=正、隠れ売上=負、重複判明済=0 の連番だけを残す。
  const reservationOwners = new Map<string, DemandResult | number>();
  const expectedCancel = new Map<string, OfficialDemand>();
  for (const demand of indexed?.cancels ?? rules.byId.values()) {
    if (demand.kind === 'cancel' && demand.day <= completedDay) expectedCancel.set(demand.targetDemandId!, demand);
  }
  const initSlot = ({ day, revenueKind }: typeof SALES_SLOTS[number]): SlotAudit => ({
    ...scoreSlot(day, revenueKind, 0n, rules.ceilings.get(keyOf(day, revenueKind))!),
    planned: 0, sent: 0, notSent: 0, confirmed: 0, hidden: 0, cancelled: 0, failed: 0,
    unknown: 0, elapsedMs: 0, timedResponses: 0,
  });
  const bySlot = new Map(SALES_SLOTS.filter((slot) => slot.day <= completedDay)
    .map((slot) => [keyOf(slot.day, slot.revenueKind), initSlot(slot)]));
  const rejectDuplicate = (duplicate: DemandResult) => {
    duplicate.eligibleRevenueYen = 0n;
    duplicate.outcome = 'unknown';
    duplicate.actor = 'unknown';
    duplicate.reasons.push('duplicate_reservation');
  };
  const score = (demand: OfficialDemand) => {
    if (demand.kind !== 'book' || demand.day > completedDay) return;
    const t = traces.get(demand.demandId);
    const cancel = cancellations.get(demand.demandId);
    const cancelDemand = expectedCancel.get(demand.demandId);
    const window = rules.windows[demand.day - 1]!;
    const proof = t?.book?.bookingProof;
    const id = proof?.reservationId ?? t?.book?.reservation;
    let outcome: ResultStatus;
    const reasons: string[] = [];
    let actor: DemandResult['actor'] = '';
    if (t?.conflicting || cancel?.conflicting || (cancel?.cancel && (!id || cancel.cancel.reservation !== id))) {
      outcome = 'unknown'; reasons.push('conflicting_ledger_evidence'); actor = 'unknown';
    } else if (t?.cancelled || cancel?.cancel) {
      outcome = 'cancelled';
    } else if (t?.late || (proof && isoMs(proof.committedAt) >= isoMs(demand.notAfter))) {
      outcome = 'late';
    } else if (t?.last?.outcome === 'found_ambiguous') {
      outcome = 'ambiguous'; reasons.push('ambiguous_commit'); actor = 'unknown';
    } else if (t?.book && id && proof?.status === 'confirmed' && ['response', 'lookup'].includes(proof.source ?? '') &&
        t.firstSent && inWindow(t.firstSent, demand) && inWindow(proof.committedAt, demand) &&
        inWindow(proof.observedAt, demand) &&
        isoMs(proof.committedAt) >= isoMs(t.firstSent) && isoMs(proof.observedAt) >= isoMs(proof.committedAt)) {
      if (cancelDemand && !cancel?.last) {
        outcome = 'unknown'; reasons.push('missing_cancellation_evidence'); actor = 'operator';
      } else if (cancel?.last && unknown.has(cancel.last.outcome)) {
        outcome = 'unknown'; reasons.push('unresolved_cancellation'); actor = 'unknown';
      } else if (!conditionsMatch(proof, demand)) {
        outcome = 'rejected'; reasons.push('reservation_conditions_mismatch'); actor = 'participant';
      } else if (!/^(0|[1-9]\d*)$/.test(proof.chargeYen ?? '')) {
        outcome = 'unknown'; reasons.push('missing_actual_charge'); actor = 'unknown';
      } else {
        outcome = t.book.outcome === 'confirmed' ? 'onTime' : 'hidden';
        if (proof.chargeYen !== demand.expectedChargeYen) reasons.push('charge_mismatch');
      }
    } else if (t?.book || (t?.last && (unknown.has(t.last.outcome) ||
        (t.last.outcome === 'error' && !(typeof t.last.status === 'number' && t.last.status >= 400 && t.last.status < 500))))) {
      outcome = 'unknown'; reasons.push('unverified_commit'); actor = 'unknown';
    } else if (!t?.last) {
      outcome = 'unknown'; reasons.push('missing_dispatch_evidence'); actor = 'operator';
    } else if (['busy', 'skipped'].includes(t.last.outcome)) {
      outcome = 'notSent'; reasons.push('dispatcher_' + t.last.outcome); actor = 'operator';
    } else {
      outcome = 'rejected'; reasons.push('request_' + t.last.outcome); actor = 'participant';
    }
    const priced = outcome === 'onTime' || outcome === 'hidden';
    const result: DemandResult = {
      team, day: demand.day, runId: runFor(team, window), demandId: demand.demandId, revenueKind: demand.revenueKind,
      requestMode: demand.requestMode, scheduledAt: new Date(isoMs(demand.notBefore) + demand.scheduledOffsetMs).toISOString(),
      sentAt: t?.firstSent, reservationId: id, outcome, scoringPriceYen: demand.scoringPriceYen,
      actualChargeYen: proof?.chargeYen, eligibleRevenueYen: priced ? parseYen(demand.scoringPriceYen) : 0n,
      cancelled: outcome === 'cancelled', cancelDemandId: cancelDemand?.demandId, cancelRunId: cancel?.last?.runId,
      cancelOutcome: cancel?.last?.outcome, reasons, evidenceRef: ledgerSha256 + (t?.bookedLine ? '#L' + t.bookedLine : ''), actor,
    };
    if (/^(0|[1-9]\d*)$/.test(proof?.chargeYen ?? '')) {
      result.chargeDifferenceYen = (parseYen(proof!.chargeYen) - parseYen(demand.expectedChargeYen)).toString();
    }
    if (id && priced) {
      const previous = reservationOwners.get(id);
      if (previous === undefined) {
        reservationOwners.set(id, compact ? (compact.index(demand.demandId) + 1) * (outcome === 'onTime' ? 1 : -1) : result);
      } else {
        if (previous !== 0) {
          // 既に集計済みの初回所有者も一度だけ取り消す。別日・別シャードの重複も対象。
          const old = typeof previous === 'number' ? indexed!.get(indexed!.prefix + pad(Math.abs(previous), 6))! : previous;
          const prevSlot = bySlot.get(keyOf(old.day, old.revenueKind))!;
          const hidden = typeof previous === 'number' ? previous < 0 : previous.outcome === 'hidden';
          if (hidden) prevSlot.hidden--;
          else prevSlot.confirmed--;
          prevSlot.unknown++;
          prevSlot.revenue -= parseYen(old.scoringPriceYen);
          if (typeof previous !== 'number') rejectDuplicate(previous);
          reservationOwners.set(id, 0);
        }
        rejectDuplicate(result);
      }
    }
    if (input.retainDetails !== false) details.push(result);
    const slot = bySlot.get(keyOf(result.day, result.revenueKind))!;
    slot.planned++;
    if (result.sentAt) slot.sent++;
    else slot.notSent++;
    slot.elapsedMs += t?.elapsedMs ?? 0;
    slot.timedResponses += t?.timedResponses ?? 0;
    if (result.outcome === 'onTime') slot.confirmed++;
    else if (result.outcome === 'hidden') slot.hidden++;
    else if (result.outcome === 'cancelled') slot.cancelled++;
    else if (result.outcome === 'unknown' || result.outcome === 'ambiguous' || result.actor === 'operator') slot.unknown++;
    else slot.failed++;
    slot.revenue += result.eligibleRevenueYen;
  };
  if (compact) {
    await assessInParts(file, ledgerSha256, compact, consume, score, () => { traces.clear(); cancellations.clear(); });
  } else {
    const digest = await readJsonLines(file, consume);
    if (digest !== ledgerSha256) throw new Error('固定台帳の SHA-256 が一致しません');
    for (const demand of rules.byId.values()) score(demand);
  }
  const evaluated = [...bySlot.values()].map((slot) => ({
    ...slot, score: scoreSlot(slot.day, slot.revenueKind, slot.revenue, slot.ceiling).score,
  }));
  const unknownCount = evaluated.reduce((n, slot) => n + slot.unknown, 0);
  const classify = (kind: RevenueKind) => evaluated.filter((slot) => slot.revenueKind === kind);
  const result: TeamSales = {
    team, slots: evaluated, details, cutoff: completed.end, ledgerSha256,
    snapshotIndexSha256: input.snapshotIndexSha256, unknownCount,
    imageDigest: input.imageDigest, taskDefinitionArn: input.taskDefinitionArn,
    normalRevenue: classify('normal').reduce((sum, s) => sum + s.revenue, 0n),
    saleRevenue: classify('sale').reduce((sum, s) => sum + s.revenue, 0n),
    normalScore: classify('normal').reduce((sum, s) => addScores(sum, s.score), zeroScore()),
    saleScore: classify('sale').reduce((sum, s) => addScores(sum, s.score), zeroScore()),
    status: unknownCount ? 'UNKNOWN' : 'VERIFIED',
  };
  return result;
}
