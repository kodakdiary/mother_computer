import assert from "node:assert/strict";
import test from "node:test";
import { getRaceCounts } from "../dist/presentation.mjs";
import { isValidTimeline, makeTimeline, resolveFrame } from "../dist/timeline.mjs";
import legacyTimelines from "./fixtures/legacy-three-category-timelines.json" with { type: "json" };

test("12チームの性能発表が24秒で最終結果に進む", () => {
  const timeline = makeTimeline({ schemaVersion: 1, teamCount: 12, overall: null, staticOnly: false });
  assert.equal(isValidTimeline(timeline), true);
  assert.equal(isValidTimeline(timeline, 1), true);

  const cases = [
    [-1, "waiting", "scheduled"],
    [0, "opening", "title"],
    [1_999, "opening", "title"],
    [2_000, "race", "ready"],
    [3_999, "race", "ready"],
    [4_000, "race", "playing"],
    [8_000, "race", "playing"],
    [12_000, "race", "complete"],
    [14_000, "revenue", "complete"],
    [17_000, "performance", "complete"],
    [20_000, "performance-champion", "complete"],
    [24_000, "final", "complete"],
    [86_400_000, "final", "complete"],
  ];
  for (const [elapsedMs, scene, phase] of cases) {
    const frame = resolveFrame(timeline, elapsedMs);
    assert.equal(frame.scene, scene);
    assert.equal(frame.phase, phase);
  }
  assert.equal(resolveFrame(timeline, 8_000).progress, 0.5);
  assert.equal(resolveFrame(timeline, 3_000).progress, 0);
  assert.equal(resolveFrame(timeline, 3_000).sceneProgress, 0.5);
  assert.equal(resolveFrame(timeline, 15_500).sceneProgress, 0.5);
});

test("0件のみの発表は開始時刻から最終結果を表示する", () => {
  const timeline = makeTimeline({ teamCount: 2, staticOnly: true });
  assert.deepEqual(timeline, [{ scene: "final", phase: "complete", fromMs: 0, toMs: null }]);
  assert.equal(resolveFrame(timeline, -1).scene, "waiting");
  assert.equal(resolveFrame(timeline, 0).scene, "final");
});

test("人数が多い場合は一覧を延長し、確定した総合演出だけを追加する", () => {
  const teams = Array.from({ length: 30 }, () => ({ rank: 1 }));
  const timeline = makeTimeline({ teamCount: teams.length, teams, overall: teams, staticOnly: false });
  assert.equal(isValidTimeline(timeline), true);
  assert.deepEqual(timeline.filter(({ scene }) => scene.startsWith("overall-")).map(({ scene }) => scene), [
    "overall-performance", "overall-incident", "overall-ui", "overall-total", "overall-champion",
  ]);
  const revenue = timeline.find(({ scene }) => scene === "revenue");
  const champion = timeline.find(({ scene }) => scene === "performance-champion");
  assert.ok(revenue.toMs - revenue.fromMs > 3_000);
  assert.ok(champion.toMs - champion.fromMs > 4_000);
  const [final] = timeline.slice(-1);
  assert.equal(resolveFrame(timeline, final.fromMs).scene, "final");
  assert.equal(isValidTimeline([{ ...final, fromMs: 1 }]), false);
  assert.equal(isValidTimeline([{ ...final, fromMs: 0, toMs: 5 }]), false);
});

test("カウントアップは同じ経過位置で一致し最後は100万件超も正式件数になる", () => {
  const teams = [1_300_004, 250_000, 0, 250_000].map((successCount) => ({ successCount }));
  assert.deepEqual(getRaceCounts(teams, -1), [0, 0, 0, 0]);
  const midway = getRaceCounts(teams, 0.5);
  assert.deepEqual(getRaceCounts(teams, 0.5), midway);
  assert.ok(midway[0] > 1_000_000 && midway[0] < teams[0].successCount);
  assert.ok(midway[1] > midway[3]);
  assert.deepEqual(getRaceCounts(teams, 1), teams.map(({ successCount }) => successCount));
});

test("3部門の発表は性能得点表を省略して52秒で最終結果に進む", () => {
  const timeline = makeTimeline({ schemaVersion: 2, teamCount: 6 });
  assert.equal(isValidTimeline(timeline, 2), true);
  assert.equal(isValidTimeline(timeline), true);
  assert.equal(isValidTimeline(timeline, 1), false);
  const starts = [
    [0, "opening", "complete"],
    [2_000, "performance-race", "ready"],
    [3_000, "performance-race", "playing"],
    [11_000, "performance-race", "complete"],
    [13_000, "incident-race", "ready"],
    [14_000, "incident-race", "playing"],
    [20_000, "incident-race", "complete"],
    [22_000, "uiux-race", "ready"],
    [23_000, "uiux-race", "playing"],
    [29_000, "uiux-race", "complete"],
    [31_000, "overall-performance", "playing"],
    [34_000, "overall-incident", "playing"],
    [39_000, "overall-uiux", "playing"],
    [44_000, "overall-total", "complete"],
    [47_000, "overall-champion", "complete"],
    [52_000, "final", "complete"],
  ];
  assert.deepEqual(timeline.map(({ scene, phase, fromMs }) => [fromMs, scene, phase]), starts);
  for (const [elapsedMs, expectedScene, expectedPhase] of starts) {
    const { scene, phase } = resolveFrame(timeline, elapsedMs);
    assert.deepEqual([scene, phase], [expectedScene, expectedPhase]);
  }
  assert.equal(timeline.some(({ scene }) => scene === "performance-score"), false);
  assert.deepEqual(resolveFrame(timeline, -1), { scene: "waiting", phase: "ready", progress: 0, sceneProgress: 0 });
  assert.deepEqual(resolveFrame(timeline, 13_000), { scene: "incident-race", phase: "ready", progress: 0, sceneProgress: 0 });
  assert.equal(resolveFrame(timeline, 41_500).progress, 0.5);
  assert.equal(resolveFrame(timeline, 51_999).scene, "overall-champion");
  assert.deepEqual(timeline.at(-1), { scene: "final", phase: "complete", fromMs: 52_000, toMs: null });
  assert.equal(resolveFrame(timeline, 86_400_000).scene, "final");
});

test("保存済みの旧3部門タイムラインは55秒のまま再生できる", () => {
  const timeline = legacyTimelines[55];
  assert.equal(isValidTimeline(timeline, 2), true);
  assert.equal(isValidTimeline(timeline), true);
  assert.equal(isValidTimeline(timeline, 1), false);
  assert.equal(resolveFrame(timeline, 13_000).scene, "performance-score");
  assert.equal(resolveFrame(timeline, 16_000).scene, "incident-race");
  assert.equal(resolveFrame(timeline, 54_999).scene, "overall-champion");
  assert.equal(resolveFrame(timeline, 55_000).scene, "final");
});

test("保存済みの旧3部門タイムラインは97秒のまま再生できる", () => {
  const timeline = legacyTimelines[97];
  assert.equal(isValidTimeline(timeline, 2), true);
  assert.equal(isValidTimeline(timeline), true);
  assert.equal(resolveFrame(timeline, 21_000).scene, "performance-score");
  assert.equal(resolveFrame(timeline, 79_000).progress, 0.5);
  assert.equal(resolveFrame(timeline, 96_999).scene, "overall-champion");
  assert.equal(resolveFrame(timeline, 97_000).scene, "final");
});

test("新旧3部門タイムラインはいずれも場面の逆順や重複を拒否する", () => {
  for (const timeline of [makeTimeline({ schemaVersion: 2, teamCount: 6 }), ...Object.values(legacyTimelines)]) {
    const reordered = timeline.map(cue => ({ ...cue }));
    const performance = reordered[1];
    const incident = reordered.find(({ scene, phase }) => scene === "incident-race" && phase === "ready");
    [performance.scene, incident.scene] = [incident.scene, performance.scene];
    const duplicated = timeline.map((cue, index) => index === 2 ? { ...cue, phase: "ready" } : cue);
    assert.equal(isValidTimeline(reordered, 2), false);
    assert.equal(isValidTimeline(duplicated, 2), false);
    assert.equal(isValidTimeline(timeline.slice(0, -1), 2), false);
  }
});

test("3部門の一覧は大人数で長くなり、性能が全件0件でも総合発表を継続する", () => {
  const teams = Array.from({ length: 100 }, () => ({ overallRank: 1 }));
  const timeline = makeTimeline({ schemaVersion: 2, teamCount: teams.length, teams, allZeroPerformance: true });
  assert.equal(isValidTimeline(timeline, 2), true);
  assert.equal(timeline[0].toMs, 2_000);
  const duration = (scene, phase) => {
    const cue = timeline.find(row => row.scene === scene && row.phase === phase);
    return cue.toMs - cue.fromMs;
  };
  assert.equal(duration("incident-race", "ready"), 1_000);
  assert.equal(duration("incident-race", "playing"), 6_000 + 88 * 230);
  assert.equal(duration("uiux-race", "complete"), 2_000 + 88 * 280);
  assert.equal(duration("overall-total", "complete"), 3_000 + 88 * 280);
  assert.equal(duration("overall-champion", "complete"), 5_000 + 96 * 550);
  assert.equal(timeline.at(-1).fromMs, 52_000 + 6 * 88 * 230 + 4 * 88 * 280 + 96 * 550);
  assert.equal(timeline.some(cue => cue.scene === "performance-champion"), false);
});
