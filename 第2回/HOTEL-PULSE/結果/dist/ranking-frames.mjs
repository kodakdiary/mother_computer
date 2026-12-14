import { BOOKING_PRICE_JPY } from "./scoring.mjs";

export const OVERALL_REVEAL_AT = 0.9;

const overallPlayingScenes = new Set([
  "overall-performance",
  "overall-incident",
  "overall-uiux",
]);

export function easedProgress(index, progress) {
  const bounded = Math.max(0, Math.min(1, progress));
  if (bounded === 1) return 1;
  const delay = (index % 4) * 0.09;
  const time = Math.max(0, (bounded - delay) / (1 - delay));
  return 1 - Math.pow(1 - time, 3);
}

function calculateRow(snapshot, team, scene) {
  const { weights } = snapshot;
  const overallMaximum = weights.performance + weights.incident + weights.uiux;
  switch (scene) {
    case "performance-race":
      return {
        value: team.revenue,
        maximum: snapshot.maxRevenue || 1,
        officialRank: team.performanceRank,
        detail: { count: team.successCount },
        segments: null,
      };
    case "performance-score":
      return {
        value: team.performanceScore,
        maximum: weights.performance,
        officialRank: team.performanceRank,
        detail: { revenue: team.revenue },
        segments: null,
      };
    case "incident-race":
      return {
        value: team.incidentScore,
        maximum: weights.incident,
        officialRank: team.incidentRank,
        detail: { success: team.incidentSuccess, count: team.incidentCount },
        segments: null,
      };
    case "uiux-race":
      return {
        value: team.uiScore,
        maximum: weights.uiux,
        officialRank: team.uiRank,
        detail: { raw: team.uiuxRaw, max: team.uiuxMax },
        segments: null,
      };
    case "overall-performance":
      return {
        value: team.performanceScore,
        maximum: overallMaximum,
        officialRank: team.performanceRank,
        detail: {},
        segments: { performance: team.performanceScore, incident: 0, uiux: 0 },
      };
    case "overall-incident":
      return {
        value: team.afterIncidentScore,
        maximum: overallMaximum,
        officialRank: team.afterIncidentRank,
        detail: {},
        segments: { performance: team.performanceScore, incident: team.incidentScore, uiux: 0 },
      };
    case "overall-uiux":
    case "overall-total":
      return {
        value: team.totalScore,
        maximum: overallMaximum,
        officialRank: team.overallRank,
        detail: {},
        segments: { performance: team.performanceScore, incident: team.incidentScore, uiux: team.uiScore },
      };
    default:
      throw new Error(`ランキング場面が不正です（${scene}）。`);
  }
}

function getPublishedBase(team, scene) {
  switch (scene) {
    case "overall-incident":
      return {
        value: team.performanceScore,
        rank: team.performanceRank,
        segments: { performance: team.performanceScore, incident: 0, uiux: 0 },
      };
    case "overall-uiux":
      return {
        value: team.afterIncidentScore,
        rank: team.afterIncidentRank,
        segments: { performance: team.performanceScore, incident: team.incidentScore, uiux: 0 },
      };
    default:
      return null;
  }
}

export function orderTeamsForDisplay(teams) {
  const alreadyOrdered = teams.every((team, index) =>
    index === 0 || teams[index - 1].originalIndex <= team.originalIndex);
  if (alreadyOrdered) return teams;
  return [...teams].sort((a, b) => a.originalIndex - b.originalIndex);
}

export function orderTeamsByFinalRank(teams, rankKey = "overallRank") {
  return [...teams].sort((a, b) => a[rankKey] - b[rankKey] || a.originalIndex - b.originalIndex);
}

export function getFrameRows(snapshot, frame) {
  const ready = frame.phase === "ready";
  // Separate complete phases exist for departments. Overall steps use their last 10% to hold official results.
  const revealAt = overallPlayingScenes.has(frame.scene) ? OVERALL_REVEAL_AT : 1;
  const complete = !ready && (frame.phase === "complete" || (frame.phase === "playing" && frame.progress >= revealAt));
  const animationProgress = ready ? 0 : Math.max(0, Math.min(1, frame.progress / revealAt));

  const rows = orderTeamsForDisplay(snapshot.teams).map(team => {
    const official = calculateRow(snapshot, team, frame.scene);
    const base = ready ? null : getPublishedBase(team, frame.scene);
    const visualProgress = complete ? 1 : easedProgress(team.originalIndex, animationProgress);
    const startValue = base?.value ?? 0;
    let value = complete ? official.value : startValue + (official.value - startValue) * visualProgress;
    let detail = official.detail;

    if (!complete && frame.scene === "performance-race") {
      const count = Math.floor(team.successCount * visualProgress);
      value = count * BOOKING_PRICE_JPY;
      detail = { count };
    }
    if (!complete && frame.scene === "incident-race") {
      const success = Math.floor(team.incidentSuccess * visualProgress);
      value = team.incidentCount > 0 ? snapshot.weights.incident * (success / team.incidentCount) : 0;
      detail = { success, count: team.incidentCount };
    }

    let segments = official.segments;
    if (segments && !complete) {
      segments = {};
      for (const key of Object.keys(official.segments)) {
        const start = base?.segments[key] ?? 0;
        segments[key] = start + (official.segments[key] - start) * visualProgress;
      }
    }

    return {
      ...team,
      ...official,
      value,
      detail,
      segments,
      displayValue: ready ? null : value,
      rank: complete ? official.officialRank : base?.rank ?? null,
      hiddenValue: ready,
      complete,
    };
  });

  return rows;
}
