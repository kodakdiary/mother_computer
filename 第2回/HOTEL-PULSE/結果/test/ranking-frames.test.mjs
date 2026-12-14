import assert from "node:assert/strict";
import test from "node:test";
import { easedProgress, getFrameRows, orderTeamsByFinalRank, orderTeamsForDisplay } from "../dist/ranking-frames.mjs";
import { BOOKING_PRICE_JPY } from "../dist/scoring.mjs";

const data = [
  // Bookings, performance rank, incident success/rank, UI points/rank, subtotal/rank, total/rank.
  [7_500, 3, 40, 1, 24, 5, 70, 1, 82, 3],
  [10_000, 1, 18, 6, 20, 6, 58, 4, 68, 6],
  [8_500, 2, 32, 4, 36, 2, 66, 2, 84, 2],
  [6_500, 5, 30, 5, 30, 4, 56, 5, 71, 5],
  [7_000, 4, 38, 2, 40, 1, 66, 2, 86, 1],
  [5_250, 6, 35, 3, 32, 3, 56, 5, 72, 4],
];
const teams = data.map((values, originalIndex) => {
  const [successCount, performanceRank, incidentSuccess, incidentRank, raw, uiRank, afterIncidentScore,
    afterIncidentRank, totalScore, overallRank] = values;
  const teamId = String(originalIndex + 1);
  return {
    teamId, groupName: teamId, originalIndex, successCount, revenue: successCount * 10_000,
    performanceScore: successCount / 250, performanceRank,
    incidentSuccess, incidentCount: 40, incidentScore: incidentSuccess, incidentRank,
    uiuxRaw: String(raw), uiuxMax: "40", uiScore: raw / 2, uiRank,
    afterIncidentScore, afterIncidentRank, totalScore, overallRank,
  };
});
const snapshot = {
  schemaVersion: 2, teams, teamCount: teams.length, maxRevenue: 100_000_000,
  weights: { performance: 40, incident: 40, uiux: 20 },
};

const rankingScenes = [
  ["performance-race", "revenue", "performanceRank"],
  ["performance-score", "performanceScore", "performanceRank"],
  ["incident-race", "incidentScore", "incidentRank"],
  ["uiux-race", "uiScore", "uiRank"],
  ["overall-performance", "performanceScore", "performanceRank"],
  ["overall-incident", "afterIncidentScore", "afterIncidentRank"],
  ["overall-uiux", "totalScore", "overallRank"],
  ["overall-total", "totalScore", "overallRank"],
];

const finalTeams = Object.freeze([
  Object.freeze({ teamId: "A", originalIndex: 0, overallRank: 3, performanceRank: 1, incidentRank: 4, uiRank: 2 }),
  Object.freeze({ teamId: "B", originalIndex: 1, overallRank: 1, performanceRank: 4, incidentRank: 1, uiRank: 4 }),
  Object.freeze({ teamId: "C", originalIndex: 2, overallRank: 1, performanceRank: 2, incidentRank: 3, uiRank: 1 }),
  Object.freeze({ teamId: "D", originalIndex: 3, overallRank: 4, performanceRank: 2, incidentRank: 2, uiRank: 3 }),
]);

test("最終結果は部門ごとの正式順位昇順で表示する", () => {
  const cases = [
    ["overallRank", ["B", "C", "A", "D"]],
    ["performanceRank", ["A", "C", "D", "B"]],
    ["incidentRank", ["B", "D", "C", "A"]],
    ["uiRank", ["C", "A", "D", "B"]],
  ];
  for (const [rankKey, expected] of cases) {
    assert.deepEqual(orderTeamsByFinalRank(finalTeams, rankKey).map(team => team.teamId), expected, rankKey);
  }
});

test("最終結果の同順位ではTSV入力順を維持し元データを変更しない", () => {
  const reversed = Object.freeze(finalTeams.toReversed());
  const ordered = orderTeamsByFinalRank(reversed);

  assert.notEqual(ordered, reversed);
  assert.deepEqual(ordered.map(team => team.teamId), ["B", "C", "A", "D"]);
  assert.deepEqual(reversed.map(team => team.teamId), ["D", "C", "B", "A"]);
  assert.deepEqual(ordered.map(team => team.overallRank), [1, 1, 3, 4]);
  ordered.forEach(team => assert.equal(team, finalTeams[team.originalIndex]));
});

const leaderIds = rows => rows.filter(row => row.rank === 1).map(row => row.teamId);

test("全場面でTSVの入力順を維持する", () => {
  const expectedOrder = teams.map(team => team.teamId);
  const frames = [
    { phase: "ready", progress: 0 },
    { phase: "playing", progress: 0 },
    { phase: "playing", progress: 0.25 },
    { phase: "playing", progress: 0.5 },
    { phase: "playing", progress: 0.899 },
    { phase: "playing", progress: 0.9 },
    { phase: "playing", progress: 0.99 },
    { phase: "complete", progress: 1 },
  ];

  for (const [scene] of rankingScenes) {
    for (const frame of frames) {
      const rows = getFrameRows(snapshot, { scene, ...frame });
      assert.deepEqual(rows.map(row => row.teamId), expectedOrder,
        `${scene}:${frame.phase}:${frame.progress}`);
    }
  }
});

test("入力配列を変更せずoriginalIndexでTSV順を復元する", () => {
  const reversed = Object.freeze(teams.map(team => Object.freeze({ ...team })).reverse());
  assert.equal(orderTeamsForDisplay(teams), teams);
  assert.deepEqual(orderTeamsForDisplay(reversed), teams);

  const rows = getFrameRows({ ...snapshot, teams: reversed },
    { scene: "overall-total", phase: "complete", progress: 1 });
  assert.deepEqual(rows.map(row => row.teamId), teams.map(team => team.teamId));
  assert.deepEqual(reversed, teams.toReversed());
});

test("部門別演出は数値とグラフが連動し、確定まで元の順番を維持する", () => {
  const reversed = { ...snapshot, teams: [...teams].reverse() };
  for (const scene of ["performance-race", "incident-race", "uiux-race"]) {
    const waiting = getFrameRows(reversed, { scene, phase: "ready", progress: 0 });
    assert.deepEqual(waiting.map(row => row.teamId), ["1", "2", "3", "4", "5", "6"]);
    assert.ok(waiting.every(row => row.value === 0 && row.rank === null &&
      row.displayValue === null && row.hiddenValue && !row.complete));

    const playing = progress => getFrameRows(reversed, { scene, phase: "playing", progress });
    const early = playing(0.35);
    const middle = playing(0.55);
    const later = playing(0.75);
    const official = new Map(getFrameRows(reversed, { scene, phase: "complete", progress: 1 })
      .map(row => [row.teamId, row]));
    assert.deepEqual(playing(0.55), middle);
    for (const rows of [early, middle, later, playing(0.99)]) {
      assert.deepEqual(rows.map(row => row.teamId), waiting.map(row => row.teamId));
      assert.ok(rows.every(row => row.rank === null && row.displayValue === row.value && !row.hiddenValue && !row.complete));
    }
    early.forEach((row, index) => {
      const target = official.get(row.teamId).value;
      assert.ok(row.value <= middle[index].value && middle[index].value <= later[index].value && later[index].value <= target);
      if (scene === "incident-race") assert.equal(row.value, 40 * (row.detail.success / row.detail.count));
      if (scene === "uiux-race") {
        assert.equal(row.value, target * easedProgress(row.originalIndex, 0.35));
        assert.equal(row.detail.raw, row.uiuxRaw);
      }
    });
    assert.ok(middle.some((row, index) => row.value > early[index].value));
    assert.ok(later.some((row, index) => row.value > middle[index].value));
  }
  assert.equal(easedProgress(3, -1), 0);
  assert.equal(easedProgress(3, 2), 1);
  assert.ok(easedProgress(0, 0.5) > easedProgress(3, 0.5));
});

test("売上金額と表示用金額は予約成立件数から算出する", () => {
  for (const progress of [0, 0.1, 0.25, 0.5, 0.75, 0.99, 1]) {
    const rows = getFrameRows(snapshot, { scene: "performance-race", phase: "playing", progress });
    for (const row of rows) {
      assert.equal(row.detail.count, Math.floor(row.successCount * easedProgress(row.originalIndex, progress)));
      assert.equal(row.value, row.detail.count * BOOKING_PRICE_JPY);
      assert.equal(row.displayValue, row.value);
      assert.ok(Number.isSafeInteger(row.value));
    }
  }
});

test("総合の各加算場面は最後の10%で正式値と順位を表示する", () => {
  const scenes = ["overall-performance", "overall-incident", "overall-uiux"];
  for (const scene of scenes) {
    const before = getFrameRows(snapshot, { scene, phase: "playing", progress: 0.899 });
    assert.ok(before.every(row => !row.complete && row.displayValue === row.value));
    const revealed = getFrameRows(snapshot, { scene, phase: "playing", progress: 0.9 });
    assert.deepEqual(revealed.map(row => row.teamId), before.map(row => row.teamId));
    assert.ok(revealed.every(row => row.complete && !row.hiddenValue &&
      row.value === row.displayValue && row.rank === row.officialRank));
    for (const progress of [0.91, 0.99, 1]) {
      assert.deepEqual(getFrameRows(snapshot, { scene, phase: "playing", progress }), revealed);
    }
    assert.deepEqual(getFrameRows(snapshot, { scene, phase: "complete", progress: 1 }), revealed);
  }
});

test("全ランキングの完了フレームでサーバーの正式値と順位を使う", () => {
  for (const [scene, valueField, rankField] of rankingScenes) {
    const rows = getFrameRows(snapshot, { scene, phase: "complete", progress: 1 });
    assert.deepEqual(rows.map(({ teamId, value, displayValue, rank }) => [teamId, value, displayValue, rank]),
      teams.map(team => [team.teamId, team[valueField], team[valueField], team[rankField]]));
  }
});

test("総合順位を維持したままTSV順で表示する", () => {
  const rows = getFrameRows(snapshot, { scene: "overall-total", phase: "complete", progress: 1 });

  assert.deepEqual(rows.map(row => row.teamId), ["1", "2", "3", "4", "5", "6"]);
  assert.deepEqual(rows.map(row => row.rank), [3, 6, 2, 5, 1, 4]);
  assert.deepEqual(rows.map(row => row.value), [82, 68, 84, 71, 86, 72]);
  assert.deepEqual(leaderIds(rows), ["5"]);
});

test("段階加算の首位は2→1→5と変わり、確定した点を次の段階で保持する", () => {
  const initial = getFrameRows(snapshot, { scene: "overall-incident", phase: "playing", progress: 0 });
  const second = getFrameRows(snapshot, { scene: "overall-uiux", phase: "playing", progress: 0 });
  const final = getFrameRows(snapshot, { scene: "overall-total", phase: "complete", progress: 1 });
  assert.deepEqual([initial, second, final].map(leaderIds), [["2"], ["1"], ["5"]]);
  assert.deepEqual(final.map(row => row.teamId), teams.map(team => team.teamId));

  const progress = 0.5;
  const incidentFrame = { scene: "overall-incident", phase: "playing", progress };
  const uiuxFrame = { scene: "overall-uiux", phase: "playing", progress };
  const addingIncident = getFrameRows(snapshot, incidentFrame);
  const addingUiux = getFrameRows(snapshot, uiuxFrame);
  assert.deepEqual(addingIncident.map(row => row.teamId), initial.map(row => row.teamId));
  assert.deepEqual(addingUiux.map(row => row.teamId), second.map(row => row.teamId));
  for (const row of addingIncident) {
    assert.equal(row.rank, row.performanceRank);
    assert.equal(row.displayValue, row.value);
    assert.equal(row.segments.performance, row.performanceScore);
    assert.ok(row.segments.incident > 0 && row.segments.incident < row.incidentScore);
    assert.equal(row.segments.uiux, 0);
    assert.ok(Math.abs(row.value - row.performanceScore - row.segments.incident) < 1e-9);
  }
  for (const row of addingUiux) {
    assert.equal(row.rank, row.afterIncidentRank);
    assert.equal(row.displayValue, row.value);
    assert.equal(row.segments.performance, row.performanceScore);
    assert.equal(row.segments.incident, row.incidentScore);
    assert.ok(row.segments.uiux > 0 && row.segments.uiux < row.uiScore);
    assert.ok(Math.abs(row.value - row.afterIncidentScore - row.segments.uiux) < 1e-9);
  }
  const laterIncident = getFrameRows(snapshot, { ...incidentFrame, progress: 0.75 });
  const laterUiux = getFrameRows(snapshot, { ...uiuxFrame, progress: 0.75 });
  assert.ok(laterIncident.every((row, index) => row.value > addingIncident[index].value));
  assert.ok(laterUiux.every((row, index) => row.value > addingUiux[index].value));
  assert.deepEqual(getFrameRows(snapshot, { ...incidentFrame, progress: 0.9 }), second.map(row => ({
    ...row, officialRank: row.afterIncidentRank, complete: true,
  })));
  assert.deepEqual(getFrameRows(snapshot, { ...uiuxFrame, progress: 0.9 }), final);
});

test("表示用の数値が同じでも正式順位を使い、同率の表示順は安定する", () => {
  const tied = [
    { ...teams[0], totalScore: 86, overallRank: 3 },
    { ...teams[1], totalScore: 86, overallRank: 1 },
    { ...teams[2], totalScore: 86, overallRank: 1 },
  ];
  const rows = getFrameRows({ ...snapshot, teams: tied.reverse() },
    { scene: "overall-total", phase: "complete", progress: 1 });
  assert.deepEqual(rows.map(({ teamId, rank }) => [teamId, rank]), [["1", 3], ["2", 1], ["3", 1]]);
  assert.deepEqual(leaderIds(rows), ["2", "3"]);
});
