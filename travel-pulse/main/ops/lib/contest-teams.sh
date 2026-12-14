# 呼出元で ROOT をリポジトリのルートに設定して使う。名簿の破損時は操作を開始しない。
contest_teams_load() {
  local lines
  lines=$(cd "$ROOT" && node --input-type=module -e '
    import { roster } from "./ops/contest/team-roster.mjs";
    console.log([roster.executionTeams, roster.rankingTeams, roster.referenceTeams].map(x => x.join(" ")).join("|"));
  ') || { echo "日程正本のチーム定義を読めません" >&2; return 2; }
  IFS='|' read -r EXECUTION_TEAMS PARTICIPANT_TEAMS REFERENCE_TEAMS <<<"${lines%$'\r'}"
  [[ -n "$EXECUTION_TEAMS" && -n "$PARTICIPANT_TEAMS" && -n "$REFERENCE_TEAMS" ]] || return 2
}
