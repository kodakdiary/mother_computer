const competitionCues = [
  ["opening", "title", 2_000],
  ["race", "ready", 2_000],
  ["race", "playing", 8_000],
  ["race", "complete", 2_000],
  ["revenue", "complete", 3_000],
  ["performance", "complete", 3_000],
  ["performance-champion", "complete", 4_000],
];
const overallCues = [
  ["overall-performance", "complete", 3_000],
  ["overall-incident", "complete", 3_000],
  ["overall-ui", "complete", 3_000],
  ["overall-total", "complete", 3_000],
  ["overall-champion", "complete", 4_000],
];

const threeCategoryCues = [
  ["opening", "complete", 2_000],
  ["performance-race", "ready", 1_000],
  ["performance-race", "playing", 8_000],
  ["performance-race", "complete", 2_000],
  ["incident-race", "ready", 1_000],
  ["incident-race", "playing", 6_000],
  ["incident-race", "complete", 2_000],
  ["uiux-race", "ready", 1_000],
  ["uiux-race", "playing", 6_000],
  ["uiux-race", "complete", 2_000],
  ["overall-performance", "playing", 3_000],
  ["overall-incident", "playing", 5_000],
  ["overall-uiux", "playing", 5_000],
  ["overall-total", "complete", 3_000],
  ["overall-champion", "complete", 5_000],
];

const knownPhases = new Set(competitionCues.concat(overallCues, [["final", "complete"]])
  .map(([scene, phase]) => `${scene}:${phase}`));
const threeCategoryPhases = threeCategoryCues.concat([["final", "complete"]])
  .map(([scene, phase]) => `${scene}:${phase}`);
const legacyThreeCategoryPhases = threeCategoryPhases.flatMap(key => (
  key === "performance-race:complete" ? [key, "performance-score:complete"] : [key]
));

function buildTimeline(cues, extraMs) {
  const timeline = [];
  let cursor = 0;
  for (const [scene, phase, duration] of cues) {
    const fromMs = cursor;
    cursor += duration + extraMs(scene, phase);
    timeline.push({ scene, phase, fromMs, toMs: cursor });
  }
  timeline.push({ scene: "final", phase: "complete", fromMs: cursor, toMs: null });
  return timeline;
}

export function makeTimeline({ schemaVersion, teamCount, teams = [], overall, staticOnly }) {
  const extraTeams = Math.max(0, teamCount - 12);

  if (schemaVersion === 2) {
    const winners = teams.filter(({ overallRank }) => overallRank === 1).length;
    return buildTimeline(threeCategoryCues, (scene, phase) => {
      if (scene === "opening" || phase === "ready") return 0;
      if (scene === "overall-champion") return Math.max(0, winners - 4) * 550;
      return extraTeams * (phase === "playing" ? 230 : 280);
    });
  }

  if (staticOnly) return buildTimeline([], () => 0);
  const cues = overall?.length ? competitionCues.concat(overallCues) : competitionCues;
  const performanceWinners = teams.filter(({ rank }) => rank === 1).length;
  const overallWinners = overall?.filter(({ rank }) => rank === 1).length ?? 0;
  return buildTimeline(cues, (scene, phase) => {
    if (scene === "race" && phase === "playing") return extraTeams * 230;
    if (scene === "performance-champion") return Math.max(0, performanceWinners - 4) * 550;
    if (scene === "overall-champion") return Math.max(0, overallWinners - 4) * 550;
    return phase === "complete" ? extraTeams * 280 : 0;
  });
}

function opensWithThreeCategories(timeline) {
  return timeline[0]?.scene === "opening" && timeline[0].phase === "complete";
}

export function isValidTimeline(timeline, schemaVersion) {
  if (!Array.isArray(timeline) || !timeline.length) return false;
  const threeCategories = schemaVersion === 2 || (schemaVersion === undefined && opensWithThreeCategories(timeline));
  let expectedPhases;
  if (threeCategories) {
    expectedPhases = [threeCategoryPhases, legacyThreeCategoryPhases]
      .find(phases => phases.length === timeline.length);
    if (!expectedPhases) return false;
  }
  let cursor = 0;
  const seen = new Set();
  return timeline.every((cue, index) => {
    if (!cue || cue.fromMs !== cursor) return false;
    const key = `${cue.scene}:${cue.phase}`;
    const known = threeCategories ? key === expectedPhases[index] : knownPhases.has(key);
    if (!known || seen.has(key)) return false;
    seen.add(key);
    if (index === timeline.length - 1) return cue.scene === "final" && cue.toMs === null;
    if (cue.scene === "final" || !Number.isSafeInteger(cue.toMs) || cue.toMs <= cursor) return false;
    cursor = cue.toMs;
    return true;
  });
}

export function resolveFrame(timeline, elapsedMs) {
  if (elapsedMs < 0) {
    const phase = opensWithThreeCategories(timeline) ? "ready" : "scheduled";
    return { scene: "waiting", phase, progress: 0, sceneProgress: 0 };
  }
  const cue = timeline.find(({ fromMs, toMs }) => elapsedMs >= fromMs && (toMs === null || elapsedMs < toMs));
  if (!cue) throw new Error("発表タイムラインが不正です。");
  const sceneProgress = cue.toMs === null ? 1 : (elapsedMs - cue.fromMs) / (cue.toMs - cue.fromMs);
  const { scene, phase } = cue;
  const progress = phase === "playing" ? sceneProgress : Number(phase !== "ready");
  return { scene, phase, progress, sceneProgress };
}
