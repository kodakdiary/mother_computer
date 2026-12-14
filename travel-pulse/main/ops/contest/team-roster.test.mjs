import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { roster, resolveTeamRoster } from './team-roster.mjs';
const fixture = () => JSON.parse(readFileSync(new URL('./schedule.json', import.meta.url))).teamRoster;

test('正本の6組に配信し、順位対象は参加5組だけ', () => {
  assert.equal(roster.executionTeams.length, 6);
  assert.deepEqual(roster.rankingTeams, roster.executionTeams.slice(0, 5));
  assert.deepEqual(roster.referenceTeams, ['team6']);
  assert.deepEqual(resolveTeamRoster(fixture().reverse()), roster);
  assert.throws(() => roster.referenceTeams.push('team3'));
});
for (const [name, change] of [
  ['参考組の欠落', t => t.pop()],
  ['重複', t => { t[1].id = t[0].id; }],
  ['未定義の組', t => { t[0].id = 'team9'; }],
  ['参考組の競技資格', t => { t[5].rankingEligible = true; }],
  ['参加組の競技資格なし', t => { t[2].rankingEligible = false; }],
  ['実行しない組の参加', t => { t[0].executionEnabled = false; }],
  ['参考組の配信なし', t => { t[5].executionEnabled = false; }],
  ['真偽値以外', t => { t[1].executionEnabled = 'true'; }],
]) test('不正な名簿を拒否する ' + name, () => {
  const entries = fixture();
  change(entries);
  assert.throws(() => resolveTeamRoster(entries));
});
