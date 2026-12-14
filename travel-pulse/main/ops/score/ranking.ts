import { roster } from '../contest/team-roster.mjs';

export const rankingEligible = (team: string) => roster.rankingTeams.some((id) => id === team);
export const isReference = (team: string) => roster.referenceTeams.some((id) => id === team);

export interface TeamScore {
  team: string;
  total: number | null;
  status: 'COMPLETE' | 'INCOMPLETE';
}

export interface RankingRow extends TeamScore {
  rankingEligible: boolean;
  awardEligible: boolean;
  officialRank: number | null;
  displayRank: number | null;
  reference: boolean;
  rankLabel: string;
}

/** 計算後の得点を比較する。既存の部門順位と同じく同点は1・1・3。未承認、部分表は順位なし。 */
export function buildRanking(scores: readonly TeamScore[], approved: boolean, referencePending = false): RankingRow[] {
  const seen = new Set<string>();
  for (const s of scores) {
    if (!roster.executionTeams.some((t) => t === s.team) || seen.has(s.team)) throw new Error('採点チームが不正または重複しています');
    if (s.status === 'COMPLETE' ? !Number.isFinite(s.total) : s.status !== 'INCOMPLETE' || s.total !== null) {
      throw new Error('得点と採点状態が一致しません');
    }
    seen.add(s.team);
  }
  if (referencePending && (!approved || !roster.rankingTeams.every((team) => seen.has(team)) ||
      scores.some((s) => (s.status === 'COMPLETE') !== rankingEligible(s.team)))) throw new Error('判定不能にできるのは参考記録だけです');
  if (approved && !referencePending && seen.size !== roster.executionTeams.length) throw new Error('正式順位には全実行チームの結果が必要です');
  const participants = scores.filter((s) => rankingEligible(s.team));
  if (referencePending) scores = [...scores, ...roster.referenceTeams.filter(t => !seen.has(t))
    .map(team => ({ team, total: null, status: 'INCOMPLETE' as const }))];
  const ready = approved && (referencePending ? participants : scores).every((s) => s.status === 'COMPLETE');
  return scores.map((s): RankingRow => {
    const eligible = rankingEligible(s.team);
    const officialRank = eligible && ready ? 1 + participants.filter((row) => row.total! > s.total!).length : null;
    const displayRank = !eligible && ready && s.status === 'COMPLETE' ? participants.length + 1 : officialRank;
    const rankLabel = eligible ? (officialRank === null ? '未確定' : `${officialRank}位`)
      : referencePending ? '参考記録・競技対象外／判定不能' : (displayRank === null ? '参考記録・未確定' : `${displayRank}位（参考記録・競技対象外）`);
    return { ...s, rankingEligible: eligible, awardEligible: eligible, reference: !eligible, officialRank, displayRank, rankLabel };
  }).sort((a, b) => Number(a.reference) - Number(b.reference) ||
    (a.officialRank ?? Infinity) - (b.officialRank ?? Infinity) || a.team.localeCompare(b.team));
}

/** 件数だけでは、同数の欠落と重複や異なる項目による置換を検出できない。 */
export function completeGrid(teams: readonly string[], items: readonly string[], cells: readonly { team: string; item: string }[], referencePending = false) {
  if (referencePending) {
    if (new Set(teams).size !== teams.length || teams.some(team => !isReference(team) && !rankingEligible(team)) ||
        !roster.rankingTeams.every(team => teams.includes(team)) || !items.length || new Set(items).size !== items.length) return false;
    const distinct = new Set<string>();
    for (const cell of cells) {
      const key = JSON.stringify([cell.team, cell.item]);
      if (!teams.includes(cell.team) || !items.includes(cell.item) || distinct.has(key)) return false;
      distinct.add(key);
    }
    return cells.filter(cell => rankingEligible(cell.team)).length === roster.rankingTeams.length * items.length;
  }
  if (teams.length !== roster.executionTeams.length || !roster.executionTeams.every((team) => teams.includes(team)) ||
      !items.length || new Set(items).size !== items.length || cells.length !== teams.length * items.length) return false;
  const pending = new Set(teams.flatMap((team) => items.map((item) => JSON.stringify([team, item]))));
  return cells.every((cell) => pending.delete(JSON.stringify([cell.team, cell.item]))) && pending.size === 0;
}
