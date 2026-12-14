export type TeamId = `team${1|2|3|4|5|6}`;
export interface TeamDefinition {
  readonly id: TeamId;
  readonly executionEnabled: boolean;
  readonly rankingEligible: boolean;
}
export interface TeamRoster {
  readonly executionTeams: readonly TeamId[];
  readonly rankingTeams: readonly TeamId[];
  readonly referenceTeams: readonly TeamId[];
}
export function resolveTeamRoster(entries: unknown): TeamRoster;
export const roster: TeamRoster;
