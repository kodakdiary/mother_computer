export const HEADER = Object.freeze([
  'site_url',
  'group_name',
  'success_count',
  'revenue_jpy',
  'score_status',
  'run_id'
]);

const LEGACY_HEADER = Object.freeze(HEADER.map(column =>
  column === 'revenue_jpy' ? 'verified_revenue_jpy' : column
));

export const EXCEL_HEADER = Object.freeze([
  'group_name',
  'performance_score',
  'incident_score',
  'ui_score',
  'total_score',
  'rank'
]);

export const BOOKING_PRICE_JPY = 10_000;
export const MAX_BYTES = 1024 * 1024;

const RUN_ID = /^load-k6-[0-9a-f]{32}$/u;
const STATUS = new Set(['', 'VERIFIED', 'PROVISIONAL', 'INVALID']);
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

export function resultTsvExceedsLimit(text) {
  return text.length > MAX_BYTES || new TextEncoder().encode(text).byteLength > MAX_BYTES;
}

function checkTsvSize(text) {
  if (resultTsvExceedsLimit(text)) {
    throw new Error('ファイルまたは貼り付けデータが1 MBを超えています。');
  }
}

function readLines(text) {
  const source = text.replace(/^\uFEFF/u, '');
  const rows = [];
  let row = [];
  let field = '';
  let state = 'start';
  let line = 1;
  let rowStart = 1;

  function finishField() {
    row.push(field);
    field = '';
    state = 'start';
  }

  function finishRow() {
    const empty = row.length === 0 && state === 'start';
    finishField();
    if (!empty) rows.push({ fields: row, line: rowStart });
    row = [];
  }

  for (let i = 0; i < source.length; i++) {
    const character = source[i];
    if (state === 'quoted') {
      if (character === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (character === '"') {
        state = 'closed';
      } else {
        field += character;
        if (character === '\n' || (character === '\r' && source[i + 1] !== '\n')) line++;
      }
      continue;
    }

    if (character === '\t') {
      finishField();
    } else if (character === '\r' || character === '\n') {
      if (character === '\r' && source[i + 1] === '\n') i++;
      finishRow();
      rowStart = ++line;
    } else if (state === 'closed') {
      throw new Error(`${line}行目の閉じ引用符の後に不正な文字があります。`);
    } else if (character === '"') {
      if (state !== 'start') throw new Error(`${line}行目に不正な引用符があります。`);
      state = 'quoted';
    } else {
      field += character;
      state = 'plain';
    }
  }

  if (state === 'quoted') {
    throw new Error(`${rowStart}行目から始まる引用符が閉じていません。`);
  }
  finishRow();
  return rows;
}

export function readTsv(text) {
  return readLines(text).map(({ fields }) => fields);
}

function matchesHeader(fields, expected) {
  return fields.length === expected.length && expected.every((value, index) => fields[index] === value);
}

function integer(value, label) {
  if (!/^[0-9]+$/u.test(value)) throw new Error(`${label}は非負整数で入力してください。`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${label}が扱える数値範囲を超えています。`);
  return number;
}

function urlKey(value) {
  if (!/^https?:\/\//u.test(value) || /[\s\\?#]/u.test(value) || CONTROL.test(value)) {
    throw new Error('Sites URLの形式が不正です。');
  }
  const authority = value.split('/')[2];
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Sites URLの形式が不正です。');
  }
  if (!authority || authority.includes('@') || !url.hostname || url.username || url.password) {
    throw new Error('Sites URLの形式が不正です。');
  }
  return url.origin + url.pathname.replace(/\/+$/u, '');
}

export function parseResultTsv(text) {
  if (typeof text !== 'string') throw new Error('TSVが指定されていません。');
  checkTsvSize(text);
  const [header, ...data] = readLines(text);
  if (!header || !(matchesHeader(header.fields, HEADER) || matchesHeader(header.fields, LEGACY_HEADER))) {
    throw new Error('6列のヘッダーと一致しません。採点ランナーが出力したresult.tsvを選択してください。');
  }
  if (!data.length) throw new Error('TSVにチームデータ行がありません。');

  const names = new Set();
  const urls = new Set();

  return data.map(({ fields, line }) => {
    try {
      if (fields.length !== HEADER.length) throw new Error('列数が6列ではありません。');

      const [site_url, group_name, count, revenue, score_status, run_id] = fields;
      const normalizedUrl = urlKey(site_url);
      const nameKey = group_name.toLowerCase();
      if (!group_name || group_name !== group_name.trim() || CONTROL.test(group_name) ||
          /^[=+\-@]/u.test(group_name.normalize('NFKC'))) {
        throw new Error('グループ名の形式が不正です。');
      }
      if (names.has(nameKey)) throw new Error('グループ名が重複しています。');
      if (urls.has(normalizedUrl)) throw new Error('Sites URLが重複しています。');
      if (!STATUS.has(score_status)) throw new Error('score_statusが不正です。');

      const hasValues = count !== '' || revenue !== '';
      const hasScore = score_status === 'VERIFIED' || (score_status === 'PROVISIONAL' && hasValues);
      // Results carried over from old three-column files have a score but no run ID.
      const migratedScore = score_status === 'PROVISIONAL' && hasScore && run_id === '';
      if (score_status ? (!migratedScore && !RUN_ID.test(run_id)) : run_id !== '') {
        throw new Error('run_idが採点状態に対して不正です。');
      }

      let success_count = null;
      let revenue_jpy = null;
      if (hasScore) {
        success_count = integer(count, '成立件数');
        revenue_jpy = integer(revenue, '売上');
        const expectedRevenue = success_count * BOOKING_PRICE_JPY;
        if (!Number.isSafeInteger(expectedRevenue) || revenue_jpy !== expectedRevenue) {
          throw new Error('成立件数 × 10,000円と売上が一致しません。');
        }
      } else if (hasValues) {
        throw new Error('結果待ちまたは無効の行では成立件数と売上を空欄にしてください。');
      }

      names.add(nameKey);
      urls.add(normalizedUrl);
      return { site_url, group_name, success_count, revenue_jpy, score_status, run_id };
    } catch (error) {
      const name = fields[1];
      const team = name && !CONTROL.test(name) ? `（${name}）` : '';
      throw new Error(`${line}行目${team} ${error.message}`, { cause: error });
    }
  });
}

export async function readResultFile(file, expectedName = 'result.tsv') {
  if (/^setting\.tsv$/iu.test(file.name ?? '')) throw new Error(`${expectedName}を選択してください。`);
  if (file.size > MAX_BYTES) throw new Error('ファイルが1 MBを超えています。');
  const buffer = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch (error) {
    throw new Error(`UTF-8として読み込めません。UTF-8形式の${expectedName}を用意してください。`, { cause: error });
  }
}

export async function importResultFile(file) {
  return parseResultTsv(await readResultFile(file));
}

export function summarizeFromTsv(rawTsv) {
  const rows = parseResultTsv(rawTsv);
  return { rows, ...summarize(rows) };
}

export function summarize(rows) {
  const teamCount = rows.length;
  const counts = { VERIFIED: 0, PROVISIONAL: 0, INVALID: 0, unmeasured: 0 };
  const ranked = [];
  const pending = [];
  let totalCount = 0;
  let totalRevenue = 0;
  for (const row of rows) {
    counts[row.score_status || 'unmeasured']++;
    const measured = row.score_status === 'PROVISIONAL' || row.score_status === 'VERIFIED';
    const count = row.success_count;
    const validScore = measured && Number.isSafeInteger(count) && count >= 0 &&
      Number.isSafeInteger(count * BOOKING_PRICE_JPY) && row.revenue_jpy === count * BOOKING_PRICE_JPY;
    if (!validScore) {
      pending.push(row);
      continue;
    }
    ranked.push(row);
    totalCount += row.success_count;
    totalRevenue += row.revenue_jpy;
    if (!Number.isSafeInteger(totalCount) || !Number.isSafeInteger(totalRevenue)) {
      throw new Error('成立件数または売上の合計が正確に表せる整数の範囲を超えています。');
    }
  }
  // Stable sorting retains TSV order for equal revenues.
  ranked.sort((a, b) => b.revenue_jpy - a.revenue_jpy);
  const maxRevenue = ranked[0]?.revenue_jpy ?? null;
  const ready = teamCount > 0 && pending.length === 0;
  const pointsReady = ready && maxRevenue > 0;

  let rank = 0;
  const ranking = ranked.map((row, index) => {
    if (index === 0 || ranked[index - 1].revenue_jpy !== row.revenue_jpy) {
      rank = index + 1;
    }
    return {
      ...row,
      rank,
      performanceScore: pointsReady ? 40 * (row.revenue_jpy / maxRevenue) : null
    };
  });

  let reason = '';
  if (teamCount === 0) {
    reason = 'TSVにチームデータ行がありません。';
  } else if (!ready) {
    const teams = pending.map(row => `${row.group_name}（${row.score_status === 'INVALID' ? '無効' : '未計測'}）`);
    reason = `集計済みは${ranked.length} / ${teamCount}チームです。結果を確認してください。 ${teams.join('、')}`;
  } else if (!pointsReady) {
    reason = '全チームの売上が0円のため、性能得点を換算できません。';
  }

  return {
    teamCount,
    ready,
    pointsReady,
    scoredCount: ranked.length,
    maxRevenue,
    totalCount,
    totalRevenue,
    ranking,
    counts,
    champions: pointsReady ? ranking.filter(row => row.rank === 1) : [],
    reason,
    pending
  };
}

export function makeDemoTsv() {
  const fixtures = [
    ['A', 7500], ['B', 10000], ['C', 8500], ['D', 6500], ['E', 7000], ['F', 5250]
  ];
  const rows = fixtures.map(([name, count], index) => [
    `https://team-${name.toLowerCase()}.example.invalid`,
    `TEAM ${name}`,
    count,
    count * BOOKING_PRICE_JPY,
    'PROVISIONAL',
    'load-k6-' + String(index + 1).padStart(32, '0')
  ]);
  return '\uFEFF' + [HEADER, ...rows].map(row => row.join('\t')).join('\n') + '\n';
}

const EXCEL_COLUMNS = [
  ['excelPerformanceScore', 'Excel性能得点', 40],
  ['incidentScore', '障害対応得点', 40],
  ['uiScore', 'UI/UX得点', 20],
  ['excelTotalScore', 'Excel総合得点', 100],
  ['overallRank', 'Excel総合順位']
];

function excelNumber(value, [property, label, scoreMaximum], teamCount) {
  const text = value == null ? '' : String(value).trim();
  if (text === '') return null;
  if (property === 'overallRank') {
    const rank = integer(text, label);
    if (rank < 1 || rank > teamCount) throw new Error(`${label}は1〜${teamCount}位で入力してください。`);
    return rank;
  }
  const score = Number(text);
  if (!/^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/iu.test(text) || score > scoreMaximum) {
    throw new Error(`${label}は0〜${scoreMaximum}点で入力してください。`);
  }
  return score;
}

export function parseExcelTsv(text, ranking) {
  checkTsvSize(text);
  const rows = readLines(text);
  if (rows[0] && matchesHeader(rows[0].fields, EXCEL_HEADER)) rows.shift();
  if (!rows.length) throw new Error('Excelのデータ行がありません。');

  const names = new Set(ranking.map(row => row.group_name));
  const records = Object.create(null);
  for (const { fields, line } of rows) {
    try {
      const [name, ...values] = fields;
      if (fields.length !== EXCEL_HEADER.length) throw new Error('Excelの列数が6列ではありません。');
      if (!names.has(name)) throw new Error('result.tsvに一致するグループ名がありません。');
      if (Object.hasOwn(records, name)) throw new Error('グループ名が重複しています。');
      records[name] = Object.fromEntries(EXCEL_COLUMNS.map((column, index) => [
        column[0], excelNumber(values[index], column, names.size)
      ]));
    } catch (error) {
      throw new Error(`${line}行目 ${error.message}`, { cause: error });
    }
  }
  return records;
}

function isDifferent(calculated, official) {
  if (calculated == null || official == null) return false;
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(calculated), Math.abs(official)) * 4;
  return Math.abs(calculated - official) > tolerance;
}

export function summarizeOverall(ranking, records = {}) {
  const differences = [];
  const errors = [];

  const rows = ranking.map(team => {
    const record = Object.hasOwn(records, team.group_name) ? records[team.group_name] : {};
    const fields = Object.fromEntries(EXCEL_COLUMNS.map(column => {
      const [key] = column;
      try {
        return [key, excelNumber(record?.[key], column, ranking.length)];
      } catch (error) {
        errors.push({ group_name: team.group_name, field: key, message: error.message });
        return [key, null];
      }
    }));
    const { excelPerformanceScore, incidentScore, uiScore, excelTotalScore } = fields;
    const totalPreview = team.performanceScore != null && incidentScore != null && uiScore != null
      ? team.performanceScore + incidentScore + uiScore
      : null;
    if (isDifferent(team.performanceScore, excelPerformanceScore)) differences.push({
      group_name: team.group_name, field: 'performance', calculated: team.performanceScore, official: excelPerformanceScore
    });
    if (isDifferent(totalPreview, excelTotalScore)) differences.push({
      group_name: team.group_name, field: 'total', calculated: totalPreview, official: excelTotalScore
    });
    return { ...team, ...fields, totalPreview };
  });

  const allOfficial = rows.length > 0 && rows.every(row => row.totalPreview != null &&
    row.excelPerformanceScore != null && row.excelTotalScore != null && row.overallRank != null);
  const ready = allOfficial && rows.some(row => row.overallRank === 1) && errors.length === 0;
  const ordered = ready ? [...rows].sort((a, b) => a.overallRank - b.overallRank) : [];
  const reason = ready ? '' : allOfficial && !errors.length
    ? 'Excel確定順位に1位がありません。'
    : 'Excel確定の性能・障害対応・UI/UX・総合得点と総合順位を全チーム分入力してください。';

  return {
    ready,
    rows,
    ranking: ordered,
    champions: ordered.filter(row => row.overallRank === 1),
    differences,
    errors,
    reason
  };
}

export function buildSnapshot({ tsv, overallRecords = null }) {
  const performance = summarizeFromTsv(tsv);
  if (!performance.ready) throw new Error(performance.reason);

  const originalIndices = new Map(performance.rows.map((row, index) => [row.group_name, index]));
  const teams = performance.ranking.map(team => ({
    groupName: team.group_name,
    rank: team.rank,
    successCount: team.success_count,
    revenue: team.revenue_jpy,
    performanceScore: team.performanceScore,
    originalIndex: originalIndices.get(team.group_name)
  }));

  let overall = null;
  if (overallRecords != null) {
    if (!performance.pointsReady) throw new Error('性能得点が確定していません。');
    if (typeof overallRecords !== 'object' || Array.isArray(overallRecords)) {
      throw new Error('総合得点の形式が不正です。');
    }
    for (const name of Object.keys(overallRecords)) {
      if (!originalIndices.has(name)) throw new Error(`result.tsvに一致するグループ名がありません（${name}）。`);
    }

    const summary = summarizeOverall(performance.ranking, overallRecords);
    if (!summary.ready) throw new Error(summary.reason);
    overall = summary.ranking.map(team => ({
      groupName: team.group_name,
      rank: team.overallRank,
      performanceScore: team.excelPerformanceScore,
      incidentScore: team.incidentScore,
      uiScore: team.uiScore,
      totalScore: team.excelTotalScore
    }));

    for (let index = 1; index < overall.length; index++) {
      const previous = overall[index - 1];
      const current = overall[index];
      if (previous.totalScore < current.totalScore ||
          (previous.rank === current.rank && previous.totalScore !== current.totalScore)) {
        throw new Error('総合得点と確定順位が矛盾しています。');
      }
    }
  }

  return { teamCount: performance.teamCount, teams, overall, staticOnly: !performance.pointsReady };
}
