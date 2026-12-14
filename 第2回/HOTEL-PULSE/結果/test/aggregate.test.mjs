import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SCORE_WEIGHTS,
  buildSnapshot,
  makeDemoSources,
  parseIncidentTsv,
  parsePerformanceTsv,
  parseUiuxTsv
} from '../dist/aggregate.mjs';
import { getFrameRows } from '../dist/ranking-frames.mjs';
import { BOOKING_PRICE_JPY, HEADER, MAX_BYTES } from '../dist/scoring.mjs';

function tsv(header, rows) {
  return [header, ...rows].map(row => row.join('\t')).join('\n');
}

function makeSources(teams) {
  return {
    performanceTsv: tsv(HEADER, teams.map(({ id, bookings = 1, status = 'PROVISIONAL' }, index) => [
      `https://test-team-${index + 1}.example.invalid`,
      id,
      bookings ?? '',
      bookings == null ? '' : bookings * BOOKING_PRICE_JPY,
      status,
      status ? `load-k6-${String(index + 1).padStart(32, '0')}` : ''
    ])),
    incidentTsv: tsv(['チームID', '障害成功件数', '障害数'],
      teams.map(({ id, incident = 2, incidents = 3 }) => [id, incident, incidents])),
    uiuxTsv: tsv(['チームID', 'UI/UX点数', 'MAX点数'],
      teams.map(({ id, ui = '7.25', uiMax = '10.00' }) => [id, ui, uiMax]))
  };
}

function leaderIds(snapshot, rank) {
  return snapshot.teams.filter(team => team[rank] === 1).map(team => team.teamId);
}

test('6チームの指定サンプルで部門首位、加算ごとの首位と総合結果が一致する', () => {
  const snapshot = buildSnapshot(makeDemoSources());
  assert.equal(snapshot.schemaVersion, 2);
  assert.equal(snapshot.teamCount, 6);
  assert.equal(snapshot.maxRevenue, 100_000_000);
  assert.equal(snapshot.allZeroPerformance, false);
  assert.deepEqual(snapshot.weights, SCORE_WEIGHTS);
  assert.deepEqual(snapshot.weights, { performance: 40, incident: 40, uiux: 20 });
  assert.deepEqual(snapshot.precisionNotes, []);
  const ordered = snapshot.teams.toSorted((a, b) => a.overallRank - b.overallRank);
  assert.deepEqual(ordered.map(team =>
    [team.overallRank, team.teamId, team.performanceScore, team.incidentScore, team.uiScore, team.totalScore]), [
    [1, '5', 28, 38, 20, 86],
    [2, '3', 34, 32, 18, 84],
    [3, '1', 30, 40, 12, 82],
    [4, '6', 21, 35, 16, 72],
    [5, '4', 26, 30, 15, 71],
    [6, '2', 40, 18, 10, 68]
  ]);
  assert.deepEqual(leaderIds(snapshot, 'performanceRank'), ['2']);
  assert.deepEqual(leaderIds(snapshot, 'incidentRank'), ['1']);
  assert.deepEqual(leaderIds(snapshot, 'uiRank'), ['5']);
  assert.deepEqual(leaderIds(snapshot, 'afterIncidentRank'), ['1']);
  assert.deepEqual(leaderIds(snapshot, 'overallRank'), ['5']);
  assert.deepEqual(Object.keys(snapshot.teams[0]).sort(), [
    'afterIncidentRank', 'afterIncidentScore', 'groupName', 'incidentCount', 'incidentRank', 'incidentScore',
    'incidentSuccess', 'originalIndex', 'overallRank', 'performanceRank', 'performanceScore', 'revenue',
    'successCount', 'teamId', 'totalScore', 'uiRank', 'uiScore', 'uiuxMax', 'uiuxRaw'
  ]);
  assert.doesNotMatch(JSON.stringify(snapshot), /site_url|run_id|example\.invalid|load-k6|PROVISIONAL/);
});

test('3部門と総合の各首位がすべて別チームにもなる', () => {
  const input = makeDemoSources();
  input.uiuxTsv = input.uiuxTsv.replace('5\t40\t40', '5\t39\t40').replace('6\t32\t40', '6\t40\t40');
  const snapshot = buildSnapshot(input);
  assert.deepEqual(['performanceRank', 'incidentRank', 'uiRank', 'overallRank'].map(rank =>
    leaderIds(snapshot, rank)), [['2'], ['1'], ['6'], ['5']]);
});

for (const teamCount of [1, 2, 6, 8, 12, 30, 50, 100]) {
  test(`3種類のTSVが${teamCount}チーム分ある場合に自動集計する`, () => {
    const input = makeSources(Array.from({ length: teamCount }, (_, index) => ({
      id: `TEAM ${index + 1}`,
      bookings: index + 1
    })));
    const snapshot = buildSnapshot(input);
    assert.equal(snapshot.teamCount, teamCount);
    assert.equal(snapshot.teams.length, teamCount);
    assert.deepEqual(leaderIds(snapshot, 'overallRank'), [`TEAM ${teamCount}`]);
    assert.ok(snapshot.teams.every(team => team.groupName === team.teamId));
  });
}

test('行順で結合せず、BOM・CRLF・完全な空行・Excel形式の引用符を受け付ける', () => {
  const input = makeSources([
    { id: '001', bookings: 7, incident: 3, ui: '5' },
    { id: 'TEAM A', bookings: 1, incident: 0, ui: '2' },
    { id: '88', bookings: 6, incident: 2, ui: '4' }
  ]);
  const expected = buildSnapshot(input);
  const reordered = Object.fromEntries(Object.entries(input).map(([key, value]) => {
    const [header, ...rows] = value.split('\n');
    const quotedRows = rows.toReversed().map(row => row.split('\t').map(value => `"${value}"`).join('\t'));
    return [key, '\uFEFF' + [header, ...quotedRows, '', ''].join('\r\n')];
  }));
  const actual = buildSnapshot(reordered);
  const byId = snapshot => Object.fromEntries(snapshot.teams.map(({ originalIndex, ...team }) => [team.teamId, team]));
  assert.deepEqual(byId(actual), byId(expected));
  assert.deepEqual(actual.teams.map(team => [team.teamId, team.originalIndex]), [['88', 0], ['TEAM A', 1], ['001', 2]]);
});

test('異なる行順の部門TSVをチームIDで結合し、非連番のIDをresult.tsvの順で表示する', () => {
  const input = makeSources([
    { id: '43', bookings: 20, incident: 1, incidents: 4, ui: '2' },
    { id: '001', bookings: 5, incident: 3, incidents: 4, ui: '7' },
    { id: '7', bookings: 10, incident: 4, incidents: 4, ui: '10' }
  ]);
  const [incidentHeader, incidentFirst, incidentSecond, incidentThird] = input.incidentTsv.split('\n');
  const [uiHeader, uiFirst, uiSecond, uiThird] = input.uiuxTsv.split('\n');
  const snapshot = buildSnapshot({
    ...input,
    incidentTsv: [incidentHeader, incidentThird, incidentFirst, incidentSecond].join('\n'),
    uiuxTsv: [uiHeader, uiSecond, uiThird, uiFirst].join('\n')
  });

  assert.deepEqual(snapshot.teams.map(team =>
    [team.teamId, team.originalIndex, team.incidentSuccess, team.uiuxRaw]), [
    ['43', 0, 1, '2'],
    ['001', 1, 3, '7'],
    ['7', 2, 4, '10']
  ]);
  const rows = getFrameRows(snapshot, { scene: 'overall-total', phase: 'complete', progress: 1 });
  assert.deepEqual(rows.map(row => [row.teamId, row.value, row.rank]),
    [['43', 54, 2], ['001', 54, 2], ['7', 80, 1]]);
});

test('不足と余分のIDを部門ごとにまとめて報告し、ID表記の大小・先頭ゼロを保つ', () => {
  const input = makeSources([{ id: '001' }, { id: 'Team A' }]);
  const incidentTsv = input.incidentTsv.replace('\n001\t', '\n1\t');
  const uiuxTsv = input.uiuxTsv.replace('\nTeam A\t', '\nteam a\t');
  assert.throws(() => buildSnapshot({ ...input, incidentTsv, uiuxTsv }),
    /incident_result\.tsv.*不足\[001\].*余分\[1\].*uiux_result\.tsv.*不足\[Team A\].*余分\[team a\]/);
  const onlyFirstIncident = incidentTsv.split('\n').slice(0, 2).join('\n');
  assert.throws(() => buildSnapshot({ ...input, incidentTsv: onlyFirstIncident }), /不足\[001、Team A\]/);
});

test('3ファイルの重複、ヘッダー違い、列数違い、見えない余分列を拒否する', () => {
  const input = makeSources([{ id: 'Team A' }, { id: 'Team B' }]);
  const performanceDuplicate = input.performanceTsv.replace('\tTeam B\t', '\ttEaM a\t');
  assert.throws(() => parsePerformanceTsv(performanceDuplicate), /result\.tsv.*グループ名が重複/);
  for (const [source, parse] of [[input.incidentTsv, parseIncidentTsv], [input.uiuxTsv, parseUiuxTsv]]) {
    assert.throws(() => parse(source.replace('\nTeam B\t', '\nTeam A\t')), /チームID「Team A」が重複/);
    assert.throws(() => parse(source.replace(/^チームID/u, 'チーム名')), /ヘッダーが一致/);
    assert.throws(() => parse(source + '\t'), /列数またはチームIDが不正/);
    assert.throws(() => parse(source + '\n\t\t'), /列数またはチームIDが不正/);
    assert.throws(() => parse(source.split('\n')[0]), /データ行がありません/);
  }
});

test('障害対応の0件とUI/UXの0点を取り込み、空欄と異なる扱いにする', () => {
  const input = makeSources([{ id: '0', incident: 0, ui: '0.00' }]);
  assert.deepEqual(parseIncidentTsv(input.incidentTsv), [{ teamId: '0', incidentSuccess: 0, incidentCount: 3 }]);
  assert.deepEqual(parseUiuxTsv(input.uiuxTsv), [{ teamId: '0', uiuxRaw: '0.00', uiuxMax: '10.00' }]);
  const [result] = buildSnapshot(input).teams;
  assert.deepEqual([result.incidentScore, result.uiScore, result.totalScore], [0, 0, 40]);
  assert.throws(() => buildSnapshot({ ...input, incidentTsv: input.incidentTsv.replace('\n0\t0\t', '\n0\t\t') }),
    /incident_result\.tsvのチームID「0」が未採点/);
  assert.throws(() => buildSnapshot({ ...input, uiuxTsv: input.uiuxTsv.replace('\n0\t0.00\t', '\n0\t\t') }),
    /uiux_result\.tsvのチームID「0」が未採点/);
});

test('全チーム売上ゼロでも各性能得点を0として総合発表を続ける', () => {
  const snapshot = buildSnapshot(makeSources([
    { id: '88', bookings: 0, incident: 11, incidents: 16, ui: '6.25', uiMax: '12.5' },
    { id: '99', bookings: 0, incident: 0, incidents: 24, ui: '7.5', uiMax: '12.5' }
  ]));
  assert.equal(snapshot.allZeroPerformance, true);
  assert.equal(snapshot.maxRevenue, 0);
  assert.deepEqual(snapshot.teams.map(team => [team.performanceScore, team.performanceRank]), [[0, 1], [0, 1]]);
  assert.deepEqual(snapshot.teams.map(team => [team.incidentScore, team.uiScore, team.totalScore, team.overallRank]),
    [[27.5, 10, 37.5, 1], [0, 12, 12, 2]]);
});

test('全得点が0点でも各部門と総合でTSV順、0点、同順位を維持する', () => {
  const snapshot = buildSnapshot(makeSources([
    { id: '42', bookings: 0, incident: 0, ui: '0' },
    { id: '001', bookings: 0, incident: 0, ui: '0' }
  ]));
  for (const scene of ['performance-race', 'performance-score', 'incident-race', 'uiux-race', 'overall-total']) {
    const rows = getFrameRows(snapshot, { scene, phase: 'complete', progress: 1 });
    assert.deepEqual(rows.map(row => [row.teamId, row.value, row.displayValue, row.rank]),
      [['42', 0, 0, 1], ['001', 0, 0, 1]], scene);
    assert.ok(rows.every(row => row.maximum > 0), scene);
  }
});

test('不正な障害、UI/UX値と性能未確定のチームを拒否する', () => {
  for (const incident of [-1, 1.5, 4, 9_007_199_254_740_992]) {
    assert.throws(() => parseIncidentTsv(makeSources([{ id: '1', incident }]).incidentTsv), /障害/);
  }
  assert.throws(() => parseIncidentTsv(makeSources([{ id: '1', incident: 0, incidents: 0 }]).incidentTsv), /障害数は1以上/);
  for (const ui of ['-1', '11', '1e0', '1.', '1.0.0', '0.' + '1'.repeat(29)]) {
    assert.throws(() => parseUiuxTsv(makeSources([{ id: '1', ui }]).uiuxTsv), /UI\/UX点数/);
  }
  assert.throws(() => parseUiuxTsv(makeSources([{ id: '1', ui: '0', uiMax: '0' }]).uiuxTsv), /MAX点数は0より大きく/);
  assert.throws(() => buildSnapshot(makeSources([
    { id: '88', bookings: null, status: 'INVALID' },
    { id: '99', bookings: null, status: '' }
  ])), /88（無効）.*99（未計測）/);
});

test('既存の1 MiBの上限を3ファイルに適用する', () => {
  const oversize = '界'.repeat(Math.ceil(MAX_BYTES / 3));
  for (const [filename, parse] of [
    ['result.tsv', parsePerformanceTsv],
    ['incident_result.tsv', parseIncidentTsv],
    ['uiux_result.tsv', parseUiuxTsv]
  ]) {
    assert.throws(() => parse(oversize), error => error.message.includes(filename) && /1 MB/.test(error.message));
  }
});

test('有理数の厳密な同点を部門と総合で保持し、同率の後の順位を飛ばす', () => {
  const snapshot = buildSnapshot(makeSources([
    { id: '先着', incident: 1, incidents: 3, ui: '1.00', uiMax: '3' },
    { id: '僅差', incident: 1, incidents: 6, ui: '2.00', uiMax: '3.00' },
    { id: '同率', incident: 2, incidents: 6, ui: '2', uiMax: '6' },
    { id: '別順位', bookings: 0, incident: 0, ui: '0' }
  ]));
  assert.deepEqual(leaderIds(snapshot, 'performanceRank'), ['先着', '僅差', '同率']);
  assert.deepEqual(leaderIds(snapshot, 'incidentRank'), ['先着', '同率']);
  assert.deepEqual(leaderIds(snapshot, 'overallRank'), ['先着', '僅差', '同率']);
  assert.deepEqual(snapshot.teams.map(team => [team.totalScore, team.overallRank]), [[60, 1], [60, 1], [60, 1], [0, 4]]);
  assert.deepEqual(snapshot.precisionNotes, []);
});

test('2桁表示とNumberへの変換で消える差でも正しい順位を返し、精度注記が付く', () => {
  const snapshot = buildSnapshot(makeSources([
    { id: '先の行', ui: '18.00000000000000000000000000', uiMax: '20' },
    { id: '後の行', ui: '18.00000000000000000000000001', uiMax: '20' }
  ]));
  assert.deepEqual(snapshot.teams.map(team => team.uiScore), [18, 18]);
  assert.deepEqual(snapshot.teams.map(team => team.uiRank), [2, 1]);
  assert.deepEqual(snapshot.teams.map(team => team.overallRank), [2, 1]);
  assert.deepEqual(snapshot.precisionNotes, ['uiScore', 'totalScore']);
});

test('上限に限りなく近い値をNumberにしても満点を超えず、正式な順位差を保つ', () => {
  const maximum = 10_000_000_000_000_000_000_000_000_000n + 8n * 3_333_333_444_477n;
  const snapshot = buildSnapshot(makeSources([
    { id: '僅差', incident: 1, incidents: 1, ui: String(maximum - 1n), uiMax: String(maximum) },
    { id: '満点', incident: 1, incidents: 1, ui: String(maximum), uiMax: String(maximum) }
  ]));
  assert.deepEqual(snapshot.teams.map(team => [team.uiScore, team.totalScore, team.uiRank, team.overallRank]),
    [[20, 100, 2, 2], [20, 100, 1, 1]]);
  assert.deepEqual(snapshot.precisionNotes, ['uiScore', 'totalScore']);
});

test('1万・10万・100万を超える予約と安全な整数範囲の大きな売上を保持する', () => {
  const totals = [10_001, 100_001, 1_000_001, Math.floor(Number.MAX_SAFE_INTEGER / BOOKING_PRICE_JPY)];
  const snapshot = buildSnapshot(makeSources(totals.map((bookings, index) => ({ id: index + 1, bookings }))));
  assert.deepEqual(snapshot.teams.map(team => team.successCount), totals);
  assert.deepEqual(snapshot.teams.map(team => team.revenue), totals.map(value => value * BOOKING_PRICE_JPY));
  assert.equal(snapshot.teams.at(-1).performanceScore, 40);
});
