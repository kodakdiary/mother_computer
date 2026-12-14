import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOOKING_PRICE_JPY,
  EXCEL_HEADER,
  HEADER,
  MAX_BYTES,
  buildSnapshot,
  importResultFile,
  makeDemoTsv,
  parseExcelTsv,
  parseResultTsv,
  readResultFile,
  readTsv,
  resultTsvExceedsLimit,
  summarize,
  summarizeFromTsv,
  summarizeOverall
} from '../dist/scoring.mjs';

const id = number => 'load-k6-' + String(number).padStart(32, '0');

function makeRow(index, count, status = 'PROVISIONAL', name = `Team ${index}`) {
  const hasScore = count != null && (status === 'VERIFIED' || status === 'PROVISIONAL');
  return [
    `https://team-${index}.example.invalid`,
    name,
    hasScore ? String(count) : '',
    hasScore ? String(count * BOOKING_PRICE_JPY) : '',
    status,
    status ? id(index) : ''
  ];
}

function pack(rows, { header = HEADER, newline = '\r\n', bom = true } = {}) {
  return (bom ? '\uFEFF' : '') + [header, ...rows].map(row => row.join('\t')).join(newline) + newline;
}

const fullRows = [100, 75, 75, 50, 10, 0].map((count, index) => makeRow(index + 1, count));

test('BOMあり・なしとLF・CRLFを読み込み、同順位の次を飛ばす', () => {
  for (const bom of [true, false]) {
    for (const newline of ['\n', '\r\n']) {
      const result = summarize(parseResultTsv(pack(fullRows, { newline, bom })));
      assert.equal(result.ready, true);
      assert.equal(result.pointsReady, true);
      assert.equal(result.scoredCount, 6);
      assert.deepEqual(result.ranking.map(row => row.rank), [1, 2, 2, 4, 5, 6]);
      assert.deepEqual(result.ranking.map(row => row.performanceScore), [40, 30, 30, 20, 4, 0]);
      assert.equal(result.ranking[5].success_count, 0);
      assert.equal(result.ranking[5].revenue_jpy, 0);
    }
  }
});

test('Python csv.writerの引用符に対応し、グループ名を文字列で保持する', () => {
  const longName = '東京都予約システム開発共同チーム'.repeat(12);
  const rows = parseResultTsv(pack([
    makeRow(1, 9, 'VERIFIED', '"Team ""A"""'),
    makeRow(2, 2, 'VERIFIED', '007'),
    makeRow(3, 1, 'VERIFIED', longName),
    makeRow(4, 1, 'VERIFIED', '<script>チーム名</script>')
  ]));
  assert.deepEqual(rows.map(row => row.group_name), ['Team "A"', '007', longName, '<script>チーム名</script>']);
  assert.deepEqual(readTsv('a\tb\t"c\td"\r\n"e\nf"\tg\th'), [
    ['a', 'b', 'c\td'], ['e\nf', 'g', 'h']
  ]);
  assert.throws(() => parseResultTsv(pack([makeRow(1, 1, 'VERIFIED', '"Team\tA"')])), /グループ名/);
});

test('不正なヘッダー、行の列数、不正な引用符を拒否する', () => {
  assert.throws(() => parseResultTsv(pack(fullRows, { header: ['site_url', 'group_name', 'bearer_token'] })), /6列のヘッダー/);
  assert.throws(() => parseResultTsv(pack(fullRows, { header: [...HEADER.slice(0, 5), 'id'] })), /6列のヘッダー/);
  assert.throws(() => parseResultTsv(pack([])), /データ行/);
  assert.throws(() => parseResultTsv(pack([fullRows[0].slice(0, 5)])), /2行目.*6列/);
  assert.throws(() => parseResultTsv(pack([[...fullRows[0], '余分']])), /2行目.*6列/);
  assert.throws(() => parseResultTsv(pack([makeRow(1, 1, 'VERIFIED', 'Team "A"')])), /引用符/);
  assert.throws(() => parseResultTsv(pack([makeRow(1, 1, 'VERIFIED', '"Team A')])), /閉じ.*いません/);
  assert.throws(() => parseResultTsv(pack([makeRow(1, 1, 'VERIFIED', '"Team A"X')])), /閉じ引用符の後/);
});

test('グループ名と正規化後のURLの重複を検出する', () => {
  assert.throws(() => parseResultTsv(pack([fullRows[0], makeRow(2, 1, 'VERIFIED', 'tEAM 1')])), /グループ名が重複/);
  const differentSpelling = ['https://TEAM-1.example.invalid:443/', ...fullRows[1].slice(1)];
  assert.throws(() => parseResultTsv(pack([fullRows[0], differentSpelling])), /URLが重複/);
});

test('URLの通信を行わず、無効な形式を拒否する', () => {
  for (const url of [
    'https:///example.invalid',
    'https://user@example.invalid',
    'https://example.invalid/?x=1',
    'https://example.invalid/#x',
    'https://example.invalid/ a',
    'https://example.invalid:70000',
    'file:///secret.tsv'
  ]) {
    assert.throws(() => parseResultTsv(pack([[url, ...fullRows[0].slice(1)]])), /URLの形式/);
  }
});

test('採点ステータス、不正なrun_id、成立件数と売上の不一致を拒否する', () => {
  const change = (row, field, value) => row.map((current, index) => index === field ? value : current);
  for (const status of ['verified', 'UNKNOWN']) {
    assert.throws(() => parseResultTsv(pack([change(fullRows[0], 4, status)])), /score_status/);
  }
  for (const status of ['VERIFIED', 'PROVISIONAL', 'INVALID']) {
    for (const bad of ['', id(1).slice(1), 'load-k6-' + 'A'.repeat(32)]) {
      const row = makeRow(1, status === 'PROVISIONAL' && bad === '' ? null : 10, status);
      assert.throws(() => parseResultTsv(pack([change(row, 5, bad)])), /run_id/);
    }
  }
  assert.throws(() => parseResultTsv(pack([change(makeRow(1, 0, ''), 5, id(1))])), /run_id/);
  assert.throws(() => parseResultTsv(pack([change(fullRows[0], 3, '123')])), /売上が一致/);
  for (const value of ['', '-1', '1.2', '+1', '1e2', '9007199254740992']) {
    assert.throws(() => parseResultTsv(pack([change(fullRows[0], 2, value)])), /成立件数/);
  }
  for (const status of ['INVALID', '']) {
    for (const column of [2, 3]) {
      assert.throws(() => parseResultTsv(pack([change(makeRow(1, 0, status), column, '0')])), /空欄/);
    }
  }
  assert.throws(() => parseResultTsv(pack([change(fullRows[0], 3, '')])), /売上/);
  assert.throws(() => parseResultTsv(pack([change(fullRows[0], 2, '')])), /成立件数/);
});

test('現行ランナーの実行待ちと無効を順位から外し、0件を有効な結果として扱う', () => {
  const rows = parseResultTsv(pack([
    makeRow(1, 0, 'PROVISIONAL', '88'),
    makeRow(2, null, 'PROVISIONAL'),
    makeRow(3, null, 'INVALID'),
    makeRow(4, null, '', '99'),
    makeRow(5, 5, 'PROVISIONAL')
  ], { newline: '\n' }));
  const result = summarize(rows);
  assert.equal(rows[0].success_count, 0);
  assert.equal(rows[1].success_count, null);
  assert.equal(result.ready, false);
  assert.equal(result.pointsReady, false);
  assert.equal(result.teamCount, 5);
  assert.equal(result.scoredCount, 2);
  assert.match(result.reason, /集計済みは2 \/ 5チーム/);
  assert.match(result.reason, /Team 2（未計測）.*Team 3（無効）.*99（未計測）/);
  assert.deepEqual(result.counts, { VERIFIED: 0, PROVISIONAL: 3, INVALID: 1, unmeasured: 1 });
  assert.deepEqual(result.ranking.map(row => [row.group_name, row.rank, row.performanceScore]), [
    ['Team 5', 1, null], ['88', 2, null]
  ]);
  assert.deepEqual(result.pending.map(row => row.group_name), ['Team 2', 'Team 3', '99']);
  assert.deepEqual(result.champions, []);
  assert.deepEqual(summarize(rows.slice(1, 4)).ranking, []);
});

test('旧6列の売上名と確定済みデータ、旧3列から移した実行IDのない暫定スコアを読み込む', () => {
  const legacyHeader = HEADER.map(column => column === 'revenue_jpy' ? 'verified_revenue_jpy' : column);
  const carried = makeRow(3, 4);
  carried[5] = '';
  const rows = parseResultTsv(pack([
    makeRow(1, 10, 'VERIFIED'),
    makeRow(2, null, 'PROVISIONAL'),
    carried
  ], { header: legacyHeader }));
  assert.deepEqual(rows.map(row => [row.score_status, row.success_count, row.revenue_jpy, row.run_id]), [
    ['VERIFIED', 10, 100_000, id(1)],
    ['PROVISIONAL', null, null, id(2)],
    ['PROVISIONAL', 4, 40_000, '']
  ]);
  assert.deepEqual(summarize(rows).ranking.map(row => row.group_name), ['Team 1', 'Team 3']);
});

test('最高売上0円の場合は正式結果を発表し、性能得点と優勝を確定しない', () => {
  const tsv = pack(fullRows.map((_, index) => makeRow(index + 1, 0)));
  const zero = summarizeFromTsv(tsv);
  assert.equal(zero.ready, true);
  assert.equal(zero.pointsReady, false);
  assert.equal(zero.teamCount, 6);
  assert.equal(zero.totalCount, 0);
  assert.equal(zero.totalRevenue, 0);
  assert.match(zero.reason, /0円/);
  assert.ok(zero.ranking.every(row => row.performanceScore === null));
  assert.deepEqual(zero.champions, []);
  const snapshot = buildSnapshot({ tsv });
  assert.equal(snapshot.staticOnly, true);
  assert.equal(snapshot.teams.length, 6);
  assert.ok(snapshot.teams.every(team => team.rank === 1 && team.performanceScore === null));
});

test('同率首位を入力順で全員返し、計算値を丸めない', () => {
  const rows = parseResultTsv(pack([
    makeRow(1, 3, 'VERIFIED', 'Z'),
    makeRow(2, 3, 'VERIFIED', 'A'),
    makeRow(3, 1, 'VERIFIED', 'M')
  ]));
  const result = summarize(rows);
  assert.deepEqual(result.champions.map(row => row.group_name), ['Z', 'A']);
  assert.deepEqual(result.ranking.map(row => row.rank), [1, 1, 3]);
  assert.equal(result.ranking[2].performanceScore, 40 * (1 / 3));
});

test('ファイル原文の保持、UTF-8とsetting.tsv拒否を検証する', async () => {
  const original = pack(fullRows);
  const file = new Blob([original]);
  assert.equal(await readResultFile(file), original);
  assert.equal((await importResultFile(file)).length, 6);
  const badEncoding = new Blob([Uint8Array.of(0xc3, 0x28)]);
  await assert.rejects(importResultFile(badEncoding), /UTF-8/);
  const settingsFile = { name: 'setting.tsv', arrayBuffer: () => assert.fail('読み込まれた') };
  await assert.rejects(importResultFile(settingsFile), /result.tsv/);
});

test('UTF-8の入力量を1 MiBに制限し、境界までは読み込める', async () => {
  const tsv = pack(fullRows);
  const boundary = tsv + '\n'.repeat(MAX_BYTES - new TextEncoder().encode(tsv).byteLength);
  const over = boundary + '\n';
  const multibyte = '界'.repeat(Math.ceil(MAX_BYTES / 3));
  assert.equal(resultTsvExceedsLimit(boundary), false);
  assert.equal(resultTsvExceedsLimit(over), true);
  assert.equal(resultTsvExceedsLimit(multibyte), true);
  assert.equal(summarizeFromTsv(boundary).teamCount, 6);
  assert.equal(await readResultFile(new Blob([boundary])), boundary);
  await assert.rejects(readResultFile({
    size: MAX_BYTES + 1,
    arrayBuffer: () => assert.fail('上限を超えたファイルが読み込まれた')
  }), /1 MB/);
  assert.throws(() => summarizeFromTsv(over), /1 MB/);
  assert.throws(() => summarizeFromTsv(multibyte), /1 MB/);
  assert.throws(() => parseExcelTsv(over, []), /1 MB/);
});

test('リハーサルデータが現行ランナーと同じTSV形式で6チームを含む', () => {
  const rows = parseResultTsv(makeDemoTsv());
  const demo = summarize(rows);
  assert.equal(rows.length, 6);
  assert.ok(rows.every(row => row.score_status === 'PROVISIONAL'));
  assert.equal(demo.pointsReady, true);
  assert.equal(demo.champions[0].group_name, 'TEAM B');
  assert.equal(demo.champions[0].revenue_jpy, 100_000_000);
});

test('Excel確定値をチーム名で対応付け、同率首位と得点差を保持する', () => {
  const ranking = summarize(parseResultTsv(pack([
    makeRow(1, 10, 'VERIFIED', '003'),
    makeRow(2, 3, 'VERIFIED', '__proto__')
  ]))).ranking;
  const records = parseExcelTsv(pack([
    ['__proto__', '12.01', '40', '20', '72', '1'],
    ['003', '40', '31', '0', '72', '1']
  ], { header: EXCEL_HEADER }), ranking);
  assert.equal(Object.getPrototypeOf(records), null);
  const overall = summarizeOverall(ranking, records);
  assert.equal(overall.ready, true);
  assert.deepEqual(overall.champions.map(row => row.group_name), ['003', '__proto__']);
  assert.equal(overall.rows[0].totalPreview, 71);
  assert.equal(overall.rows[0].uiScore, 0);
  assert.deepEqual(overall.differences.map(row => row.field), ['total', 'performance']);
});

test('Excel未入力欄を0にせず、得点範囲や公式順位の欠落を検証する', () => {
  const ranking = summarize(parseResultTsv(pack(fullRows))).ranking;
  const name = ranking[0].group_name;
  assert.throws(() => parseExcelTsv(`${name}\t41\t\t0\t41\t1`, ranking), /Excel性能得点/);
  assert.throws(() => parseExcelTsv(`${name}\t40\t\t0\t40\t7`, ranking), /Excel総合順位/);
  assert.throws(() => parseExcelTsv('Unknown\t40\t40\t20\t100\t1', ranking), /グループ名/);
  assert.throws(() => parseExcelTsv(Array(2).fill(`${name}\t40\t40\t20\t100\t1`).join('\n'), ranking), /重複/);
  const partial = summarizeOverall(ranking, parseExcelTsv(`${name}\t40\t\t0\t40\t1`, ranking));
  assert.equal(partial.rows[0].incidentScore, null);
  assert.equal(partial.rows[0].totalPreview, null);
  assert.equal(partial.ready, false);
  assert.deepEqual(partial.champions, []);
  const invalid = summarizeOverall(ranking, { [name]: { incidentScore: -1 } });
  assert.equal(invalid.errors[0].field, 'incidentScore');
});

test('Excel確定性能得点がなければ総合プレビューだけを計算する', () => {
  const ranking = summarize(parseResultTsv(pack([fullRows[0]]))).ranking;
  const name = ranking[0].group_name;
  const preview = summarizeOverall(ranking, parseExcelTsv(`${name}\t\t1e-8\t0\t40.00000001\t1`, ranking));
  assert.equal(preview.rows[0].totalPreview, 40.00000001);
  assert.equal(preview.ready, false);
  assert.deepEqual(preview.errors, []);
  assert.deepEqual(preview.champions, []);
});

for (const teamCount of [1, 2, 6, 8, 12, 30, 50, 100]) {
  test(`TSVから${teamCount}チームを自動集計する`, () => {
    const rows = Array.from({ length: teamCount }, (_, index) => makeRow(index + 1, (index + 1) * 1_000));
    const tsv = pack(rows) + '\r\n\r\n';
    const result = summarizeFromTsv(tsv);
    assert.equal(result.teamCount, teamCount);
    assert.equal(result.rows.length, teamCount);
    assert.equal(result.ranking.length, teamCount);
    assert.equal(result.scoredCount, teamCount);
    assert.equal(result.ready, true);
    assert.equal(result.ranking[0].performanceScore, 40);
    assert.equal(result.totalCount, teamCount * (teamCount + 1) * 500);
    assert.equal(result.totalRevenue, result.totalCount * BOOKING_PRICE_JPY);
    assert.equal(buildSnapshot({ tsv }).teamCount, teamCount);
  });
}

test('INVALID・未計測・欠損を対象チーム付きで拒否し、0件の有効チームを数える', () => {
  const incomplete = pack([makeRow(1, 7), makeRow(2, 0), makeRow(3, null, 'INVALID'), makeRow(4, null, '')]);
  const result = summarizeFromTsv(incomplete);
  assert.equal(result.teamCount, 4);
  assert.equal(result.scoredCount, 2);
  assert.equal(result.ready, false);
  assert.throws(() => buildSnapshot({ tsv: incomplete }), /Team 3（無効）.*Team 4（未計測）/);

  const missingRevenue = makeRow(2, 9);
  missingRevenue[3] = '';
  assert.throws(() => buildSnapshot({ tsv: pack([makeRow(1, 7), missingRevenue]) }), /Team 2.*売上/);
  assert.throws(() => summarizeFromTsv(pack([])), /データ行/);
  assert.throws(() => summarizeFromTsv(null), /TSVが指定/);
});

test('集計関数に直接渡した行も採点状態と件数・売上の整合を確認する', () => {
  const [valid] = parseResultTsv(pack([makeRow(1, 2)]));
  const result = summarize([
    valid,
    { ...valid, group_name: '無効', score_status: 'INVALID' },
    { ...valid, group_name: '売上不一致', revenue_jpy: 1_000 },
    { ...valid, group_name: '負の件数', success_count: -1, revenue_jpy: -10_000 },
    { ...valid, group_name: '数値文字列', success_count: '2' }
  ]);
  assert.equal(result.ready, false);
  assert.equal(result.scoredCount, 1);
  assert.deepEqual(result.pending.map(row => row.group_name), ['無効', '売上不一致', '負の件数', '数値文字列']);
});

test('大きな成立件数と集計上限を検証する', () => {
  const bookings = [10_001, 100_001, 1_000_001];
  const tsv = pack(bookings.map((count, index) => makeRow(index + 1, count)));
  const { teams } = buildSnapshot({ tsv });
  assert.deepEqual(teams.map(team => team.successCount), bookings.toReversed());
  assert.deepEqual(teams.map(team => team.revenue), bookings.toReversed().map(count => count * BOOKING_PRICE_JPY));

  const largestSingleCount = Math.floor(Number.MAX_SAFE_INTEGER / BOOKING_PRICE_JPY);
  assert.equal(summarizeFromTsv(pack([makeRow(1, largestSingleCount)])).totalCount, largestSingleCount);
  assert.throws(() => summarizeFromTsv(pack([makeRow(1, largestSingleCount), makeRow(2, 1)])), /合計.*範囲/);
});

test('発表スナップショットに表示対象だけを保存し、旧リハーサルの正式結果を保つ', () => {
  const tsv = makeDemoTsv();
  const snapshot = buildSnapshot({ tsv });
  assert.deepEqual(snapshot.teams.map(team => [team.groupName, team.successCount, team.performanceScore]), [
    ['TEAM B', 10_000, 40],
    ['TEAM C', 8_500, 34],
    ['TEAM A', 7_500, 30],
    ['TEAM E', 7_000, 28],
    ['TEAM D', 6_500, 26],
    ['TEAM F', 5_250, 21]
  ]);
  assert.deepEqual(snapshot.teams.map(team => team.originalIndex), [1, 2, 0, 4, 3, 5]);
  assert.equal(snapshot.overall, null);
  assert.equal(snapshot.staticOnly, false);
  assert.doesNotMatch(JSON.stringify(snapshot), /site_url|run_id|example\.invalid|load-k6|PROVISIONAL/);
});

test('総合は確定値、同点のタイブレークと同順位を維持し、得点と順位の矛盾を拒否する', () => {
  const tsv = pack([makeRow(1, 5), makeRow(2, 4), makeRow(3, 3)]);
  const records = {
    'Team 1': { excelPerformanceScore: 40, incidentScore: 10, uiScore: 5, excelTotalScore: 55, overallRank: 1 },
    'Team 2': { excelPerformanceScore: 32, incidentScore: 19, uiScore: 4, excelTotalScore: 55, overallRank: 2 },
    'Team 3': { excelPerformanceScore: 24, incidentScore: 29, uiScore: 2, excelTotalScore: 55, overallRank: 2 }
  };
  assert.deepEqual(buildSnapshot({ tsv, overallRecords: records }).overall.map(team => [team.rank, team.totalScore]), [
    [1, 55], [2, 55], [2, 55]
  ]);
  records['Team 3'].excelTotalScore = 54;
  assert.throws(() => buildSnapshot({ tsv, overallRecords: records }), /得点と確定順位が矛盾/);
  records['Team 3'].overallRank = 3;
  records['Team 3'].excelTotalScore = 56;
  assert.throws(() => buildSnapshot({ tsv, overallRecords: records }), /得点と確定順位が矛盾/);
  assert.throws(() => buildSnapshot({ tsv, overallRecords: { 'Team 1': records['Team 1'] } }), /全チーム分/);
  assert.throws(() => buildSnapshot({ tsv: pack([makeRow(1, 0)]), overallRecords: records }), /性能得点が確定/);
});
