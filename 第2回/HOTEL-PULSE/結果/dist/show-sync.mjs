import { isValidTimeline, resolveFrame } from "./timeline.mjs";
import { SCORE_WEIGHTS } from "./aggregate.mjs";
import { BOOKING_PRICE_JPY } from "./scoring.mjs";

const pollIntervalMs = 900;
const finalPollIntervalMs = 2_000;
const maxRetryIntervalMs = 15_000;
const timeoutMs = 5_000;
const maxClockCorrectionMs = 500;

function isNatural(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isScore(value, max) {
  return Number.isFinite(value) && value >= 0 && value <= max;
}

function isTeamName(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isRank(value, teamCount) {
  return isNatural(value) && value > 0 && value <= teamCount;
}

function isNamedAndRanked(team) {
  return team && isTeamName(team.groupName)
    && isNatural(team.rank) && team.rank > 0;
}

const categoryScores = Object.freeze({
  performanceScore: SCORE_WEIGHTS.performance,
  incidentScore: SCORE_WEIGHTS.incident,
  uiScore: SCORE_WEIGHTS.uiux,
  afterIncidentScore: SCORE_WEIGHTS.performance + SCORE_WEIGHTS.incident,
  totalScore: SCORE_WEIGHTS.performance + SCORE_WEIGHTS.incident + SCORE_WEIGHTS.uiux,
});
const scoreLimits = Object.entries(categoryScores);
const categoryRanks = ["performanceRank", "incidentRank", "uiRank", "afterIncidentRank", "overallRank"];
const decimalPattern = /^\d+(?:\.\d+)?$/u;

function isDecimal(value) {
  return typeof value === "string" && decimalPattern.test(value) && Number.isFinite(Number(value));
}

function isThreePartSnapshot(snapshot) {
  const { teamCount, teams, weights, precisionNotes, maxRevenue, allZeroPerformance } = snapshot;
  if (!isNatural(maxRevenue) || allZeroPerformance !== (maxRevenue === 0)
    || !weights || !Object.keys(SCORE_WEIGHTS).every(key => weights[key] === SCORE_WEIGHTS[key])
    || !Array.isArray(precisionNotes) || !precisionNotes.every(key => Object.hasOwn(categoryScores, key))) return false;
  const ids = new Set();
  const positions = new Set();
  let max = 0;
  for (const team of teams) {
    if (!team || !isTeamName(team.teamId) || !isTeamName(team.groupName) || ids.has(team.teamId)
      || !isNatural(team.originalIndex) || team.originalIndex >= teamCount || positions.has(team.originalIndex)
      || !isNatural(team.successCount) || !isNatural(team.revenue) || team.revenue !== team.successCount * BOOKING_PRICE_JPY
      || !isNatural(team.incidentSuccess) || !isNatural(team.incidentCount) || team.incidentCount === 0
      || team.incidentSuccess > team.incidentCount
      || !isDecimal(team.uiuxRaw) || !isDecimal(team.uiuxMax) || Number(team.uiuxMax) <= 0
      || Number(team.uiuxRaw) > Number(team.uiuxMax)
      || !scoreLimits.every(([key, limit]) => isScore(team[key], limit))
      || !categoryRanks.every(key => isRank(team[key], teamCount))) return false;
    ids.add(team.teamId);
    positions.add(team.originalIndex);
    max = Math.max(max, team.revenue);
  }
  return max === maxRevenue;
}

function isLegacySnapshot(snapshot, timeline) {
  if (typeof snapshot.staticOnly !== "boolean") return false;
  const names = new Set();
  const positions = new Set();
  for (const team of snapshot.teams) {
    if (!isNamedAndRanked(team) || team.rank > snapshot.teamCount || names.has(team.groupName)
      || !isNatural(team.originalIndex) || team.originalIndex >= snapshot.teamCount || positions.has(team.originalIndex)
      || !isNatural(team.successCount) || !isNatural(team.revenue)
      || (!isScore(team.performanceScore, 40) && !(snapshot.staticOnly && team.performanceScore === null))) return false;
    names.add(team.groupName);
    positions.add(team.originalIndex);
  }

  if (snapshot.overall === null) return !timeline.some(({ scene }) => scene.startsWith("overall-"));
  if (!Array.isArray(snapshot.overall) || snapshot.teamCount !== snapshot.overall.length) return false;
  for (const team of snapshot.overall) {
    if (!isNamedAndRanked(team) || team.rank > snapshot.teamCount || !names.delete(team.groupName)
      || !isScore(team.performanceScore, 40) || !isScore(team.incidentScore, 40)
      || !isScore(team.uiScore, 20) || !isScore(team.totalScore, 100)) return false;
  }
  return true;
}

function isShow(show) {
  if (!show || typeof show.id !== "string" || show.id === "" || !isNatural(show.startedAtMs)) return false;
  const { snapshot, timeline } = show;
  if (!snapshot || !Array.isArray(snapshot.teams) || !snapshot.teams.length
    || snapshot.teamCount !== snapshot.teams.length || !isValidTimeline(timeline, snapshot.schemaVersion ?? 1)) return false;
  if (snapshot.schemaVersion === 2) return isThreePartSnapshot(snapshot);
  return (snapshot.schemaVersion === undefined || snapshot.schemaVersion === 1) && isLegacySnapshot(snapshot, timeline);
}

export function createShowSync({ onNewShow, onFrame, onWaiting, onConnection }) {
  let show = null;
  let revision = -1;
  let anchor = null;
  let lastElapsed = -Infinity;
  let reachedFinal = false;
  let consecutiveFailures = 0;
  let running = false;
  let generation = 0;
  let timer;
  let raf = null;
  let activeRequest;

  function drawAndSchedule() {
    if (!running || !show || !anchor) return;
    const elapsed = anchor.serverMs + (performance.now() - anchor.localMs) - show.startedAtMs;
    lastElapsed = Math.max(lastElapsed, elapsed);
    const frame = resolveFrame(show.timeline, lastElapsed);
    reachedFinal = frame.scene === "final";
    onFrame(frame);

    if (!reachedFinal && raf === null) {
      raf = requestAnimationFrame(() => {
        raf = null;
        drawAndSchedule();
      });
    }
  }

  function updateClock(serverMs, receivedAt, latency, changed) {
    // A slow response can move the clock forward visibly. Reuse a recent quick
    // sample when available, and bound the correction for a first slow response.
    const stale = anchor && receivedAt - anchor.localMs >= 30_000;
    if (!anchor || changed || stale || latency <= Math.max(120, anchor.latency * 2)) {
      anchor = {
        serverMs: serverMs + Math.min(latency / 2, maxClockCorrectionMs),
        localMs: receivedAt,
        latency,
      };
    }
  }

  async function poll() {
    if (!running || activeRequest) return;
    const currentGeneration = generation;
    const requestStart = performance.now();
    const request = new AbortController();
    activeRequest = request;
    const timeout = setTimeout(() => request.abort(), timeoutMs);

    try {
      const path = revision < 0 ? "/api/show" : `/api/show?revision=${revision}`;
      const response = await fetch(path, {
        cache: "no-store",
        credentials: "same-origin",
        signal: request.signal,
      });
      const receivedAt = performance.now();
      if (!response.ok) throw new Error("同期APIエラー");
      const state = await response.json();
      if (!running || currentGeneration !== generation) return;
      if (!state || !isNatural(state.revision) || !isNatural(state.serverNowMs)) throw new Error("発表状態が不正です。");
      if (state.revision < revision) return;

      if (state.unchanged === true) {
        if (state.revision !== revision) throw new Error("発表の更新番号が不正です。");
        updateClock(state.serverNowMs, receivedAt, receivedAt - requestStart, false);
        consecutiveFailures = 0;
        onConnection(true);
        drawAndSchedule();
        return;
      }

      const changed = state.show?.id !== show?.id;
      if (state.show !== null && (changed || !show) && !isShow(state.show)) throw new Error("発表データが不正です。");
      if (changed && state.show !== null) onNewShow(state.show);
      updateClock(state.serverNowMs, receivedAt, receivedAt - requestStart, changed);
      revision = state.revision;
      consecutiveFailures = 0;
      onConnection(true);

      if (state.show === null) {
        if (show) onWaiting();
        show = null;
        lastElapsed = -Infinity;
        reachedFinal = false;
        return;
      }
      if (changed) {
        show = state.show;
        lastElapsed = -Infinity;
      }
      drawAndSchedule();
    } catch {
      if (running && currentGeneration === generation) {
        consecutiveFailures++;
        onConnection(false);
      }
    } finally {
      clearTimeout(timeout);
      if (currentGeneration === generation) {
        activeRequest = null;
        if (running) {
          const interval = reachedFinal ? finalPollIntervalMs : pollIntervalMs;
          const retryDelay = Math.min(interval * 2 ** Math.min(consecutiveFailures, 5), maxRetryIntervalMs);
          timer = setTimeout(poll, retryDelay);
        }
      }
    }
  }

  function resync() {
    if (document.hidden) return;
    drawAndSchedule();
    clearTimeout(timer);
    void poll();
  }

  return {
    start() {
      if (running) return;
      running = true;
      generation++;
      document.addEventListener("visibilitychange", resync);
      window.addEventListener("online", resync);
      window.addEventListener("pageshow", resync);
      void poll();
    },

    stop() {
      if (!running) return;
      running = false;
      generation++;
      clearTimeout(timer);
      if (raf !== null) cancelAnimationFrame(raf);
      raf = null;
      activeRequest?.abort();
      activeRequest = null;
      document.removeEventListener("visibilitychange", resync);
      window.removeEventListener("online", resync);
      window.removeEventListener("pageshow", resync);
    },
  };
}
