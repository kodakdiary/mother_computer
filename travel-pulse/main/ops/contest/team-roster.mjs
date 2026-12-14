import { readFileSync } from 'node:fs';

/** 正式処理には全環境を通す。順位・相対評価・表彰と参加者権限だけを参加5組に限る。 */
export function resolveTeamRoster(entries) {
  if (!Array.isArray(entries) || entries.length !== 6) throw new Error('Invalid teamRoster size');
  const ids = new Set();
  for (const t of entries) {
    if (!t || Array.isArray(t) || typeof t !== 'object' ||
        typeof t.id !== 'string' || !/^team[1-6]$/.test(t.id) ||
        ids.has(t.id) || t.executionEnabled !== true || t.rankingEligible !== (t.id !== 'team6')) {
      throw new Error('Invalid teamRoster membership or eligibility');
    }
    ids.add(t.id);
  }
  const select = pred => Object.freeze(entries.filter(pred).map(t => t.id).sort());
  return Object.freeze({
    executionTeams: select(t => t.executionEnabled),
    rankingTeams: select(t => t.rankingEligible),
    referenceTeams: select(t => t.executionEnabled && !t.rankingEligible)
  });
}
export const roster = resolveTeamRoster(JSON.parse(
  readFileSync(new URL('./schedule.json', import.meta.url), 'utf8')
).teamRoster);
