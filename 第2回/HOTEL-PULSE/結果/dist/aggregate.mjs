import { BOOKING_PRICE_JPY, HEADER, parseResultTsv, readTsv, resultTsvExceedsLimit } from './scoring.mjs';

export const SCORE_WEIGHTS = Object.freeze({ performance: 40, incident: 40, uiux: 20 });

const INCIDENT_HEADER = ['チームID', '障害成功件数', '障害数'];
const UIUX_HEADER = ['チームID', 'UI/UX点数', 'MAX点数'];
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const SCORE_COLUMNS = [
  ['performance', 'performanceScore', 'performanceRank'],
  ['incident', 'incidentScore', 'incidentRank'],
  ['uiux', 'uiScore', 'uiRank'],
  ['afterIncident', 'afterIncidentScore', 'afterIncidentRank'],
  ['total', 'totalScore', 'overallRank']
];
const displayedScore = new Intl.NumberFormat('ja-JP', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fraction(numerator, denominator = 1n) {
  // Reducing fractions keeps their integers small and yields identical display values for exact ties.
  let divisor = numerator;
  let remainder = denominator;
  while (remainder !== 0n) {
    const next = divisor % remainder;
    divisor = remainder;
    remainder = next;
  }
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}

function compare(first, second) {
  const difference = first.numerator * second.denominator - second.numerator * first.denominator;
  return difference > 0n ? 1 : difference < 0n ? -1 : 0;
}

function add(first, second) {
  return fraction(
    first.numerator * second.denominator + second.numerator * first.denominator,
    first.denominator * second.denominator
  );
}

function scoreRatio(value, maximum, weight) {
  return fraction(
    value.numerator * maximum.denominator * BigInt(weight),
    value.denominator * maximum.numerator
  );
}

function unsignedInteger(text, label) {
  const value = Number(text);
  if (!/^[0-9]+$/u.test(text) || !Number.isSafeInteger(value)) {
    throw new Error(`${label}は安全な範囲の非負整数で入力してください。`);
  }
  return value;
}

function decimal(text, label) {
  if (text.length > 30 || !/^[0-9]+(?:\.[0-9]+)?$/u.test(text)) {
    throw new Error(`${label}は30文字以内の非負の十進数で入力してください。`);
  }
  const [whole, digits = ''] = text.split('.');
  return fraction(BigInt(whole + digits), 10n ** BigInt(digits.length));
}

function parseAuxTsv(text, header, parseValues, filename) {
  if (typeof text !== 'string') throw new Error(`${filename}を指定してください。`);
  if (resultTsvExceedsLimit(text)) throw new Error(`${filename}が1 MBを超えています。`);

  let table;
  try {
    table = readTsv(text);
  } catch (error) {
    throw new Error(`${filename}の形式を確認してください。 ${error.message}`, { cause: error });
  }
  const [actualHeader, ...rows] = table;
  if (actualHeader?.length !== header.length || !header.every((column, index) => column === actualHeader[index])) {
    throw new Error(`${filename}のヘッダーが一致しません。`);
  }
  if (!rows.length) throw new Error(`${filename}にチームデータ行がありません。`);

  const ids = new Set();
  return rows.map((row, index) => {
    const [teamId, value, maximum] = row;
    if (row.length !== header.length || !teamId || teamId !== teamId.trim() || CONTROL.test(teamId)) {
      throw new Error(`${filename}のデータ${index + 1}行目の列数またはチームIDが不正です。`);
    }
    const label = `${filename}のチームID「${teamId}」`;
    if (ids.has(teamId)) throw new Error(`${label}が重複しています。`);
    if (value === '' || maximum === '') throw new Error(`${label}が未採点です。`);
    ids.add(teamId);
    return { teamId, ...parseValues(value, maximum, label) };
  });
}

export function parsePerformanceTsv(text) {
  let rows;
  try {
    rows = parseResultTsv(text);
  } catch (error) {
    throw new Error(`result.tsvの形式を確認してください。 ${error.message}`, { cause: error });
  }
  const pending = rows.filter(row => row.revenue_jpy === null);
  if (pending.length) {
    const teams = pending.map(row => `${row.group_name}（${row.score_status === 'INVALID' ? '無効' : '未計測'}）`);
    throw new Error(`result.tsvで性能が未確定のチームIDがあります。 ${teams.join('、')}`);
  }
  return rows;
}

export function parseIncidentTsv(text) {
  return parseAuxTsv(text, INCIDENT_HEADER, (value, maximum, label) => {
    const incidentSuccess = unsignedInteger(value, `${label}の障害成功件数`);
    const incidentCount = unsignedInteger(maximum, `${label}の障害数`);
    if (incidentCount === 0 || incidentSuccess > incidentCount) {
      throw new Error(`${label}の障害数は1以上で、障害成功件数は障害数以下である必要があります。`);
    }
    return { incidentSuccess, incidentCount };
  }, 'incident_result.tsv');
}

function readUiuxRows(text) {
  return parseAuxTsv(text, UIUX_HEADER, (uiuxRaw, uiuxMax, label) => {
    const raw = decimal(uiuxRaw, `${label}のUI/UX点数`);
    const maximum = decimal(uiuxMax, `${label}のMAX点数`);
    if (maximum.numerator === 0n || compare(raw, maximum) > 0) {
      throw new Error(`${label}のMAX点数は0より大きく、UI/UX点数はMAX点数以下である必要があります。`);
    }
    return { uiuxRaw, uiuxMax, score: scoreRatio(raw, maximum, SCORE_WEIGHTS.uiux) };
  }, 'uiux_result.tsv');
}

export function parseUiuxTsv(text) {
  return readUiuxRows(text).map(({ teamId, uiuxRaw, uiuxMax }) => ({ teamId, uiuxRaw, uiuxMax }));
}

function teamIdDifferences(expected, source, filename) {
  const missing = [...expected].filter(teamId => !source.has(teamId));
  const extra = [...source.keys()].filter(teamId => !expected.has(teamId));
  if (!missing.length && !extra.length) return null;
  return `${filename}のチームIDが一致しません。不足[${missing.join('、')}] 余分[${extra.join('、')}]`;
}

function assignRanks(items, key, scoreField, rankField) {
  const sorted = [...items].sort((first, second) =>
    compare(second.exact[key], first.exact[key]) || first.team.originalIndex - second.team.originalIndex
  );
  const displayRanks = new Map();
  let rank = 0;
  let precisionNote = false;
  for (const [index, { team, exact }] of sorted.entries()) {
    const current = exact[key];
    if (index === 0 || compare(current, sorted[index - 1].exact[key]) !== 0) rank = index + 1;
    // Convert the whole and fractional parts separately so floating-point rounding respects score bounds.
    const { numerator, denominator } = current;
    const score = Number(numerator / denominator) + Number(numerator % denominator) / Number(denominator);
    team[rankField] = rank;
    team[scoreField] = score;
    const formatted = displayedScore.format(score);
    const displayedRank = displayRanks.get(formatted);
    precisionNote ||= displayedRank !== undefined && displayedRank !== rank;
    displayRanks.set(formatted, rank);
  }
  return precisionNote;
}

export function buildSnapshot({ performanceTsv, incidentTsv, uiuxTsv }) {
  const performanceRows = parsePerformanceTsv(performanceTsv);
  const incidents = new Map(parseIncidentTsv(incidentTsv).map(row => [row.teamId, row]));
  const uiux = new Map(readUiuxRows(uiuxTsv).map(row => [row.teamId, row]));
  const expected = new Set(performanceRows.map(row => row.group_name));
  const differences = [
    teamIdDifferences(expected, incidents, 'incident_result.tsv'),
    teamIdDifferences(expected, uiux, 'uiux_result.tsv')
  ].filter(Boolean);
  if (differences.length) throw new Error(differences.join('。 '));

  const maxRevenue = performanceRows.reduce((maximum, row) => Math.max(maximum, row.revenue_jpy), 0);
  const maximumPerformance = fraction(BigInt(maxRevenue));
  const items = performanceRows.map((row, originalIndex) => {
    const teamId = row.group_name;
    const { incidentSuccess, incidentCount } = incidents.get(teamId);
    const { uiuxRaw, uiuxMax, score: uiScore } = uiux.get(teamId);
    const performance = maxRevenue === 0 ? fraction(0n) :
      scoreRatio(fraction(BigInt(row.revenue_jpy)), maximumPerformance, SCORE_WEIGHTS.performance);
    const incident = scoreRatio(fraction(BigInt(incidentSuccess)), fraction(BigInt(incidentCount)), SCORE_WEIGHTS.incident);
    const afterIncident = add(performance, incident);
    return {
      team: {
        teamId,
        groupName: teamId,
        originalIndex,
        revenue: row.revenue_jpy,
        successCount: row.success_count,
        incidentSuccess,
        incidentCount,
        uiuxRaw,
        uiuxMax
      },
      exact: { performance, incident, uiux: uiScore, afterIncident, total: add(afterIncident, uiScore) }
    };
  });

  const precisionNotes = [];
  for (const [key, scoreField, rankField] of SCORE_COLUMNS) {
    if (assignRanks(items, key, scoreField, rankField)) precisionNotes.push(scoreField);
  }

  return {
    schemaVersion: 2,
    teamCount: items.length,
    maxRevenue,
    allZeroPerformance: maxRevenue === 0,
    weights: SCORE_WEIGHTS,
    precisionNotes,
    teams: items.map(({ team }) => team)
  };
}

export function makeDemoSources() {
  const performance = [7_500, 10_000, 8_500, 6_500, 7_000, 5_250];
  const incident = [40, 18, 32, 30, 38, 35];
  const uiux = [24, 20, 36, 30, 40, 32];
  const performanceRows = performance.map((count, index) => {
    const teamId = String(index + 1);
    return [
      `https://team-${teamId}.example.invalid`,
      teamId,
      count,
      count * BOOKING_PRICE_JPY,
      'PROVISIONAL',
      `load-k6-${teamId.padStart(32, '0')}`
    ];
  });
  const incidentRows = incident.map((count, index) => [index + 1, count, 40]);
  const uiuxRows = uiux.map((score, index) => [index + 1, score, 40]);
  return {
    performanceTsv: [HEADER, ...performanceRows].map(row => row.join('\t')).join('\n'),
    incidentTsv: [INCIDENT_HEADER, ...incidentRows].map(row => row.join('\t')).join('\n'),
    uiuxTsv: [UIUX_HEADER, ...uiuxRows].map(row => row.join('\t')).join('\n')
  };
}
