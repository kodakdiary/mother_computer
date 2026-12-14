import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SALES_SLOTS, scoreSlot, zeroScore, type Day, type OfficialRules } from '../score/official-sales.ts';
import { buildSalesTsv, dailySalesResults, mergeSalesTsv, SALES_RESULT_FILENAME, SALES_TEAMS, SALES_TSV_COLUMNS,
  serializeDailyResult, writeSalesResult, type DailySalesResult } from '../score/sales-report.ts';

const DAYS = [1, 2, 3, 4] as const;
const ceiling = 100_000_000n;
const ceilings = new Map(SALES_SLOTS.map((slot) => [slot.day + ':' + slot.revenueKind, ceiling]));
const rules = { ceilings } as OfficialRules;
const rows = (through: Day): DailySalesResult[] => DAYS.filter((day) => day <= through).flatMap((day) =>
  SALES_TEAMS.map((team) => ({
    team, day, normalRevenueYen: 46_000_000n, saleRevenueYen: day <= 2 ? 0n : 46_000_000n,
    normalScore: scoreSlot(day, 'normal', 46_000_000n, ceiling).score,
    saleScore: day <= 2 ? zeroScore() : scoreSlot(day, 'sale', 46_000_000n, ceiling).score,
  })));
const lines = (content: string) => content.slice(1, -2).split('\r\n');
const cells = (content: string, index: number) => lines(content)[index]!.split('\t');

for (const day of DAYS) {
  test('評価日 ' + day + ' までの日数・7列・BOM・CRLF', () => {
    const content = buildSalesTsv(day, rows(day));
    assert.ok(content.startsWith('\uFEFF'));
    assert.ok(content.endsWith('\r\n'));
    assert.equal(content.replaceAll('\r\n', '').includes('\n'), false);
    assert.deepEqual(cells(content, 0), SALES_TSV_COLUMNS);
    assert.equal(lines(content).length, day * 6 + 1);
    for (const [index, line] of lines(content).slice(1).entries()) {
      const fields = line.split('\t');
      assert.equal(fields.length, 7);
      assert.equal(fields[0], SALES_TEAMS[index % SALES_TEAMS.length]);
      assert.equal(fields[1], Math.floor(index / SALES_TEAMS.length) + 1 + '日目');
      assert.equal(fields[2], '46000000');
      if (index < 2 * SALES_TEAMS.length) {
        assert.equal(fields[3], '0');
        assert.equal(fields[5], '0.000000');
      }
    }
  });
}

test('再実行・順不同の入力は同じ結果、重複・欠落・未実施日・未登録チームは拒否する', () => {
  const source = rows(4);
  const expected = buildSalesTsv(4, source);
  assert.equal(expected, buildSalesTsv(4, source));
  assert.equal(expected, buildSalesTsv(4, [...source].reverse()));
  assert.throws(() => buildSalesTsv(4, [...source, source[0]!]), /重複/);
  assert.throws(() => buildSalesTsv(4, source.slice(1)), /不足/);
  assert.throws(() => buildSalesTsv(3, source), /未実施/);
  assert.equal(cells(expected, 24)[0], 'team6');
  assert.throws(() => buildSalesTsv(4, source.filter(row => row.team !== 'team6')), /不足/);
  assert.throws(() => buildSalesTsv(4, [{ ...source[0]!, team: 'team7' } as unknown as DailySalesResult, ...source.slice(1)]), /正式なチーム/);
});

test('判定不能な枠は空欄、評価対象外のセールと確認済み0は数値', () => {
  const unknown = dailySalesResults('team1', 3);
  assert.deepEqual(serializeDailyResult(unknown[0]!).split('\t').slice(2), ['', '0', '', '0.000000', '']);
  assert.deepEqual(serializeDailyResult(unknown[2]!).split('\t').slice(2), ['', '', '', '', '']);
  const zero = { ...unknown[2]!, normalRevenueYen: 0n, normalScore: zeroScore() };
  assert.deepEqual(serializeDailyResult(zero).split('\t').slice(2), ['0', '', '0.000000', '', '']);
});

test('得点合計は通常・セールの表示前に加算', () => {
  const value = { numerator: 1n, denominator: 3_000_000n };
  const row = { ...rows(3)[2 * SALES_TEAMS.length]!, normalScore: value, saleScore: value };
  assert.deepEqual(serializeDailyResult(row).split('\t').slice(4), ['0.000000', '0.000000', '0.000001']);
  assert.throws(() => serializeDailyResult({ ...row, normalScore: { numerator: 101n, denominator: 23n } }), /理論上限/);
});

test('取消は元の行だけ更新し、判定不能に戻った別枠を保持し、完了日の逆戻りを拒否', () => {
  const original = buildSalesTsv(3, rows(3));
  const next = rows(4);
  next[0] = { ...next[0]!, normalRevenueYen: 23_000_000n,
    normalScore: scoreSlot(1, 'normal', 23_000_000n, ceiling).score };
  const third = 2 * SALES_TEAMS.length;
  next[third] = { ...next[third]!, saleRevenueYen: null, saleScore: null };
  const updated = mergeSalesTsv(original, 4, next, rules);
  assert.equal(lines(updated).length, 25);
  assert.deepEqual(cells(updated, 1).slice(2), ['23000000', '0', '1.000000', '0.000000', '1.000000']);
  assert.equal(cells(updated, third + 1)[3], '46000000');
  assert.throws(() => mergeSalesTsv(updated, 3, rows(3), rules), /古い評価日/);
});

test('ローカルファイルは単一・再実行時は変更せず、同時処理のロック中は既存内容を保持する', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tp-sales-tsv-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, SALES_RESULT_FILENAME);
  await writeSalesResult(file, 1, rows(1), rules);
  const original = await readFile(file, 'utf8');
  const firstWrite = await stat(file);
  await writeSalesResult(file, 1, rows(1), rules);
  assert.equal((await stat(file)).mtimeMs, firstWrite.mtimeMs);
  const locked = await open(file + '.lock', 'wx');
  try {
    await assert.rejects(writeSalesResult(file, 2, rows(2), rules), { code: 'EEXIST' });
    assert.equal(await readFile(file, 'utf8'), original);
  } finally {
    await locked.close();
    await rm(file + '.lock');
  }
  const concurrent = await Promise.allSettled([
    writeSalesResult(file, 2, rows(2), rules),
    writeSalesResult(file, 2, rows(2), rules),
  ]);
  assert.ok(concurrent.some((result) => result.status === 'fulfilled'));
  for (const result of concurrent) if (result.status === 'rejected') assert.equal(result.reason.code, 'EEXIST');
  assert.equal(lines(await readFile(file, 'utf8')).length, 13);
  assert.deepEqual(await readdir(directory), [SALES_RESULT_FILENAME]);
});
