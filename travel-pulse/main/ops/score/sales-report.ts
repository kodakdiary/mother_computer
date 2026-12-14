import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { roster } from '../contest/team-roster.mjs';
import { addScores, formatScore, parseYen, scoreSlot, zeroScore,
  type Day, type Fraction, type OfficialRules, type RevenueKind, type TeamSales } from './official-sales.ts';

export const SALES_RESULT_FILENAME = 'sales-result.tsv';
export const SALES_TEAMS = roster.executionTeams;
export const SALES_TSV_COLUMNS = [
  'チーム名',
  '評価日',
  '通常売上金額（円）',
  'タイムセール売上金額（円）',
  '通常売上得点',
  'タイムセール売上得点',
  '売上合計得点',
] as const;
const days = [1, 2, 3, 4] as const;

type Team = typeof SALES_TEAMS[number];
type DailySlot = { revenue: bigint | null; score: Fraction | null };

export interface DailySalesResult {
  team: Team;
  day: Day;
  normalRevenueYen: bigint | null;
  saleRevenueYen: bigint | null;
  normalScore: Fraction | null;
  saleScore: Fraction | null;
}

const rowKey = ({ day, team }: Pick<DailySalesResult, 'day' | 'team'>) => day + ':' + team;

export function dailySalesResults(team: Team, completedDay: Day, assessed?: TeamSales): DailySalesResult[] {
  if (!SALES_TEAMS.includes(team) || !days.includes(completedDay) || (assessed && assessed.team !== team)) {
    throw new Error('売上結果の対象チームまたは評価日が不正です');
  }
  const slot = (day: Day, kind: RevenueKind): DailySlot => {
    const matches = assessed?.slots.filter((entry) => entry.day === day && entry.revenueKind === kind) ?? [];
    if (assessed && matches.length !== 1) throw new Error('採点結果の評価枠が不足または重複しています');
    const actual = matches[0];
    return actual && actual.unknown === 0 ? { revenue: actual.revenue, score: actual.score } : { revenue: null, score: null };
  };
  return days.filter((day) => day <= completedDay).map((day) => {
    const normal = slot(day, 'normal');
    const sale = day <= 2 ? { revenue: 0n, score: zeroScore() } : slot(day, 'sale');
    return { team, day, normalRevenueYen: normal.revenue, saleRevenueYen: sale.revenue,
      normalScore: normal.score, saleScore: sale.score };
  });
}

function revenue(value: bigint | null): string {
  if (value === null) return '';
  if (value < 0n) throw new Error('売上金額が負です');
  return value.toString();
}

function slotScore(score: Fraction | null, upperNumerator: bigint): string {
  if (score === null) return '';
  if (score.numerator * 23n > upperNumerator * score.denominator) throw new Error('得点が理論上限を超えています');
  return formatScore(score);
}

export function serializeDailyResult(row: DailySalesResult): string {
  if (!SALES_TEAMS.includes(row.team) || !days.includes(row.day)) throw new Error('正式なチームまたは評価日が不正です');
  if (row.day <= 2 && (row.saleRevenueYen !== 0n || row.saleScore?.numerator !== 0n)) {
    throw new Error('1・2日目のタイムセール売上と得点は 0 です');
  }
  const normal = slotScore(row.normalScore, 100n);
  const sale = slotScore(row.saleScore, 200n);
  const total = row.normalScore !== null && row.saleScore !== null ? formatScore(addScores(row.normalScore, row.saleScore)) : '';
  return [row.team, row.day + '日目', revenue(row.normalRevenueYen), revenue(row.saleRevenueYen), normal, sale, total].join('\t');
}

export function buildSalesTsv(completedDay: Day, rows: readonly DailySalesResult[]): string {
  if (!days.includes(completedDay)) throw new Error('終了済み評価日が不正です');
  const byKey = new Map<string, string>();
  for (const row of rows) {
    if (row.day > completedDay) throw new Error('未実施の評価日が含まれています');
    const key = rowKey(row);
    if (byKey.has(key)) throw new Error('同じチーム・評価日の行が重複しています');
    byKey.set(key, serializeDailyResult(row));
  }
  const lines = [SALES_TSV_COLUMNS.join('\t')];
  for (const day of days.slice(0, completedDay)) {
    for (const team of SALES_TEAMS) {
      const line = byKey.get(rowKey({ team, day }));
      if (line === undefined) throw new Error('終了済みのチーム・評価日の結果が不足しています');
      lines.push(line);
    }
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function parsePrevious(content: string, rules: OfficialRules) {
  const lines = content.split('\r\n');
  if (lines.shift() !== '\uFEFF' + SALES_TSV_COLUMNS.join('\t') || lines.pop() !== '') {
    throw new Error('既存の売上TSVのヘッダーまたは改行が不正です');
  }
  const completedDay = days.find((day) => day * SALES_TEAMS.length === lines.length);
  if (completedDay === undefined) throw new Error('既存の売上TSVの日数が不正です');
  const rows: DailySalesResult[] = lines.map((line) => {
    const [team, displayDay, normal, sale, normalPoints, salePoints] = line.split('\t');
    const day = days.find((candidate) => displayDay === candidate + '日目');
    if (!SALES_TEAMS.includes(team as Team) || day === undefined || normal === undefined || sale === undefined ||
        normalPoints === undefined || salePoints === undefined) throw new Error('既存の売上TSVの行が不正です');
    const normalRevenueYen = normal === '' ? null : parseYen(normal);
    const saleRevenueYen = sale === '' ? null : parseYen(sale);
    // 表示丸めを元に加算せず、既存の確定金額と同じ固定係数から元の有理数を求める。
    const score = (display: string, kind: RevenueKind, yen: bigint | null) => {
      if (display === '') return null;
      if (yen === null) throw new Error('既存の売上TSVの得点に対応する確定金額がありません');
      return day <= 2 && kind === 'sale' ? zeroScore() : scoreSlot(day, kind, yen, rules.ceilings.get(day + ':' + kind)!).score;
    };
    return { team: team as Team, day, normalRevenueYen, saleRevenueYen,
      normalScore: score(normalPoints, 'normal', normalRevenueYen), saleScore: score(salePoints, 'sale', saleRevenueYen) };
  });
  if (buildSalesTsv(completedDay, rows) !== content) throw new Error('既存の売上TSVが固定係数または正準形式と一致しません');
  return { completedDay, rows };
}

export function mergeSalesTsv(previous: string | undefined, completedDay: Day, rows: readonly DailySalesResult[], rules: OfficialRules): string {
  const proposed = buildSalesTsv(completedDay, rows);
  if (previous === undefined || previous === proposed) return proposed;
  const existing = parsePrevious(previous, rules);
  if (existing.completedDay > completedDay) throw new Error('既存より古い評価日の結果では更新できません');
  const byKey = new Map(existing.rows.map((row) => [rowKey(row), row]));
  return buildSalesTsv(completedDay, rows.map((row) => {
    const retained = byKey.get(rowKey(row));
    return retained ? {
      ...row,
      normalRevenueYen: row.normalRevenueYen ?? retained.normalRevenueYen,
      saleRevenueYen: row.saleRevenueYen ?? retained.saleRevenueYen,
      normalScore: row.normalScore ?? (row.normalRevenueYen === null || row.normalRevenueYen === retained.normalRevenueYen ? retained.normalScore : null),
      saleScore: row.saleScore ?? (row.saleRevenueYen === null || row.saleRevenueYen === retained.saleRevenueYen ? retained.saleScore : null),
    } : row;
  }));
}

export async function writeSalesResult(
  outputPath: string, completedDay: Day, rows: readonly DailySalesResult[], rules?: OfficialRules,
): Promise<void> {
  await mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
  const lockPath = outputPath + '.lock';
  const lock = await open(lockPath, 'wx', 0o600);
  const temporary = outputPath + '.' + randomUUID() + '.tmp';
  try {
    const previous = await readFile(outputPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    const proposed = buildSalesTsv(completedDay, rows);
    if (previous === proposed) return;
    if (previous !== undefined && !rules) throw new Error('既存の売上TSVの更新には検証済みの固定係数が必要です');
    const content = rules ? mergeSalesTsv(previous, completedDay, rows, rules) : proposed;
    if (content === previous) return;
    await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temporary, outputPath);
  } finally {
    try {
      await rm(temporary, { force: true });
    } finally {
      await lock.close();
      await rm(lockPath);
    }
  }
}
