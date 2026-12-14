import { makeTimeline, resolveFrame } from "./timeline.mjs";
import { easedProgress, getFrameRows, orderTeamsByFinalRank, orderTeamsForDisplay } from "./ranking-frames.mjs";

const wholeNumber = new Intl.NumberFormat("ja-JP");
const points = new Intl.NumberFormat("ja-JP", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const presentationPoints = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 0 });
const bookingPrice = 10_000;
const rowsPerPage = 8;

const baseScenes = [
  { id: "opening", title: "オープニング" },
  { id: "race", title: "全チームの競技結果", kicker: "RESULTS REVEAL" },
  { id: "revenue", title: "売上ランキング", kicker: "PERFORMANCE RESULTS" },
  { id: "performance", title: "性能得点表", kicker: "PERFORMANCE SCORE" },
  { id: "performance-champion", title: "性能部門の優勝発表" },
];
const overallScenes = [
  { id: "overall-performance", title: "総合得点" },
  { id: "overall-incident", title: "総合得点" },
  { id: "overall-ui", title: "総合得点" },
  { id: "overall-total", title: "総合ランキング" },
  { id: "overall-champion", title: "総合優勝発表" },
];
const finalScene = { id: "final", title: "最終結果", kicker: "FINAL RESULTS" };
const staticScene = { id: "static", title: "競技結果" };
const combinedRankings = new Map([
  ["performance-race", {
    title: "性能改善ランキング",
    kicker: "PERFORMANCE RESULTS",
  }],
  ["performance-score", {
    title: "性能得点表",
    kicker: "PERFORMANCE SCORE",
    score: "performanceScore",
  }],
  ["incident-race", {
    title: "障害対応ランキング",
    kicker: "INCIDENT RESPONSE",
    score: "incidentScore",
  }],
  ["uiux-race", {
    title: "UI/UXランキング",
    kicker: "UI / UX",
    score: "uiScore",
  }],
  ["overall-performance", {
    title: "総合ランキング",
    kicker: "GRAND FINAL",
    step: "STEP 1 / 3",
    detail: "性能改善得点",
    score: "performanceScore",
    categories: 1,
  }],
  ["overall-incident", {
    title: "総合ランキング",
    kicker: "GRAND FINAL",
    step: "STEP 2 / 3",
    detail: "障害対応得点を加算",
    score: "afterIncidentScore",
    categories: 2,
  }],
  ["overall-uiux", {
    title: "総合ランキング",
    kicker: "GRAND FINAL",
    step: "STEP 3 / 3",
    detail: "UI/UX得点を加算",
    score: "totalScore",
    categories: 3,
  }],
  ["overall-total", {
    title: "総合ランキング",
    kicker: "FINAL RANKING",
    score: "totalScore",
    categories: 3,
  }],
]);
const scoreCategories = [
  ["性能改善", "performance", "stage-segment-performance"],
  ["障害対応", "incident", "stage-segment-incident"],
  ["UI/UX", "uiux", "stage-segment-ui"],
];
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function teamName(name, className = "stage-team-name") {
  const node = element("bdi", className, name);
  node.title = name;
  if (Array.from(name).length > 16) node.classList.add("stage-name-long");
  return node;
}

function button(text, className, onClick) {
  const node = element("button", className, text);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function currency(amount) {
  return "¥" + wholeNumber.format(amount);
}

export function formatPresentationPoints(value) {
  return Number.isFinite(value) ? presentationPoints.format(value) : "—";
}

export function formatRawScore(value) {
  const [integer, fraction = ""] = String(value).split(".");
  const normalizedInteger = integer.replace(/^0+(?=\d)/u, "");
  const normalizedFraction = fraction.replace(/0+$/u, "");
  return normalizedFraction ? `${normalizedInteger}.${normalizedFraction}` : normalizedInteger;
}

export async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
    return true;
  } catch {
    return false;
  }
}

function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function makeHeader(title, kicker) {
  const header = element("header", "stage-heading");
  const heading = element("h1", "stage-title", title);
  heading.id = "stage-heading";
  heading.tabIndex = -1;
  if (kicker) header.append(element("p", "stage-kicker", kicker));
  header.append(heading);
  return header;
}

function rankLabel(rank) {
  return rank + "位";
}

function displayTeamName(team) {
  return team.displayName ?? team.groupName;
}

function setLaneRank(node, rank, tied = false) {
  const nextText = rank === null ? "—" : String(rank).padStart(2, "0");
  if (node.textContent !== nextText) node.textContent = nextText;
  if (rank === null) {
    if (node.hasAttribute("aria-label")) node.removeAttribute("aria-label");
    return;
  }
  const label = rankLabel(rank) + (tied ? "（同順位）" : "");
  if (node.getAttribute("aria-label") !== label) node.setAttribute("aria-label", label);
}

function occurrenceByRank(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.rank, (counts.get(row.rank) ?? 0) + 1);
  return counts;
}

function makeBar(className = "") {
  const track = element("div", "stage-bar-track");
  const fill = element("span", "stage-bar-fill " + className);
  track.setAttribute("aria-hidden", "true");
  track.append(fill);
  return { track, fill };
}

function rankingLane(team, rank, tied, track, value, ...supplemental) {
  const row = element("li", "stage-lane");
  row.dataset.team = displayTeamName(team);
  if (team.teamId !== undefined) row.dataset.teamId = team.teamId;
  const position = element("span", "stage-rank");
  setLaneRank(position, rank, tied);
  const content = element("div", "stage-rank-content");
  const heading = element("div", "stage-rank-heading");
  const metrics = element("div", "stage-lane-metrics");
  metrics.append(value);
  metrics.append(...supplemental);
  heading.append(teamName(displayTeamName(team)), metrics);
  content.append(heading, track);
  row.append(position, content);
  return { row, position };
}

function animateRace(duration, update, finish) {
  let frame = 0;
  const start = performance.now();

  if (prefersReducedMotion() || duration <= 0) {
    update(1);
    finish();
    return null;
  }

  function tick(now) {
    const progress = Math.min((now - start) / duration, 1);
    update(progress);
    if (progress === 1) {
      finish();
    } else {
      frame = requestAnimationFrame(tick);
    }
  }

  frame = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(frame);
}

export function getRaceCounts(laneOrder, progress) {
  return laneOrder.map((team, index) => progress >= 1 ? team.successCount
    : Math.floor(team.successCount * easedProgress(index, progress)));
}

function pointsFor(team, phase) {
  if (phase === 3) return team.totalScore;
  return team.performanceScore
    + (phase >= 1 ? team.incidentScore : 0)
    + (phase >= 2 ? team.uiScore : 0);
}

function overallOrder(rows, phase) {
  if (phase === 3) return [...rows].sort((a, b) => a.rank - b.rank);
  return [...rows].sort((a, b) => pointsFor(b, phase) - pointsFor(a, phase));
}

function makeRankingTable(rows, columns, valuesFor, overall = false) {
  const table = element("table", "stage-result-table" + (overall ? " stage-result-table-overall" : ""));
  const head = element("thead");
  const headRow = element("tr");
  for (const label of ["順位", "チーム", ...columns]) {
    const cell = element("th");
    if (Array.isArray(label)) {
      const [name, maximum] = label;
      cell.append(name, element("wbr"), element("span", "stage-column-maximum", "(" + maximum + ")"));
    } else {
      cell.textContent = label;
    }
    cell.scope = "col";
    headRow.append(cell);
  }
  head.append(headRow);

  const body = element("tbody");
  for (const team of rows) {
    const row = element("tr", team.rank === 1 ? "stage-first" : "");
    if (team.teamId !== undefined) row.dataset.teamId = team.teamId;
    const name = element("th");
    name.scope = "row";
    name.append(teamName(displayTeamName(team)));
    row.append(element("td", "", rankLabel(team.rank)), name);
    for (const value of valuesFor(team)) row.append(element("td", value.length > 16 ? "stage-large-value" : "", value));
    body.append(row);
  }
  table.append(head, body);
  return table;
}

function makeTable(rows, overall) {
  if (overall) {
    return makeRankingTable(rows, ["性能", "障害対応", "UI/UX", "総合得点"], (team) => [
      points.format(team.performanceScore), points.format(team.incidentScore), points.format(team.uiScore),
      points.format(team.totalScore) + "点",
    ], true);
  }
  return makeRankingTable(rows, ["成立件数", "売上", "性能得点"], (team) => [
    wholeNumber.format(team.successCount) + "件", currency(team.revenue),
    Number.isFinite(team.performanceScore) ? points.format(team.performanceScore) + "点" : "—",
  ]);
}

function combinedLaneDetail(scene, row) {
  if (row.hiddenValue) return "";

  switch (scene) {
    case "performance-race":
      return `予約成立 ${wholeNumber.format(row.detail.count)}件`;
    case "performance-score":
      return `売上 ${currency(row.revenue)}`;
    case "incident-race":
      return `成功件数 ${wholeNumber.format(row.detail.success)} / ${wholeNumber.format(row.detail.count)}件`;
    case "uiux-race":
      return row.complete ? `評価素点 ${formatRawScore(row.uiuxRaw)} / ${formatRawScore(row.uiuxMax)}点` : "";
    case "overall-incident":
      return `障害対応 +${formatPresentationPoints(row.segments.incident)}点`;
    case "overall-uiux":
      return `UI/UX +${formatPresentationPoints(row.segments.uiux)}点`;
    default:
      return "";
  }
}

function combinedLaneValue(scene, row) {
  if (row.hiddenValue || row.displayValue === null) return "—";
  if (scene === "performance-race") return currency(row.displayValue);

  const score = formatPresentationPoints(row.displayValue);
  switch (scene) {
    case "performance-score":
    case "incident-race":
    case "uiux-race":
      return `${score} / ${row.maximum}点`;
    case "overall-performance":
      return `${score} / 40点`;
    case "overall-incident":
      return `${score} / 80点`;
    case "overall-uiux":
    case "overall-total":
      return `${score} / 100点`;
    default:
      return `${score}点`;
  }
}

function setBarWidth(node, value, maximum) {
  const percentage = maximum > 0 ? 100 * value / maximum : 0;
  const width = Math.min(100, Math.max(0, percentage));
  const nextWidth = `${Math.round(width * 1_000) / 1_000}%`;
  if (node.style.width !== nextWidth) node.style.width = nextWidth;
}

export function createPresentation({ root, onExit }) {
  root.classList.add("pulse-stage");
  root.setAttribute("aria-label", "HOTEL-PULSE GRAND FINAL 発表画面");

  const top = element("div", "stage-top");
  const brand = element("span", "stage-brand", "HOTEL-PULSE");
  const topDetails = element("div", "stage-top-details");
  const demoBadge = element("span", "stage-demo", "DEMO / リハーサル");
  const date = element("time", "stage-date", "2026.12.01");
  date.dateTime = "2026-12-01";
  topDetails.append(demoBadge, date);
  top.append(brand, topDetails);

  const main = element("main", "stage-main");
  main.setAttribute("aria-labelledby", "stage-heading");
  const toolbar = element("nav", "stage-toolbar");
  toolbar.setAttribute("aria-label", "発表操作");
  const pageControls = element("div", "stage-page-controls");
  const menuButton = button("…", "stage-button stage-menu-toggle", toggleMenu);
  menuButton.setAttribute("aria-label", "発表操作");
  menuButton.setAttribute("aria-expanded", "false");
  menuButton.setAttribute("aria-controls", "stage-menu");
  const demoExit = button("リハーサルを終了", "stage-button stage-demo-exit", () => {
    if (options?.demo && !options.shared) close();
  });
  demoExit.hidden = true;
  toolbar.append(pageControls, demoExit, menuButton);

  const panel = element("div", "stage-menu");
  panel.id = "stage-menu";
  panel.hidden = true;
  const nextButton = button("次へ", "stage-button stage-button-primary", () => step(1));
  const backButton = button("前へ戻る", "stage-menu-button", () => step(-1));
  const staticButton = button("結果一覧を表示", "stage-menu-button", showStatic);
  const restartButton = button("最初から再生", "stage-menu-button", confirmRestart);
  const fullscreenHint = element("p", "stage-fullscreen-hint");
  fullscreenHint.hidden = true;
  panel.append(
    element("p", "stage-menu-title", "発表操作"),
    nextButton,
    backButton,
    staticButton,
    restartButton,
    button("全画面表示を切り替える", "stage-menu-button", useFullscreen),
    button("発表を終了", "stage-menu-button", () => {
      if (!options?.automatic) close();
    }),
    fullscreenHint,
    element("p", "stage-shortcuts", "Space / Enter で進行、← / → で移動、F で全画面、R で再生、S で結果一覧"),
  );
  const status = element("p", "stage-live");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  const restartDialog = element("dialog", "stage-dialog");
  restartDialog.setAttribute("aria-labelledby", "stage-restart-title");
  const restartTitle = element("h2", "", "発表を最初から再生しますか？");
  restartTitle.id = "stage-restart-title";
  const dialogActions = element("div", "stage-dialog-actions");
  dialogActions.append(
    button("キャンセル", "stage-button", () => restartDialog.close()),
    button("最初から再生", "stage-button stage-button-primary", restart),
  );
  restartDialog.append(restartTitle, dialogActions);
  restartDialog.addEventListener("close", focusHeading);

  root.append(top, main, toolbar, panel, status, restartDialog);

  let data = null;
  let agenda = [];
  let currentIndex = 0;
  let page = 0;
  let options;
  let race = "ready";
  let raceProgress = 0;
  let staticMode = false;
  let resultMode = "performance";
  let cancelFrame = null;
  let paintRace = null;
  let paintRankings = null;
  let scrollArea = null;
  let rehearsalFrame = 0;
  let paintIndex = -1;
  let overallFrame = 0;
  let overallAnimations = [];
  const raceAnimations = new Map();
  let focusBeforeMenu = null;

  function activeScene() {
    return staticMode ? staticScene : agenda[currentIndex];
  }

  function setMenu(open) {
    if (!open) {
      panel.hidden = true;
      fullscreenHint.hidden = true;
      menuButton.setAttribute("aria-expanded", "false");
      return;
    }
    if (options?.automatic) return;
    focusBeforeMenu = document.activeElement;
    panel.hidden = false;
    menuButton.setAttribute("aria-expanded", "true");
    panel.querySelector("button:not([hidden])").focus();
  }

  function toggleMenu() {
    if (panel.hidden) setMenu(true);
    else {
      setMenu(false);
      if (focusBeforeMenu?.isConnected) focusBeforeMenu.focus();
    }
  }

  async function useFullscreen() {
    const ok = await toggleFullscreen();
    if (ok) {
      setMenu(false);
      focusHeading();
    } else {
      if (panel.hidden) setMenu(true);
      fullscreenHint.textContent = "全画面に切り替えられません。ブラウザの全画面操作をお使いください。";
      fullscreenHint.hidden = false;
      status.textContent = fullscreenHint.textContent;
    }
  }

  function focusHeading() {
    main.querySelector("h1")?.focus({ preventScroll: true });
  }

  function stopRace() {
    cancelFrame?.();
    cancelFrame = null;
    paintRace = null;
    paintRankings = null;
    for (const animation of raceAnimations.values()) animation.cancel();
    raceAnimations.clear();
  }

  function stopOverallAnimations() {
    cancelAnimationFrame(overallFrame);
    overallFrame = 0;
    for (const animation of overallAnimations) animation.cancel();
    overallAnimations = [];
  }

  function open(snapshot, config = {}) {
    stopRace();
    stopOverallAnimations();
    cancelAnimationFrame(rehearsalFrame);
    const combined = snapshot.schemaVersion === 2;
    const groupNames = new Set(snapshot.teams.map((team) => team.groupName));
    const sourceTeams = combined ? orderTeamsForDisplay(snapshot.teams) : snapshot.teams;
    const teams = sourceTeams.map((team) => {
      if (!combined || !/^\d+$/u.test(team.teamId) || groupNames.has(`TEAM ${team.teamId}`)) return { ...team };
      return { ...team, displayName: `TEAM ${team.teamId}` };
    });
    if (!combined) teams.sort((a, b) => a.rank - b.rank || a.originalIndex - b.originalIndex);
    options = {
      demo: Boolean(config.demo),
      shared: Boolean(config.shared),
      automatic: combined || Boolean(config.shared || (config.demo && !config.manual && !config.staticOnly)),
      duration: Number.isFinite(config.duration) ? Math.max(0, config.duration) : 8_000,
      allowAnimation: config.allowAnimation !== false && teams.length > 0
        && teams.every((team) => Number.isFinite(team.performanceScore)),
    };
    data = combined ? { ...snapshot, teams } : {
      teamCount: snapshot.teamCount ?? teams.length,
      teams,
      overall: snapshot.overall?.length ? snapshot.overall.map((team) => ({ ...team })) : null,
    };
    if (combined) {
      agenda = [baseScenes[0], ...Array.from(combinedRankings, ([id, scene]) => ({ id, ...scene })),
        { id: "overall-champion", title: "総合優勝" }, finalScene];
    } else {
      data.laneOrder = [...data.teams].sort((a, b) => {
        if (Number.isFinite(a.originalIndex) && Number.isFinite(b.originalIndex)) return a.originalIndex - b.originalIndex;
        return a.groupName.localeCompare(b.groupName, "ja");
      });
      agenda = [...baseScenes, ...(data.overall ? overallScenes : []), finalScene];
    }
    currentIndex = 0;
    page = 0;
    race = "ready";
    raceProgress = 0;
    paintIndex = -1;
    staticMode = !options.automatic && (Boolean(config.staticOnly) || !options.allowAnimation);
    resultMode = data.overall && !options.shared ? "overall" : "performance";
    root.dataset.shared = String(options.shared);
    root.dataset.teamCount = String(data.teamCount);
    root.dataset.density = data.teamCount <= 4 ? "spacious" : data.teamCount <= 8 ? "normal"
      : data.teamCount <= 16 ? "compact" : "large";
    root.style.setProperty("--team-count", String(data.teamCount));
    root.style.setProperty("--stage-rank-digits", String(String(data.teamCount).length));
    root.classList.toggle("stage-automatic", options.automatic);
    root.classList.toggle("stage-shared", options.shared);
    root.classList.toggle("stage-three-category", combined);
    toolbar.hidden = options.shared;
    demoExit.hidden = !options.automatic || !options.demo;
    menuButton.hidden = options.automatic;
    root.removeAttribute("tabindex");
    delete root.dataset.scene;
    delete root.dataset.phase;
    if (config.showId) root.dataset.showId = config.showId;
    else delete root.dataset.showId;
    status.textContent = "";
    setMenu(false);

    if (options.shared) {
      root.hidden = true;
    } else if (options.automatic) {
      const timeline = makeTimeline({ ...data, staticOnly: snapshot.staticOnly ?? !options.allowAnimation });
      const startedAt = performance.now();
      function tick(now) {
        const frame = resolveFrame(timeline, now - startedAt);
        seekShared(frame);
        if (frame.scene !== "final") rehearsalFrame = requestAnimationFrame(tick);
      }
      tick(startedAt);
      focusHeading();
    } else {
      root.hidden = false;
      render();
      focusHeading();
    }
  }

  function close() {
    stopRace();
    stopOverallAnimations();
    cancelAnimationFrame(rehearsalFrame);
    rehearsalFrame = 0;
    if (restartDialog.open) restartDialog.close();
    setMenu(false);
    root.hidden = true;
    root.removeAttribute("tabindex");
    delete root.dataset.scene;
    delete root.dataset.phase;
    delete root.dataset.showId;
    main.replaceChildren();
    data = null;
    agenda = [];
    status.textContent = "";
    onExit?.();
  }

  function showStatic() {
    if (!data || options.automatic) return;
    stopRace();
    staticMode = true;
    resultMode = data.overall ? "overall" : "performance";
    page = 0;
    setMenu(false);
    render();
    focusHeading();
  }

  function confirmRestart() {
    if (options.automatic || !options.allowAnimation) return;
    setMenu(false);
    if (typeof restartDialog.showModal === "function") {
      if (!restartDialog.open) restartDialog.showModal();
    } else if (window.confirm("発表を最初から再生しますか？")) {
      restart();
    }
  }

  function restart() {
    if (options.automatic) return;
    if (restartDialog.open) restartDialog.close();
    stopRace();
    setMenu(false);
    staticMode = false;
    race = "ready";
    raceProgress = 0;
    currentIndex = 0;
    page = 0;
    render();
    focusHeading();
  }

  function startRace() {
    race = "playing";
    raceProgress = 0;
    updateToolbar();
    cancelFrame = animateRace(options.duration, (progressValue) => {
      raceProgress = progressValue;
      paintRace?.(progressValue);
    }, finishRace);
  }

  function finishRace() {
    cancelFrame?.();
    cancelFrame = null;
    race = "complete";
    raceProgress = 1;
    paintRace?.(1);
    status.textContent = "集計結果を表示しました。";
    updateToolbar();
  }

  function step(direction, skipRaceControls = false) {
    if (!data || staticMode || options.automatic) return;
    setMenu(false);
    if (activeScene().id === "race" && direction === 1 && !skipRaceControls) {
      if (race !== "complete") {
        focusHeading();
        return race === "ready" ? startRace() : finishRace();
      }
    }
    const next = currentIndex + direction;
    if (next < 0 || next >= agenda.length) return;
    const priorScene = activeScene().id;
    stopRace();
    if (priorScene === "race") {
      race = direction === 1 ? "complete" : "ready";
      raceProgress = direction === 1 ? 1 : 0;
    }
    currentIndex = next;
    page = 0;
    resultMode = data.overall ? "overall" : "performance";
    render(priorScene);
    focusHeading();
  }

  function paginate(rows) {
    if (options.automatic) return rows;
    const pageCount = Math.max(1, Math.ceil(rows.length / rowsPerPage));
    page = Math.min(page, pageCount - 1);
    pageControls.replaceChildren();
    if (pageCount > 1) {
      const changePage = (direction) => {
        page += direction;
        render();
        pageControls.querySelector(direction > 0 ? ".stage-page-next" : ".stage-page-prev")?.focus();
      };
      const previous = button("前のページ", "stage-button stage-page-prev", () => changePage(-1));
      const next = button("次のページ", "stage-button stage-page-next", () => changePage(1));
      previous.disabled = page === 0;
      next.disabled = page === pageCount - 1;
      pageControls.append(previous, element("span", "", (page + 1) + " / " + pageCount), next);
    }
    return rows.slice(page * rowsPerPage, (page + 1) * rowsPerPage);
  }

  function updateToolbar() {
    if (options.automatic) return;
    const { id } = activeScene();
    const inRace = id === "race";
    backButton.hidden = staticMode || currentIndex === 0;
    nextButton.hidden = staticMode || currentIndex === agenda.length - 1;
    staticButton.hidden = staticMode || id === "final";
    restartButton.hidden = !options.allowAnimation;
    const toResults = id === "overall-champion" || (id === "performance-champion" && !data.overall);
    const labels = { ready: "集計結果を発表", playing: "最終値を表示", complete: "次へ" };
    nextButton.textContent = inRace ? labels[race] : toResults ? "最終結果を見る" : "次へ";
  }

  function render(priorScene, frame, keepRankingBoard = false) {
    stopOverallAnimations();
    const scene = activeScene();
    const { id, title, kicker } = scene;
    if (data.schemaVersion === 2 && priorScene === "final" && id !== "final") {
      root.removeAttribute("tabindex");
    }
    root.dataset.scene = id;
    demoBadge.hidden = !options.demo;
    if (!keepRankingBoard) {
      main.replaceChildren();
      scrollArea = null;
    }
    pageControls.replaceChildren();
    if (id === "opening") {
      const cover = element("header", "stage-cover");
      cover.append(element("p", "stage-kicker", "第2回 AIハッカソン"));
      const heading = element("h1", "stage-cover-title", "結果発表");
      heading.id = "stage-heading";
      heading.tabIndex = -1;
      cover.append(heading);
      if (data.schemaVersion !== 2) {
        cover.append(element("p", "stage-cover-details", data.teamCount + "チーム・90分"));
      }
      main.append(cover);
    } else if (data.schemaVersion === 2 && combinedRankings.has(id)) {
      renderCombinedRanking(scene, frame, keepRankingBoard);
    } else if (id === "race") {
      renderRace(title, kicker);
    } else if (id === "revenue" || id === "performance") {
      renderRanking(id, title, kicker);
    } else if (id.endsWith("-champion")) {
      renderChampion(id === "overall-champion");
    } else if (id === "final" || id === "static") {
      if (data.schemaVersion === 2) renderCombinedResults(title, kicker);
      else renderResults(title, kicker);
    } else {
      renderOverall(id, title, priorScene);
    }
    updateToolbar();
  }

  function appendSceneContent(content) {
    if (!options.automatic) {
      main.append(content);
      return;
    }
    scrollArea = element("div", "stage-scene-scroll");
    scrollArea.append(content);
    main.append(scrollArea);
  }

  function alignScroll(frame) {
    if (!scrollArea || frame.phase === "ready") return;
    const distance = scrollArea.scrollHeight - scrollArea.clientHeight;
    if (distance <= 0) return;
    const progress = Math.min(1, Math.max(0, ((frame.sceneProgress ?? 0) - .1) / .8));
    const offset = progress * distance;
    const pageHeight = scrollArea.clientHeight * .85;
    scrollArea.scrollTop = prefersReducedMotion() && progress < 1
      ? Math.floor(offset / pageHeight) * pageHeight : offset;
  }

  function seekShared(frame) {
    if (!data || !options.automatic) return;
    if (frame.scene === "waiting") {
      if (!root.hidden) root.hidden = true;
      return;
    }
    if (root.hidden) root.hidden = false;
    const priorScene = root.dataset.scene;
    const priorPhase = root.dataset.phase;
    const inLegacyRace = frame.scene === "race";
    const inCombinedRanking = data.schemaVersion === 2 && combinedRankings.has(frame.scene);
    const nextPaint = inCombinedRanking ? frame.progress : Math.floor(frame.progress * 200);
    const rankedFrame = inLegacyRace ? { ...frame, progress: nextPaint / 200 } : frame;
    let keepRankingBoard = false;
    if (priorScene !== frame.scene) {
      const nextIndex = agenda.findIndex(({ id }) => id === frame.scene);
      if (nextIndex < 0) throw new Error(`発表画面を表示できません（${frame.scene}）。`);
      keepRankingBoard = inCombinedRanking && combinedRankings.get(priorScene)?.categories > 0
        && combinedRankings.get(frame.scene).categories > 0;
      if (!keepRankingBoard) stopRace();
      currentIndex = nextIndex;
      page = 0;
      paintIndex = -1;
    }
    if (priorPhase !== frame.phase) {
      root.dataset.phase = frame.phase;
      paintIndex = -1;
    }
    if (inLegacyRace) {
      race = frame.phase;
      raceProgress = rankedFrame.progress;
    }
    if (priorScene !== frame.scene) {
      render(priorScene, rankedFrame, keepRankingBoard);
      status.textContent = main.querySelector("h1")?.textContent ?? "";
      paintIndex = nextPaint;
    }
    if (nextPaint !== paintIndex) {
      if (inLegacyRace) paintRace?.(raceProgress);
      if (inCombinedRanking) paintRankings?.(rankedFrame, getFrameRows(data, rankedFrame));
      paintIndex = nextPaint;
    }
    alignScroll(frame);
  }

  function reorderLanes(board, nextRows) {
    if (nextRows.every((row, index) => row === board.children[index])) return;
    const reduced = prefersReducedMotion();
    const before = reduced ? null : new Map(nextRows.map((row) => [row, row.getBoundingClientRect().top]));
    for (const row of nextRows) {
      raceAnimations.get(row)?.cancel();
      board.append(row);
    }
    raceAnimations.clear();
    if (reduced) return;
    const distances = nextRows.map((row) => before.get(row) - row.getBoundingClientRect().top);
    for (const [index, row] of nextRows.entries()) {
      const distance = distances[index];
      if (!distance || typeof row.animate !== "function") continue;
      raceAnimations.set(row, row.animate(
        [{ transform: `translateY(${distance}px)` }, { transform: "translateY(0)" }],
        { duration: 210, easing: "cubic-bezier(.22,.85,.36,1)" },
      ));
    }
  }

  function renderCombinedRanking(scene, frame, keepBoard) {
    const { id, title, kicker, step, detail, categories } = scene;
    const header = makeHeader(title, kicker);
    if (step || detail) {
      const description = element("p", "stage-race-caption");
      if (step) description.append(element("strong", "stage-step", step));
      if (detail) description.append(element("span", "", detail));
      header.append(description);
    }
    if (categories) {
      const legend = element("div", "stage-legend stage-combined-legend");
      for (const [label, , style] of scoreCategories.slice(0, categories)) {
        const item = element("span", "", label);
        item.prepend(element("i", style));
        legend.append(item);
      }
      header.append(legend);
    }

    const initialRows = getFrameRows(data, frame);
    if (keepBoard) {
      main.firstElementChild.replaceWith(header);
      paintRankings(frame, initialRows);
      return;
    }
    main.append(header);
    const board = element("ol", categories ? "stage-chart stage-overall-chart"
      : `stage-chart stage-combined-chart${id.endsWith("-race") ? " stage-race" : ""}`);
    const lanes = new Map();
    for (const team of initialRows) {
      const value = element("strong", "stage-lane-value", "—");
      const detailNode = element("span", "stage-count");
      let track;
      let fill;
      const segments = [];
      if (categories) {
        track = element("div", "stage-bar-track stage-stacked-track");
        track.setAttribute("aria-hidden", "true");
        for (const [, key, style] of scoreCategories) {
          const segment = element("span", `stage-segment ${style}`);
          segment.dataset.segment = key;
          segment.style.width = "0%";
          track.append(segment);
          segments.push([key, segment]);
        }
      } else {
        ({ track, fill } = makeBar());
      }
      if (id === "performance-race" && currency(team.revenue).length > 16) value.classList.add("stage-large-value");
      const nodes = rankingLane(team, null, false, track, value, detailNode);
      board.append(nodes.row);
      lanes.set(team.teamId, { ...nodes, value, detail: detailNode, fill, segments });
    }
    appendSceneContent(board);
    paintRankings = (currentFrame, rows) => {
      const currentScene = currentFrame.scene;
      const rankCounts = occurrenceByRank(rows);
      for (const team of rows) {
        const lane = lanes.get(team.teamId);
        const tied = team.rank !== null && rankCounts.get(team.rank) > 1;
        setLaneRank(lane.position, team.rank, tied);
        const visibleValue = combinedLaneValue(currentScene, team);
        const visibleDetail = combinedLaneDetail(currentScene, team);
        if (lane.value.textContent !== visibleValue) lane.value.textContent = visibleValue;
        if (lane.detail.textContent !== visibleDetail) lane.detail.textContent = visibleDetail;
        const detailHidden = !visibleDetail;
        if (lane.detail.hidden !== detailHidden) lane.detail.hidden = detailHidden;
        lane.row.classList.toggle("stage-first", team.complete && team.rank === 1);
        if (lane.fill) setBarWidth(lane.fill, team.value, team.maximum);
        for (const [key, segment] of lane.segments) setBarWidth(segment, team.segments[key], team.maximum);
      }
    };
    paintRankings(frame, initialRows);
  }

  function renderRace(title, kicker) {
    const header = makeHeader(title, kicker);
    header.append(element("p", "stage-race-caption", "正式値を段階的に公開する演出です。"));
    main.append(header);
    const board = element("ol", "stage-chart stage-race");
    const shownRows = paginate(data.laneOrder);
    const maximum = data.teams[0].revenue || 1;
    let lanes = shownRows.map((team) => {
      const value = element("strong", "stage-lane-value", "—");
      const count = element("span", "stage-count", "—");
      const points = element("span", "stage-race-points");
      points.hidden = true;
      const { track, fill } = makeBar();
      if (currency(team.revenue).length > 16) value.classList.add("stage-large-value");
      const nodes = rankingLane(team, null, false, track, value, count, points);
      board.append(nodes.row);
      return { team, ...nodes, value, count, score: points, fill };
    });
    appendSceneContent(board);
    const indexes = new Map(data.laneOrder.map((team, index) => [team.groupName, index]));
    const rankCounts = occurrenceByRank(data.teams);

    paintRace = (progressValue) => {
      const counts = getRaceCounts(data.laneOrder, progressValue);
      const ordered = counts.slice().sort((a, b) => b - a);
      const intermediateRanks = new Map();
      const displayedCounts = new Map();
      for (const [index, count] of ordered.entries()) {
        if (!intermediateRanks.has(count)) intermediateRanks.set(count, index + 1);
        displayedCounts.set(count, (displayedCounts.get(count) ?? 0) + 1);
      }
      const active = race !== "ready";
      const exact = progressValue === 1;
      const displayedBookings = (team) => counts[indexes.get(team.groupName)];
      for (const { team, row, position, value, count, score, fill } of lanes) {
        const visibleBookings = displayedBookings(team);
        const visibleRevenue = exact ? team.revenue : visibleBookings * bookingPrice;
        const temporaryRank = intermediateRanks.get(visibleBookings);
        const displayedRank = exact ? team.rank : temporaryRank;
        const tied = exact ? rankCounts.get(team.rank) > 1 : displayedCounts.get(visibleBookings) > 1;
        setLaneRank(position, active ? displayedRank : null, tied);
        value.textContent = active ? currency(visibleRevenue) : "—";
        count.textContent = active ? wholeNumber.format(visibleBookings) + "件" : "—";
        count.hidden = !active;
        score.hidden = !exact;
        if (exact) score.textContent = Number.isFinite(team.performanceScore)
          ? points.format(team.performanceScore) + "点" : "—";
        fill.style.width = (visibleRevenue / maximum) * 100 + "%";
        row.classList.toggle("stage-first", exact && team.rank === 1);
      }
      if (!active) return;
      const sorted = [...lanes].sort((a, b) => (exact
        ? a.team.rank - b.team.rank
        : displayedBookings(b.team) - displayedBookings(a.team))
        || indexes.get(a.team.groupName) - indexes.get(b.team.groupName));
      reorderLanes(board, sorted.map(({ row }) => row));
      lanes = sorted;
    };
    paintRace(raceProgress);
  }

  function renderRanking(sceneId, title, kicker) {
    const performanceScene = sceneId === "performance";
    main.append(makeHeader(title, kicker));
    const board = element("ol", "stage-chart");
    const rankCounts = occurrenceByRank(data.teams);
    const maximum = data.teams[0].revenue || 1;
    for (const team of paginate(data.teams)) {
      const { track, fill } = makeBar();
      fill.style.width = (team.revenue / maximum) * 100 + "%";
      const value = performanceScene ? points.format(team.performanceScore) + "点" : currency(team.revenue);
      const extra = performanceScene ? currency(team.revenue) : wholeNumber.format(team.successCount) + "件";
      const scoreClass = value.length > 16 ? "stage-lane-value stage-large-value" : "stage-lane-value";
      const { row } = rankingLane(team, team.rank, rankCounts.get(team.rank) > 1,
        track, element("strong", scoreClass, value), element("span", "stage-count", extra));
      row.classList.toggle("stage-first", team.rank === 1);
      board.append(row);
    }
    appendSceneContent(board);
  }

  function renderOverall(id, title, priorScene) {
    const phases = ["overall-performance", "overall-incident", "overall-ui", "overall-total"];
    const phase = phases.indexOf(id);
    const priorPhase = phases.indexOf(priorScene);
    const isFinal = phase === 3;
    main.append(makeHeader(title));
    const types = [
      ["性能", "40点", "performanceScore", "stage-segment-performance"],
      ["障害対応", "40点", "incidentScore", "stage-segment-incident"],
      ["UI/UX", "20点", "uiScore", "stage-segment-ui"],
    ];
    const legend = element("div", "stage-legend");
    for (const [name, maximum, , className] of types.slice(0, phase + 1)) {
      const label = element("span", "", name + " " + maximum);
      label.prepend(element("i", className));
      legend.append(label);
    }
    main.append(legend);

    const board = element("ol", "stage-chart stage-overall-chart");
    const order = overallOrder(data.overall, phase);
    const previous = priorPhase >= 0 ? overallOrder(data.overall, priorPhase) : [];
    const previousIndexes = new Map(previous.map((team, index) => [team.groupName, index]));
    const rankCounts = occurrenceByRank(order);
    const animatedLanes = [];
    const segmentChanges = [];
    const startIndex = page * rowsPerPage;
    for (const [index, team] of paginate(order).entries()) {
      const track = element("div", "stage-bar-track stage-stacked-track");
      track.setAttribute("aria-hidden", "true");
      for (const [category, [, , key, className]] of types.slice(0, phase + 1).entries()) {
        const fill = element("span", "stage-segment " + className);
        fill.style.width = priorPhase >= 0 && category > priorPhase ? "0%" : team[key] + "%";
        segmentChanges.push([fill, team[key] + "%"]);
        track.append(fill);
      }
      const score = element("strong", "stage-lane-value", points.format(pointsFor(team, phase)) + "点");
      const { row } = rankingLane(team, isFinal ? team.rank : null, rankCounts.get(team.rank) > 1, track, score);
      row.classList.toggle("stage-first", isFinal && team.rank === 1);
      board.append(row);
      const previousIndex = previousIndexes.get(team.groupName) - startIndex;
      if (previousIndex >= 0 && previousIndex < (options.automatic ? order.length : rowsPerPage) && previousIndex !== index) {
        animatedLanes.push([row, previousIndex - index]);
      }
    }
    appendSceneContent(board);

    if (prefersReducedMotion() || priorPhase < 0) {
      for (const [fill, width] of segmentChanges) fill.style.width = width;
      return;
    }
    for (const [lane, delta] of animatedLanes) {
      if (typeof lane.animate !== "function") break;
      const stepHeight = lane.getBoundingClientRect().height + parseFloat(getComputedStyle(board).rowGap);
      overallAnimations.push(lane.animate([
        { transform: "translateY(" + delta * stepHeight + "px)", opacity: 0.55 },
        { transform: "translateY(0)", opacity: 1 },
      ], { duration: 650, easing: "cubic-bezier(.22,.85,.36,1)" }));
    }
    overallFrame = requestAnimationFrame(() => {
      board.getBoundingClientRect();
      overallFrame = 0;
      for (const [fill, width] of segmentChanges) fill.style.width = width;
    });
  }

  function renderChampion(isOverall) {
    const combined = data.schemaVersion === 2;
    const group = isOverall && !combined ? data.overall : data.teams;
    const winners = group.filter((team) => (combined ? team.overallRank : team.rank) === 1);
    const label = isOverall ? "総合優勝" : "性能部門優勝";
    const kicker = isOverall ? "OVERALL CHAMPION" : "PERFORMANCE CHAMPION";
    main.append(makeHeader(winners.length > 1 ? label + "（同順位）" : label, kicker));

    const winnersGrid = element("div", "stage-champion-grid");
    const visibleWinners = paginate(winners);
    winnersGrid.dataset.winners = String(visibleWinners.length);
    winnersGrid.classList.toggle("stage-champion-many", visibleWinners.length >= 5);
    for (const winner of visibleWinners) {
      const card = element("article", "stage-champion-card");
      if (combined) card.dataset.teamId = winner.teamId;
      card.append(teamName(displayTeamName(winner), "stage-champion-name"));
      const addMetric = (className, value) => {
        const node = element("p", className, value);
        if (value.length > 16) node.classList.add("stage-large-value");
        card.append(node);
      };
      if (combined) {
        addMetric("stage-champion-value", formatPresentationPoints(winner.totalScore) + " / 100点");
        const scores = element("dl", "stage-champion-breakdown");
        for (const [label, score] of [["性能改善", winner.performanceScore], ["障害対応", winner.incidentScore], ["UI/UX", winner.uiScore]]) {
          const line = element("div");
          line.append(element("dt", "", label), element("dd", "", formatPresentationPoints(score) + "点"));
          scores.append(line);
        }
        card.append(scores);
      } else if (isOverall) {
        addMetric("stage-champion-value", points.format(winner.totalScore) + "点");
      } else {
        addMetric("stage-champion-value", currency(winner.revenue));
        addMetric("stage-champion-score", points.format(winner.performanceScore) + " / 40点");
        addMetric("stage-champion-count", wholeNumber.format(winner.successCount) + "件の予約成立");
      }
      winnersGrid.append(card);
    }
    appendSceneContent(winnersGrid);
  }

  function renderCombinedResults(title, kicker) {
    main.append(makeHeader(title, kicker));
    const container = element("div", "stage-final-tables");
    container.setAttribute("role", "region");
    container.setAttribute("aria-label", "総合結果と部門別結果");
    const sections = [
      ["overall", "総合結果", "overallRank", [["性能", 40], ["障害対応", 40], ["UI/UX", 20], ["総合", 100]], (team) => [
        formatPresentationPoints(team.performanceScore),
        formatPresentationPoints(team.incidentScore),
        formatPresentationPoints(team.uiScore),
        formatPresentationPoints(team.totalScore),
      ]],
      ["performance", "性能改善の詳細", "performanceRank", ["予約成立件数", "売上", ["性能得点", 40]], (team) => [
        wholeNumber.format(team.successCount) + "件",
        currency(team.revenue),
        formatPresentationPoints(team.performanceScore),
      ]],
      ["incident", "障害対応の詳細", "incidentRank", ["成功件数 / 障害数", ["障害対応得点", 40]], (team) => [
        `${wholeNumber.format(team.incidentSuccess)} / ${wholeNumber.format(team.incidentCount)}件`,
        formatPresentationPoints(team.incidentScore),
      ]],
      ["uiux", "UI/UXの詳細", "uiRank", ["素点 / MAX点数", ["UI/UX換算得点", 20]], (team) => [
        `${formatRawScore(team.uiuxRaw)} / ${formatRawScore(team.uiuxMax)}点`,
        formatPresentationPoints(team.uiScore),
      ]],
    ];
    for (const [id, label, rankKey, columns, getValues] of sections) {
      const section = element("section", "stage-final-section");
      const heading = element("h2", "stage-final-heading", label);
      heading.id = `stage-result-${id}`;
      const rows = orderTeamsByFinalRank(data.teams, rankKey)
        .map((team) => ({ ...team, rank: team[rankKey] }));
      const table = makeRankingTable(rows, columns, getValues, id === "overall");
      table.dataset.result = id;
      table.setAttribute("aria-labelledby", heading.id);
      const wrapper = element("div", "stage-result-wrapper");
      wrapper.append(table);
      section.append(heading, wrapper);
      container.append(section);
    }
    main.append(container);
    root.tabIndex = 0;
    root.scrollTop = 0;
  }

  function renderResults(title, kicker) {
    const isOverall = resultMode === "overall";
    const allRows = isOverall ? overallOrder(data.overall, 3) : data.teams;
    main.append(makeHeader(title, kicker));
    if (data.overall) {
      const optionsBar = element("div", "stage-result-switch");
      optionsBar.setAttribute("role", "group");
      optionsBar.setAttribute("aria-label", "最終結果の表示項目");
      for (const [mode, label] of [["performance", "性能結果"], ["overall", "総合結果"]]) {
        const tab = button(label, "stage-button", () => {
          resultMode = mode;
          page = 0;
          render();
          main.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
        });
        tab.setAttribute("aria-pressed", String(resultMode === mode));
        optionsBar.append(tab);
      }
      main.append(optionsBar);
    }
    const tableWrapper = element("div", "stage-result-wrapper");
    if (options.automatic) {
      tableWrapper.tabIndex = 0;
      tableWrapper.setAttribute("role", "region");
      tableWrapper.setAttribute("aria-label", "結果一覧");
    }
    if (allRows.length) {
      tableWrapper.append(makeTable(paginate(allRows), isOverall));
    } else {
      tableWrapper.append(element("p", "stage-empty", "表示できる結果はありません。"));
    }
    main.append(tableWrapper);
  }

  window.addEventListener("keydown", (event) => {
    if (root.hidden || !data || event.isComposing || event.keyCode === 229 || event.repeat || event.altKey || event.ctrlKey || event.metaKey || restartDialog.open) return;
    if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
    const key = event.key.toLowerCase();
    if ((key === " " || key === "enter") && event.target instanceof Element && event.target.closest("button, a")) return;
    if (options.automatic) {
      if (key === "f" || (key === "escape" && document.fullscreenElement)) {
        event.preventDefault();
        void toggleFullscreen();
      }
      return;
    }
    if (key === "escape") {
      event.preventDefault();
      if (document.fullscreenElement) void useFullscreen();
      else toggleMenu();
    } else if (key === "f") {
      event.preventDefault();
      void useFullscreen();
    } else if (key === "r") {
      event.preventDefault();
      confirmRestart();
    } else if (key === "s") {
      event.preventDefault();
      showStatic();
    } else if (key === "arrowleft" || key === "arrowright" || key === " " || key === "enter") {
      event.preventDefault();
      const direction = key === "arrowleft" ? -1 : 1;
      step(direction, key === "arrowright");
    }
  });

  return { start: open, close, showStatic, seekShared };
}
