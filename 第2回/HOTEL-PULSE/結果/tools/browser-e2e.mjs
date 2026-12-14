import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { buildSnapshot } from '../dist/aggregate.mjs';
import { buildSnapshot as buildLegacySnapshot, parseResultTsv } from '../dist/scoring.mjs';
import { makeTimeline } from '../dist/timeline.mjs';

const { values } = parseArgs({
  options: {
    captures: { type: 'string' },
    cases: { type: 'string', default: 'sample,1,2,12,32,rehearsal,legacy' },
    browser: { type: 'string' },
    'runner-tsv': { type: 'string' },
  },
});
const project = fileURLToPath(new URL('../', import.meta.url));
const tempRoot = resolve(tmpdir());
const runPrefix = 'hotel-pulse-e2e-';
const captures = values.captures && resolve(values.captures);
const testKey = randomUUID();
const formatPoints = new Intl.NumberFormat('ja-JP', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const formatDisplayedPoints = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 0 });
const stage = '#presentation';
const lanes = '.stage-lane[data-team-id]';
const sourceFields = ['performanceTsv', 'incidentTsv', 'uiuxTsv'];
const sourceFiles = ['result.tsv', 'incident_result.tsv', 'uiux_result.tsv'];
const sourceSelectors = ['#file-input', '#incident-file-input', '#uiux-file-input'];
const sample = [
  [7500, 40, 24], [10000, 18, 20], [8500, 32, 36],
  [6500, 30, 30], [7000, 38, 40], [5250, 35, 32],
];
const sampleFinal = [
  ['5', 28, 38, 20, 86], ['3', 34, 32, 18, 84], ['1', 30, 40, 12, 82],
  ['6', 21, 35, 16, 72], ['4', 26, 30, 15, 71], ['2', 40, 18, 10, 68],
];
const sampleFinalOrders = {
  overall: ['5', '3', '1', '6', '4', '2'],
  performance: ['2', '3', '1', '5', '4', '6'],
  incident: ['1', '5', '6', '3', '4', '2'],
  uiux: ['5', '3', '6', '4', '1', '2'],
};
const sampleInputIndices = [2, 0, 5, 1, 4, 3];
const rehearsalOrder = sample.map((_, index) => String(index + 1));
const longJapaneseId = '結果発表のスマートフォン表示を確認する長い日本語チーム名';
const longAlphanumericId = 'LongAlphanumericPresentationTeam0123456789ABCDEFGHIJK';
const categories = [
  ['performance-race', '性能改善ランキング', 'performanceRank', 'revenue', '2'],
  ['incident-race', '障害対応ランキング', 'incidentRank', 'incidentScore', '1'],
  ['uiux-race', 'UI/UXランキング', 'uiRank', 'uiScore', '5'],
];
const expectedScenes = [
  'opening:complete',
  'performance-race:ready', 'performance-race:playing', 'performance-race:complete',
  'incident-race:ready', 'incident-race:playing', 'incident-race:complete',
  'uiux-race:ready', 'uiux-race:playing', 'uiux-race:complete',
  'overall-performance:playing', 'overall-incident:playing', 'overall-uiux:playing',
  'overall-total:complete', 'overall-champion:complete', 'final:complete',
];
const rankingScenes = new Set([
  ...categories.map(([scene]) => scene),
  'overall-performance', 'overall-incident', 'overall-uiux', 'overall-total',
]);
const finalViewports = [
  [320, 568], [375, 812], [390, 844], [430, 932],
  [768, 1024], [1280, 720], [1440, 900], [1920, 1080],
];

function browserExecutable() {
  const candidates = [
    values.browser,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find(path => path && existsSync(path));
}

async function getPort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  return port;
}

async function state(origin) {
  const response = await fetch(new URL('/api/show', origin), { signal: AbortSignal.timeout(2000) });
  if (!response.ok) throw new Error(`GET /api/show returned ${response.status}`);
  return response.json();
}

async function startWorker(port, persistence) {
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [
    'tools/local-worker.mjs', '--port', String(port), '--persist', persistence, '--test-auth', testKey,
  ], { cwd: project, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  child.on('error', error => { output += error.message; });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  };
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && child.exitCode === null) {
    try {
      await state(origin);
      return { origin, stop };
    } catch {
      await delay(150);
    }
  }
  await stop();
  throw new Error(`Local Worker could not serve /api/show:\n${output}`);
}

function tsv(header, rows) {
  return [header, ...rows].map(row => row.join('\t')).join('\r\n');
}

function fixture(teamCount, isSample) {
  const maximum = isSample ? 40 : teamCount * 2;
  const numbers = isSample ? sample : Array.from({ length: teamCount }, (_, i) => [
    9_500 + 137 * i, i + 1, (i + 1) * 1.5,
  ]);
  const ids = numbers.map((_, index) => String(index + 1));
  if (teamCount === 32) {
    ids[0] = longJapaneseId;
    ids[1] = longAlphanumericId;
    numbers[0] = [0, 0, '0.000'];
    numbers[1] = [700_000_000_000, 10, '12.5000'];
    numbers[2] = [700_000_000_000, 10, '12.5'];
    numbers[3] = [700_000_000_000, 10, '12.62500'];
  }
  const inputIndices = isSample ? sampleInputIndices : numbers.map((_, index) => index);
  const performanceTsv = tsv(['site_url', 'group_name', 'success_count', 'revenue_jpy', 'score_status', 'run_id'],
    inputIndices.map(index => {
      const [count] = numbers[index];
      const id = index + 1;
      return [`https://team-${id}.example.invalid`, ids[index], count, count * 10_000,
        'PROVISIONAL', 'load-k6-' + String(id).padStart(32, '0')];
    }));
  const incidentTsv = tsv(['チームID', '障害成功件数', '障害数'],
    numbers.map(([, success], index) => [ids[index], success, maximum]).reverse());
  const uiuxTsv = tsv(['チームID', 'UI/UX点数', 'MAX点数'],
    numbers.map(([, , raw], index) => [ids[index], raw, maximum]));
  const maxCount = Math.max(...numbers.map(([count]) => count));
  const expected = isSample ? sampleFinal : inputIndices.map(index => {
    const [count, success, raw] = numbers[index];
    const performance = 40 * (count / maxCount);
    const incident = 40 * (success / maximum);
    const uiux = 20 * (raw / maximum);
    return [ids[index], performance, incident, uiux, performance + incident + uiux];
  }).sort((a, b) => b[4] - a[4]);
  return { sources: { performanceTsv, incidentTsv, uiuxTsv }, expected, inputOrder: inputIndices.map(index => ids[index]) };
}

async function makeContext(browser, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
  await context.addInitScript(laneSelector => {
    window.sceneChanges = [];
    new MutationObserver(() => {
      const root = document.querySelector('#presentation');
      if (!root?.dataset.scene || root.hidden) return;
      const key = root.dataset.scene + ':' + root.dataset.phase;
      if (window.sceneChanges.at(-1)?.key !== key) {
        const rows = [...root.querySelectorAll(laneSelector)];
        const teamIds = rows.map(row => row.dataset.teamId);
        const ranks = rows.map(row => {
          const rank = row.querySelector('.stage-rank');
          return [rank.textContent.trim(), rank.getAttribute('aria-label')];
        });
        window.sceneChanges.push({ key, at: Date.now(), teamIds, ranks });
      }
    }).observe(document, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['data-scene', 'data-phase', 'hidden'],
    });
  }, lanes);
  return context;
}

function adminOptions() {
  return { extraHTTPHeaders: { 'x-local-test-auth': testKey } };
}

async function waitForScene(page, scene, phase = 'complete', timeout = 15_000) {
  await page.waitForSelector(`${stage}[data-scene="${scene}"][data-phase="${phase}"]`, { timeout });
}

async function waitForHeading(page, text) {
  await page.getByRole('heading', { name: text, exact: true }).waitFor();
}

async function capture(page, filename) {
  if (captures) {
    await page.screenshot({ path: join(captures, filename), animations: 'disabled', timeout: 3000 });
  }
}

async function assertWaiting(page) {
  await page.locator('#waiting').getByText('結果発表をお待ちください').waitFor();
  assert.equal(await page.locator(stage).isVisible(), false);
}

async function assertNoRedundantText(page) {
  const text = await page.locator(stage).innerText();
  const forbidden = [
    '予約成立による売上金額（円）',
    '最高売上を40点とし、売上比率に応じて得点に換算',
    '障害対応の成功率を40点満点に換算',
    '審査評価の素点を20点満点に換算',
    '得点は整数に丸めて表示しています',
    '順位は丸め前の得点で判定しています',
    '障害対応得点を加算中',
    'UI/UX得点を加算中',
  ];
  for (const phrase of forbidden) {
    assert(!text.includes(phrase), `Redundant text is still visible: ${phrase}`);
  }
  assert.doesNotMatch(text, /\d+チーム・90分/u);
  assert.equal(await page.locator(stage).locator('.stage-precision-note').count(), 0);
}

function numberTokens(text) {
  return (text.match(/[\d,]+(?:\.\d+)?/g) ?? []).map(token => Number(token.replaceAll(',', '')));
}

function teamId(text) {
  return text.trim().replace(/^TEAM\s+/, '');
}

function teamsInDisplayOrder(teams) {
  return teams.toSorted((a, b) => a.originalIndex - b.originalIndex);
}

function expectedDisplayOrder(teams) {
  return teamsInDisplayOrder(teams).map(team => team.teamId);
}

function expectedFinalTeams(teams, rankKey) {
  return [...teams].sort((a, b) => a[rankKey] - b[rankKey] || a.originalIndex - b.originalIndex);
}

function expectedScores(expected, inputOrder, format = formatPoints) {
  let rank = 0;
  const rowsById = new Map(expected.map(([id, ...scores], index) => {
    if (index === 0 || scores.at(-1) !== expected[index - 1].at(-1)) rank = index + 1;
    return [id, [rank, id, ...scores.map(score => numberTokens(format.format(score))[0])]];
  }));
  return inputOrder.map(id => rowsById.get(id));
}

function expectedPresentationScores(expected, show) {
  if (!show) return expectedScores(expected, expected.map(([id]) => id), formatDisplayedPoints);
  return expectedFinalTeams(show.snapshot.teams, 'overallRank').map(team => [
    team.overallRank, team.teamId,
    ...[team.performanceScore, team.incidentScore, team.uiScore, team.totalScore]
      .map(score => numberTokens(formatDisplayedPoints.format(score))[0]),
  ]);
}

function getShowTimeout(show) {
  return show.timeline.at(-1).fromMs + 30_000;
}

async function scoreRows(page, selector) {
  const contents = await page.locator(selector).evaluateAll(elements =>
    elements.map(row => [...row.cells].map(cell => cell.textContent.trim())),
  );
  return contents.map(([rank, team, ...scores]) => [
    numberTokens(rank)[0], teamId(team), ...scores.map(score => numberTokens(score)[0]),
  ]);
}

const finalRows = 'table[data-result="overall"] tbody tr';

function assertCueOrder(history, displayOrder) {
  for (const { key, teamIds, ranks } of history) {
    if (!rankingScenes.has(key.split(':')[0])) continue;
    assert.deepEqual(teamIds, displayOrder, key);
    for (const [rank] of ranks) assert.match(rank, /^(?:—|\d+)$/u, key);
  }
}

function observeBrowserErrors(page, errors) {
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const { url } = message.location();
    const pathname = url && new URL(url).pathname;
    const text = message.text();
    if (/^\/api\/admin\/(start|reset)$/u.test(pathname) && /Failed to load resource: .*401/u.test(text)) return;
    if (pathname === '/api/show' && /Failed to load resource: net::ERR_INTERNET_DISCONNECTED/u.test(text)) return;
    errors.push(pathname ? `${pathname}: ${text}` : text);
  });
}

function assertSynchronized(aHistory, bHistory) {
  const a = new Map(aHistory.map(({ key, at }) => [key, at]));
  const b = new Map(bHistory.map(({ key, at }) => [key, at]));
  const differences = expectedScenes.map(scene => {
    assert(a.has(scene), `First client did not show ${scene}`);
    assert(b.has(scene), `Second client did not show ${scene}`);
    return Math.abs(a.get(scene) - b.get(scene));
  });
  const maxDifference = Math.max(...differences);
  assert(maxDifference <= 1000, `Viewer scene transitions differed by ${maxDifference} ms`);
  return maxDifference;
}

async function assertViewerWritesDenied(page, sources, revision) {
  const responses = await page.evaluate(async ({ sources, revision, requestId }) => {
    const start = { requestId, expectedRevision: revision, ...sources };
    const reset = { confirm: true, expectedRevision: revision };
    return Promise.all([['start', start], ['reset', reset]].map(async ([action, body]) => {
      const response = await fetch('/api/admin/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return response.status;
    }));
  }, { sources, revision, requestId: randomUUID() });
  assert.deepEqual(responses, [401, 401], 'Anonymous browser writes must be denied');
}

async function reset(browser, origin) {
  const current = await state(origin);
  if (!current.show) return;
  const context = await makeContext(browser, adminOptions());
  try {
    const page = await context.newPage();
    page.on('dialog', dialog => dialog.accept());
    await page.goto(new URL('/admin', origin).href);
    const response = page.waitForResponse(res => new URL(res.url()).pathname === '/api/admin/reset');
    await page.locator('#reset-show').click();
    assert((await response).ok(), 'Reset did not succeed');
    assert.equal((await state(origin)).show, null);
  } finally {
    await context.close();
  }
}

async function uploadSources(operator, sources, inputOrder, expected, checkPartial = false) {
  const teamCount = inputOrder.length;
  for (const [index, field] of sourceFields.entries()) {
    await operator.locator(sourceSelectors[index]).setInputFiles({
      name: sourceFiles[index],
      mimeType: 'text/tab-separated-values',
      buffer: Buffer.from(sources[field]),
    });
    if (checkPartial && index < sourceFields.length - 1) {
      assert.equal(await operator.locator('#start').isEnabled(), false, 'Partial imports cannot start a show');
    }
  }
  await operator.locator('#loaded-count').getByText('3 / 3', { exact: true }).waitFor();
  await operator.locator('#team-count').getByText(`${teamCount}チーム`, { exact: true }).waitFor();
  await operator.locator('#match-status').getByText('一致', { exact: true }).waitFor();
  await operator.waitForFunction(() => !document.querySelector('#start')?.disabled);
  assert.equal(await operator.locator('input[name="expectedTeams"], #expected-teams').count(), 0);
  const previewRows = operator.locator('#preview-rows tr');
  assert.equal(await previewRows.count(), teamCount);
  const scores = await scoreRows(operator, '#preview-rows tr');
  if (expected) assert.deepEqual(scores, expectedScores(expected, inputOrder));
  assert.deepEqual(scores.map(([, id]) => id), inputOrder.map(teamId));
}

async function startFromConsole(page, origin, sources) {
  const requests = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/admin/start') requests.push(request.postDataJSON());
  });
  const response = page.waitForResponse(res => new URL(res.url()).pathname === '/api/admin/start');
  await page.getByRole('button', { name: '結果発表を開始', exact: true }).click();
  const saved = await response;
  if (!saved.ok()) throw new Error(`Start did not succeed: ${saved.status()} ${await saved.text()}`);
  await page.waitForURL(new URL('/', origin).href);
  assert.equal(requests.length, 1);
  for (const field of sourceFields) assert.equal(requests[0][field], sources[field]);
  assert.equal(Object.hasOwn(requests[0], 'teamCount'), false);
  assert.equal(Object.hasOwn(requests[0], 'expectedTeams'), false);
  assert.equal(Object.hasOwn(requests[0], 'overallRecords'), false);
}

async function assertStoredShow(origin, expected, inputOrder) {
  const show = (await state(origin)).show;
  assert.equal(show.snapshot.schemaVersion, 2);
  assert.equal(show.snapshot.teamCount, expected.length);
  assert.match(show.id, /^[0-9a-f-]{36}$/i);
  assert.doesNotMatch(JSON.stringify(show), /(?:site_url|run_id|example\.invalid|load-k6-|performanceTsv|incidentTsv|uiuxTsv)/);
  assert.deepEqual(expectedDisplayOrder(show.snapshot.teams), inputOrder);
  const teamScores = show.snapshot.teams.map(team => [
    team.overallRank, team.teamId, ...[team.performanceScore, team.incidentScore, team.uiScore, team.totalScore]
      .map(score => Number(formatPoints.format(score))),
  ]);
  assert.deepEqual(teamScores, expectedScores(expected, inputOrder));
  assert.deepEqual(show.timeline.map(({ scene, phase }) => scene + ':' + phase), expectedScenes);
  if (expected.length <= 12) assert.equal(show.timeline.at(-1).fromMs, 52_000);
  return show;
}

async function laneReadings(page) {
  return page.locator(lanes).evaluateAll(elements => elements.map(lane => ({
    id: lane.dataset.teamId,
    rank: lane.querySelector('.stage-rank')?.textContent.trim(),
    value: lane.querySelector('.stage-lane-value')?.textContent.trim(),
    detail: lane.querySelector('.stage-count')?.textContent.trim(),
    width: Number.parseFloat(lane.querySelector('.stage-bar-fill')?.style.width || '0'),
    first: lane.classList.contains('stage-first'),
  })));
}

async function assertLaneOrder(page, teams) {
  const ids = await page.locator(lanes).evaluateAll(rows => rows.map(row => row.dataset.teamId));
  assert.deepEqual(ids, expectedDisplayOrder(teams));
}

async function observeCategoryReveal(page, scene) {
  await page.evaluate(({ lanes, scene }) => {
    const root = document.querySelector('#presentation');
    const board = root.querySelector('.stage-chart');
    const rows = [...board.querySelectorAll(lanes)];
    const readyOrder = rows.map(row => row.dataset.teamId);
    const values = new Map(readyOrder.map(id => [id, new Set()]));
    let rowsChanged = false;
    let playingRankRevealed = false;
    let afterPublicationChanged = false;
    let formal;
    const observer = new MutationObserver(mutations => {
      if (root.dataset.scene !== scene) return;
      const currentRows = [...root.querySelectorAll(lanes)];
      rowsChanged ||= currentRows.length !== rows.length
        || currentRows.some((row, index) => row !== rows[index])
        || mutations.some(({ target, type }) => target === board && type === 'childList');
      const readings = currentRows.map(row => [
        row.dataset.teamId,
        row.querySelector('.stage-rank').textContent.trim(),
        row.querySelector('.stage-lane-value').textContent.trim(),
      ]);
      if (root.dataset.phase === 'playing') {
        playingRankRevealed ||= readings.some(([, rank]) => rank !== '—');
        for (const [id, , value] of readings) if (value !== '—') values.get(id)?.add(value);
      } else if (root.dataset.phase === 'complete') {
        const current = JSON.stringify(readings);
        formal ??= current;
        afterPublicationChanged ||= formal !== current;
      }
    });
    observer.observe(board, { subtree: true, childList: true, characterData: true });
    observer.observe(root, { attributes: true, attributeFilter: ['data-phase'] });
    window.finishCategoryReveal = () => {
      observer.disconnect();
      return {
        rowsChanged, playingRankRevealed, afterPublicationChanged, sawFormal: Boolean(formal),
        valueCounts: [...values].map(([id, samples]) => [id, samples.size]),
      };
    };
  }, { lanes, scene });
}

async function assertCategoryAnimation(page, scene, readyOrder) {
  await page.waitForFunction(({ lanes, scene, readyOrder }) => {
    const root = document.querySelector('#presentation');
    if (root?.dataset.scene !== scene || root.dataset.phase !== 'playing') return false;
    const rows = [...root.querySelectorAll(lanes)];
    return rows.length === readyOrder.length
      && rows.every((row, index) =>
        row.dataset.teamId === readyOrder[index]
        && row.querySelector('.stage-rank').textContent.trim() === '—'
        && row.querySelector('.stage-lane-value').textContent.trim() !== '—')
      && rows.some(row => Number.parseFloat(row.querySelector('.stage-bar-fill').style.width) > 0);
  }, { lanes, scene, readyOrder }, { timeout: 3000 });
  const initial = await laneReadings(page);
  await page.waitForFunction(({ lanes, scene, initial }) => {
    const root = document.querySelector('#presentation');
    if (root?.dataset.scene !== scene || root.dataset.phase !== 'playing') return false;
    const rows = [...root.querySelectorAll(lanes)];
    return rows.some((row, index) =>
      row.querySelector('.stage-lane-value').textContent.trim() !== initial[index].value);
  }, { lanes, scene, initial }, { timeout: 3000 });
  return laneReadings(page);
}

async function assertCategoryRevealStable(page, scene, teams, scoreKey) {
  const published = await laneReadings(page);
  assert.deepEqual(published.map(({ id }) => id), expectedDisplayOrder(teams), scene);
  await page.waitForTimeout(350);
  assert.deepEqual(await laneReadings(page), published, `${scene} final display must remain stable`);
  const audit = await page.evaluate(() => window.finishCategoryReveal());
  assert.equal(audit.rowsChanged, false, `${scene} moved or replaced rows before or during publication`);
  assert.equal(audit.playingRankRevealed, false, `${scene} published ranks before complete`);
  assert.equal(audit.sawFormal, true);
  assert.equal(audit.afterPublicationChanged, false, `${scene} changed again during complete`);
  for (const [id, changes] of audit.valueCounts) {
    const score = teams.find(team => team.teamId === id)[scoreKey];
    if (score >= 2) assert(changes > 2, `${scene} ${id} did not count up across multiple frames`);
  }
}

function assertCategoryMetrics(readings, scene, maxRevenue) {
  for (const { value, detail, width } of readings) {
    const [shown] = numberTokens(value);
    if (scene === 'performance-race') {
      const [bookings] = numberTokens(detail);
      assert.equal(shown, bookings * 10_000);
      assert(Math.abs(width - 100 * shown / maxRevenue) <= 0.001);
    } else if (scene === 'incident-race') {
      const [successes, incidents] = numberTokens(detail);
      assert.equal(shown, Math.round(40 * successes / incidents));
      assert(Math.abs(width - 100 * successes / incidents) <= 0.001);
    } else {
      assert.equal(detail, '', 'Raw UI/UX scores must stay hidden until complete');
      assert(Math.abs(shown - width / 5) <= 0.501);
    }
  }
}

async function captureBoth(desktop, mobile, name) {
  if (!captures) return;
  await Promise.all([
    capture(desktop, `hotel-pulse-${name}.png`),
    capture(mobile, `hotel-pulse-mobile-${name}.png`),
  ]);
}

async function assertCategoryValues(page, teams, scene, rankKey, scoreKey, winner) {
  const displayed = await laneReadings(page);
  assert.deepEqual(displayed.map(({ id }) => id), expectedDisplayOrder(teams));
  assert.deepEqual(displayed.filter(row => numberTokens(row.rank)[0] === 1).map(row => row.id), [winner]);
  assert.deepEqual(displayed.filter(row => row.first).map(row => row.id), [winner]);
  for (const reading of displayed) {
    const team = teams.find(({ teamId }) => teamId === reading.id);
    assert.equal(numberTokens(reading.rank)[0], team[rankKey]);
    if (scene === 'performance-race') {
      assert.equal(reading.value, '¥' + team.revenue.toLocaleString('ja-JP'));
    } else {
      const maximum = scene === 'incident-race' ? 40 : 20;
      assert.equal(reading.value, `${formatDisplayedPoints.format(team[scoreKey])} / ${maximum}点`);
    }
    const detail = {
      'performance-race': [team.successCount],
      'incident-race': [team.incidentSuccess, team.incidentCount],
      'uiux-race': [Number(team.uiuxRaw), Number(team.uiuxMax)],
    }[scene];
    assert.deepEqual(numberTokens(reading.detail), detail);
  }
}

async function assertPerformanceScores(page, teams) {
  const rows = await laneReadings(page);
  assert.deepEqual(rows.map(({ id, value, rank }) => [id, value, rank]),
    teamsInDisplayOrder(teams)
      .map(team => [team.teamId, `${formatDisplayedPoints.format(team.performanceScore)} / 40点`,
        String(team.performanceRank).padStart(2, '0')]));
}

async function assertReadyKeyboard(page, count) {
  const readings = await laneReadings(page);
  assert.equal(readings.length, count);
  assert(readings.every(({ rank, value, detail }) => rank === '—' && value === '—' && !detail),
    'The unrevealed race leaks ranks, amounts or details');
  assert.equal(await page.locator(lanes).evaluateAll(rows => rows.every(row =>
    Number.parseFloat(row.querySelector('.stage-bar-fill').style.width) === 0,
  )), true);
  for (const key of ['Space', 'Enter', 'ArrowRight', 'r', 's']) {
    await page.keyboard.press(key);
  }
  assert.equal(await page.locator(stage).getAttribute('data-phase'), 'ready');
}

const overallSteps = [
  ['overall-performance', 'stack-performance', 40, 'performanceScore', 'performanceRank', null, null],
  ['overall-incident', 'stack-incident', 80, 'afterIncidentScore', 'afterIncidentRank', 'performanceScore', 'performanceRank'],
  ['overall-uiux', 'stack-uiux', 100, 'totalScore', 'overallRank', 'afterIncidentScore', 'afterIncidentRank'],
];
const segmentNames = ['performance', 'incident', 'uiux'];

async function waitForPartialSegment(page, scene, segment, team, target) {
  await page.waitForFunction(({ scene, segment, id, target }) => {
    const root = document.querySelector('#presentation');
    if (root?.dataset.scene !== scene) return false;
    const lane = root.querySelector(`[data-team-id="${id}"]`);
    const width = Number.parseFloat(lane?.querySelector(`[data-segment="${segment}"]`)?.style.width);
    return width > 0 && width < target;
  }, { scene, segment, id: team.teamId, target }, { timeout: 2000 });
}

async function assertOverallFrames(page, snapshot) {
  const traces = await page.evaluate(async ({ snapshot, scenes, lanes, segmentNames }) => {
    const { createPresentation } = await import('/presentation.mjs');
    const root = document.createElement('div');
    const presentation = createPresentation({ root });
    presentation.start(snapshot, { shared: true });
    const observer = new MutationObserver(() => {});
    let board;
    let initialRows;
    function readFrame(scene, progress, phase = 'playing') {
      presentation.seekShared({ scene, phase, progress, sceneProgress: progress });
      const currentBoard = root.querySelector('.stage-chart');
      const rows = [...currentBoard.querySelectorAll(lanes)];
      if (!board) {
        board = currentBoard;
        initialRows = rows;
        observer.observe(board, { childList: true });
      }
      return {
        stableNodes: board === currentBoard && rows.length === initialRows.length
          && rows.every((node, index) => node === initialRows[index]),
        rowMutations: observer.takeRecords().length,
        rows: rows.map(lane => ({
          id: lane.dataset.teamId,
          rank: lane.querySelector('.stage-rank').textContent.trim(),
          value: lane.querySelector('.stage-lane-value').textContent.trim(),
          widths: segmentNames.map(category => Number.parseFloat(
            lane.querySelector(`[data-segment="${category}"]`).style.width,
          )),
        })),
      };
    }
    try {
      const steps = scenes.map(scene => [0, .2, .5, .85, .899, .9, .98].map(progress => readFrame(scene, progress)));
      return { steps, total: readFrame('overall-total', 1, 'complete') };
    } finally {
      observer.disconnect();
      presentation.close();
    }
  }, { snapshot, scenes: overallSteps.map(([scene]) => scene), lanes, segmentNames });

  let previousFormal = new Map();
  const displayOrder = expectedDisplayOrder(snapshot.teams);
  const teamsById = new Map(snapshot.teams.map(team => [team.teamId, team]));
  for (const [step, [scene, , maximum, scoreKey, rankKey, priorScore, priorRank]] of overallSteps.entries()) {
    let last = previousFormal;
    const frames = traces.steps[step];
    for (const [index, { rows, stableNodes, rowMutations }] of frames.entries()) {
      const formal = index >= 5;
      assert.equal(stableNodes, true, `${scene} frame ${index} replaced rows or board`);
      assert.equal(rowMutations, 0, `${scene} frame ${index} moved rows`);
      assert.deepEqual(rows.map(({ id }) => id), displayOrder, `${scene} frame ${index}`);
      for (const row of rows) {
        const team = teamsById.get(row.id);
        const [score, cap] = numberTokens(row.value);
        assert.equal(cap, maximum);
        assert.equal(row.value, `${score} / ${maximum}点`);
        assert.equal(numberTokens(row.rank)[0], formal ? team[rankKey] : priorRank ? team[priorRank] : undefined);
        const lower = priorScore ? team[priorScore] : 0;
        assert(score >= Math.round(lower) && score <= Math.round(team[scoreKey]));
        if (index === 0) assert.equal(score, Math.round(lower));
        if (formal) assert.equal(score, Math.round(team[scoreKey]));
        assert(score >= (last.get(row.id) ?? 0), 'Accumulated scores must not decrease');
        const categoryScores = [team.performanceScore, team.incidentScore, team.uiScore];
        for (const [category, width] of row.widths.entries()) {
          const official = categoryScores[category];
          if (category < step || (category === step && formal)) {
            assert(Math.abs(width - official) <= 0.001, 'A completed bar segment changed');
          } else if (category > step) {
            assert.equal(width, 0);
          } else {
            assert(width >= 0 && width <= official + 0.001);
          }
        }
        assert(Math.abs(score - row.widths.reduce((sum, width) => sum + width, 0)) <= 0.501);
      }
      last = new Map(rows.map(({ id, value }) => [id, numberTokens(value)[0]]));
    }
    previousFormal = last;
    assert.deepEqual(frames[5].rows, frames[6].rows, 'Formal publication is stable after the ranks are updated');
    const scoreSeries = frames.slice(0, 5).map(({ rows }) => numberTokens(rows.find(row => row.id === '5').value)[0]);
    assert(new Set(scoreSeries).size >= 3, 'Accumulated score must change across multiple animation frames');
  }
  assert.equal(traces.total.stableNodes, true, 'overall-total replaced rows or board');
  assert.equal(traces.total.rowMutations, 0, 'overall-total moved rows');
  assert.deepEqual(traces.total.rows, traces.steps.at(-1).at(-1).rows);
}

async function assertOverallScenes(viewerB, viewerC, teams) {
  const target = teams.find(team => team.teamId === '5');
  const scores = [target.performanceScore, target.incidentScore, target.uiScore];
  for (const [step, [scene, captureName, maximum, scoreKey, , priorScore, priorRank]] of overallSteps.entries()) {
    await Promise.all([viewerB, viewerC].map(page => waitForScene(page, scene, 'playing')));
    await waitForPartialSegment(viewerB, scene, segmentNames[step], target, scores[step]);
    await assertNoRedundantText(viewerB);
    const readings = await laneReadings(viewerB);
    assert.deepEqual(readings.map(({ id }) => id), expectedDisplayOrder(teams));
    for (const reading of readings) {
      const team = teams.find(team => team.teamId === reading.id);
      const [score, cap] = numberTokens(reading.value);
      assert.equal(cap, maximum);
      assert(score >= Math.round(priorScore ? team[priorScore] : 0) && score <= Math.round(team[scoreKey]));
      assert.equal(numberTokens(reading.rank)[0], priorRank ? team[priorRank] : undefined);
      if (step === 0) assert.equal(reading.detail, '');
      else assert.match(reading.detail, step === 1 ? /^障害対応 \+\d+点$/ : /^UI\/UX \+\d+点$/);
    }
    await captureBoth(viewerB, viewerC, captureName);
  }
  await Promise.all([viewerB, viewerC].map(page => waitForScene(page, 'overall-total')));
  await assertNoRedundantText(viewerB);
  const expectedTotals = expectedScores(sampleFinal, expectedDisplayOrder(teams))
    .map(([rank, id, , , , total]) => [id, rank, total]);
  for (const page of [viewerB, viewerC]) {
    const readings = await laneReadings(page);
    assert.deepEqual(readings.map(({ id, rank, value }) => [id, numberTokens(rank)[0], numberTokens(value)[0]]),
      expectedTotals);
    assert.deepEqual(readings.filter(row => row.first).map(row => row.id), ['5']);
  }
  await captureBoth(viewerB, viewerC, 'overall-ranking');
  await Promise.all([viewerB, viewerC].map(page => waitForScene(page, 'overall-champion')));
  for (const page of [viewerB, viewerC]) {
    await waitForHeading(page, '総合優勝');
    await assertNoRedundantText(page);
    assert.equal((await page.locator('.stage-champion-name').textContent()).trim(), 'TEAM 5');
    assert.match(await page.locator('.stage-champion-value').textContent(), /^86\s*\/\s*100点$/);
    assert.deepEqual(await page.locator('.stage-champion-breakdown dd').allTextContents(), ['28点', '38点', '20点']);
  }
  await captureBoth(viewerB, viewerC, 'champion');
}

async function assertReloadDuringOverall(page, show) {
  const scene = 'overall-incident';
  const team = show.snapshot.teams.find(({ teamId }) => teamId === '5');
  const segment = page.locator(`${lanes}[data-team-id="${team.teamId}"] [data-segment="incident"]`);
  await waitForScene(page, scene, 'playing');
  await waitForPartialSegment(page, scene, 'incident', team, team.incidentScore);
  const width = await segment.evaluate(node => Number.parseFloat(node.style.width));
  const syncResponse = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/show' && !url.search;
  });
  await page.reload();
  const resumed = await syncResponse;
  assert.equal(resumed.ok(), true);
  assert.deepEqual((await resumed.json()).show, show, 'Reload changed the saved show, ranks or scores');
  await waitForScene(page, scene, 'playing', 2500);
  assert.equal((await page.evaluate(() => window.sceneChanges))[0]?.key, `${scene}:playing`);
  assert.equal(await page.locator(stage).getAttribute('data-show-id'), show.id);
  await assertLaneOrder(page, show.snapshot.teams);
  await page.waitForFunction(({ scene, width, id }) => {
    const root = document.querySelector('#presentation');
    const bar = root.querySelector(`[data-team-id="${id}"] [data-segment="incident"]`);
    return root.dataset.scene === scene && root.dataset.phase === 'playing'
      && Number.parseFloat(bar?.style.width) > width;
  }, { scene, width, id: team.teamId }, { timeout: 2000 });
}

async function assertFinal(page, expected, show, timeout = getShowTimeout(show)) {
  await waitForScene(page, 'final', 'complete', timeout);
  await waitForHeading(page, '最終結果');
  await assertNoRedundantText(page);
  const expectedRows = expectedPresentationScores(expected, show);
  assert.deepEqual(await scoreRows(page, finalRows), expectedRows);
  const ids = await page.locator(finalRows).evaluateAll(rows => rows.map(row => row.dataset.teamId));
  assert.deepEqual(ids, expectedRows.map(([, id]) => id));
  const scoreText = await page.locator(finalRows).evaluateAll(elements => elements.map(row =>
    [...row.cells].slice(2).map(cell => cell.textContent.trim()),
  ));
  assert.deepEqual(scoreText, expectedRows.map(([, , ...scores]) => scores.map(String)));
  for (const label of await page.locator('.stage-result-table tbody tr td:first-child').allTextContents()) {
    assert.match(label.trim(), /^\d+位$/u);
  }
  if (show) assert.equal(await page.locator(stage).getAttribute('data-show-id'), show.id);
}

async function assertSampleFinalOrders(page) {
  for (const [category, expected] of Object.entries(sampleFinalOrders)) {
    const actual = await page.locator(`table[data-result="${category}"] tbody tr`)
      .evaluateAll(rows => rows.map(row => row.dataset.teamId));
    assert.deepEqual(actual, expected, category);
  }
}

async function assertFinalDetails(page, teams) {
  const rounded = score => numberTokens(formatDisplayedPoints.format(score))[0];
  const sections = [
    ['performance', 'performanceRank', team => [team.successCount, team.revenue, rounded(team.performanceScore)]],
    ['incident', 'incidentRank', team => [team.incidentSuccess, team.incidentCount, rounded(team.incidentScore)]],
    ['uiux', 'uiRank', team => [Number(team.uiuxRaw), Number(team.uiuxMax), rounded(team.uiScore)]],
  ];
  for (const [category, rank, metrics] of sections) {
    const actual = await page.locator(`table[data-result="${category}"] tbody tr`).evaluateAll(elements =>
      elements.map(row => [row.dataset.teamId, ...[...row.cells].map(cell => cell.textContent.trim())]));
    const expected = expectedFinalTeams(teams, rank);
    assert.deepEqual(actual.map(([id, position, , ...values]) => [
      id, numberTokens(position)[0], ...values.flatMap(numberTokens),
    ]), expected.map(team => [team.teamId, team[rank], ...metrics(team)]));
    assert.deepEqual(actual.map(row => row.at(-1)), expected.map(team => String(metrics(team).at(-1))));
  }
}

async function assertEdgeResults(page) {
  const tied = [['4', '1位'], [longAlphanumericId, '2位'], ['3', '2位']];
  assert.deepEqual(await page.locator(finalRows).evaluateAll(rows => rows.slice(0, 3).map(row => row.dataset.teamId)),
    tied.map(([id]) => id));
  for (const [id, rank] of tied) {
    const cells = await page.locator(`${finalRows}[data-team-id="${id}"]`).locator('td').allTextContents();
    assert.deepEqual([cells[0], cells.at(-1)], [rank, '50']);
  }
  const zeroRow = page.locator(`${finalRows}[data-team-id="${longJapaneseId}"]`);
  await zeroRow.getByText(longJapaneseId).waitFor();
  await page.locator(`${finalRows}[data-team-id="${longAlphanumericId}"]`).getByText(longAlphanumericId).waitFor();
  assert.deepEqual(await zeroRow.locator('td').allTextContents(), ['32位', '0', '0', '0', '0']);
  assert.equal(await page.locator('table[data-result="uiux"] tr[data-team-id="4"] td').nth(1).textContent(), '12.625 / 64点');
  assert.equal(await page.locator('table[data-result="performance"] tr[data-team-id="4"]').getByText('¥7,000,000,000,000,000').count(), 1);
  const history = await page.evaluate(() => window.sceneChanges);
  const overall = history.find(({ key }) => key === 'overall-total:complete');
  for (const id of [longAlphanumericId, '3']) {
    assert.deepEqual(overall.ranks[overall.teamIds.indexOf(id)], ['02', '2位（同順位）']);
  }
}

async function assertNoHorizontalOverflow(page) {
  const result = await page.evaluate(() => {
    const root = document.querySelector('#presentation');
    const containers = [root, ...root.querySelectorAll(
      '.stage-main, .stage-final-tables, .stage-final-section, .stage-result-wrapper, .stage-result-table',
    )];
    const horizontal = [];
    const nestedVertical = [];
    for (const node of containers) {
      const label = node.dataset.result ?? node.className;
      if (node.scrollWidth > node.clientWidth + 1) {
        horizontal.push([label, node.scrollWidth, node.clientWidth]);
      }
      if (node !== root && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)
          && node.scrollHeight > node.clientHeight + 1) {
        nestedVertical.push([label, node.scrollHeight, node.clientHeight]);
      }
    }
    const clipped = [];
    for (const cell of root.querySelectorAll('.stage-result-table :is(th, td)')) {
      const cellBox = cell.getBoundingClientRect();
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim()) continue;
        range.selectNodeContents(node);
        const lineBoxes = [...range.getClientRects()];
        if (!lineBoxes.length || lineBoxes.some(box => box.left < cellBox.left - 1 || box.right > cellBox.right + 1
            || box.top < cellBox.top - 1 || box.bottom > cellBox.bottom + 1)) {
          clipped.push([cell.closest('table').dataset.result, cell.cellIndex, node.textContent]);
        }
      }
    }
    return { width: innerWidth, documentWidth: document.documentElement.scrollWidth, horizontal, nestedVertical, clipped };
  });
  const diagnostic = JSON.stringify(result);
  assert.ok(result.documentWidth <= result.width + 1, diagnostic);
  assert.deepEqual(result.horizontal, [], diagnostic);
  assert.deepEqual(result.nestedVertical, [], diagnostic);
  assert.deepEqual(result.clipped, [], diagnostic);
}

async function assertFinalLayout(page, teamCount) {
  const initial = page.viewportSize();
  const tables = page.locator('.stage-result-table[data-result]');
  const columnMaximums = tables.locator('.stage-column-maximum');
  assert.deepEqual(await columnMaximums.allTextContents(), ['(40)', '(40)', '(20)', '(100)', '(40)', '(40)', '(20)']);
  assert.deepEqual(await tables.evaluateAll(nodes => nodes.map(node => [node.dataset.result, node.tBodies[0].rows.length])),
    ['overall', 'performance', 'incident', 'uiux'].map(section => [section, teamCount]));
  try {
    for (const [width, height] of finalViewports) {
      await page.setViewportSize({ width, height });
      await assertNoHorizontalOverflow(page);
      assert.ok(await columnMaximums.evaluateAll(nodes => nodes.every(node => node.getClientRects().length === 1)),
        "A column maximum is split at " + width + " × " + height);
      if (teamCount > 12) {
        const result = await tables.last().locator('tbody tr').last().evaluate(row => {
          const root = document.querySelector('#presentation');
          root.scrollTop = 0;
          row.scrollIntoView({ block: 'end', behavior: 'instant' });
          const bounds = row.getBoundingClientRect();
          return { top: root.scrollTop, visible: bounds.top >= 0 && bounds.bottom <= innerHeight + 1 };
        });
        assert.ok(result.top > 0 && result.visible, `The last row cannot be read at ${width} × ${height}`);
      }
    }
  } finally {
    await page.setViewportSize(initial);
    await page.locator(stage).evaluate(root => { root.scrollTop = 0; });
  }
}

function mobileOptions() {
  return { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
}

async function runCase(browser, origin, teamCount, isSample) {
  await reset(browser, origin);
  const mobile = isSample || teamCount >= 30;
  const contexts = await Promise.all([
    makeContext(browser, adminOptions()), makeContext(browser), makeContext(browser, mobile ? mobileOptions() : {}),
  ]);
  try {
    const [operator, viewerB, viewerC] = await Promise.all(contexts.map(context => context.newPage()));
    const errors = [];
    for (const page of [operator, viewerB, viewerC]) observeBrowserErrors(page, errors);
    await Promise.all([operator.goto(new URL('/admin', origin).href), viewerB.goto(origin), viewerC.goto(origin)]);
    await Promise.all([assertWaiting(viewerB), assertWaiting(viewerC)]);
    if (isSample) await capture(viewerB, 'hotel-pulse-waiting.png');
    const { sources, expected, inputOrder } = fixture(teamCount, isSample);
    const beforePreview = await state(origin);
    if (isSample) await assertViewerWritesDenied(viewerB, sources, beforePreview.revision);
    await uploadSources(operator, sources, inputOrder, expected, isSample);
    assert.equal((await state(origin)).show, null);
    assert.equal((await state(origin)).revision, beforePreview.revision);
    await Promise.all([assertWaiting(viewerB), assertWaiting(viewerC)]);
    if (isSample) await capture(operator, 'hotel-pulse-admin.png');
    await startFromConsole(operator, origin, sources);
    const show = await assertStoredShow(origin, expected, inputOrder);

    await Promise.all([operator, viewerB, viewerC].map(async page => {
      await waitForScene(page, 'opening');
      await waitForHeading(page, '結果発表');
      assert.equal(await page.locator(stage).locator('.stage-cover-details').count(), 0);
      await assertNoRedundantText(page);
      assert.equal(await page.locator(stage).getAttribute('data-show-id'), show.id);
    }));

    let lateViewer;
    if (isSample) {
      await captureBoth(viewerB, viewerC, 'opening');
      for (const [scene, heading, rankKey, scoreKey, winner] of categories) {
        await waitForScene(viewerB, scene, 'ready');
        await waitForHeading(viewerB, heading);
        await assertNoRedundantText(viewerB);
        const readyOrder = (await laneReadings(viewerB)).map(({ id }) => id);
        assert.deepEqual(readyOrder, expectedDisplayOrder(show.snapshot.teams));
        await observeCategoryReveal(viewerB, scene);
        if (scene === 'performance-race') await assertReadyKeyboard(viewerB, teamCount);
        await Promise.all([viewerB, viewerC].map(page => waitForScene(page, scene, 'playing')));
        if (scene === 'performance-race') await contexts[0].close();
        const readings = await assertCategoryAnimation(viewerB, scene, readyOrder);
        assertCategoryMetrics(readings, scene, show.snapshot.maxRevenue);
        if (scene === 'incident-race') {
          const lateContext = await makeContext(browser);
          contexts.push(lateContext);
          lateViewer = await lateContext.newPage();
          observeBrowserErrors(lateViewer, errors);
          await lateViewer.goto(origin);
          await waitForScene(lateViewer, 'incident-race', 'playing', 3000);
          assert.equal((await lateViewer.evaluate(() => window.sceneChanges))[0]?.key, 'incident-race:playing');
          assert.equal(await lateViewer.locator(stage).getAttribute('data-show-id'), show.id);
          await assertLaneOrder(lateViewer, show.snapshot.teams);
          await lateContext.setOffline(true);
          await lateViewer.locator('#show-connection').waitFor({ state: 'visible', timeout: 2500 });
          await lateContext.setOffline(false);
          await lateViewer.locator('#show-connection').waitFor({ state: 'hidden', timeout: 2500 });
          assert.equal(await lateViewer.locator(stage).getAttribute('data-show-id'), show.id);
          await assertLaneOrder(lateViewer, show.snapshot.teams);
        }
        await Promise.all([viewerB, viewerC].map(page => waitForScene(page, scene)));
        await assertCategoryRevealStable(viewerB, scene, show.snapshot.teams, scoreKey);
        for (const page of [viewerB, viewerC]) {
          await assertNoRedundantText(page);
          await assertCategoryValues(page, show.snapshot.teams, scene, rankKey, scoreKey, winner);
        }
        await captureBoth(viewerB, viewerC, scene);
      }
      await Promise.all([
        assertOverallScenes(viewerB, viewerC, show.snapshot.teams),
        assertReloadDuringOverall(lateViewer, show),
      ]);
      await assertViewerWritesDenied(viewerC, sources, (await state(origin)).revision);
      assert.equal((await state(origin)).show.id, show.id);
    }
    if (teamCount > 12) {
      await waitForScene(viewerC, 'performance-race', 'playing');
      await viewerC.waitForFunction(() => {
        const board = document.querySelector('#presentation[data-scene="performance-race"] .stage-scene-scroll');
        return board?.scrollTop > 0;
      });
      await assertLaneOrder(viewerC, show.snapshot.teams);
    }

    const pages = [viewerB, viewerC, lateViewer].filter(Boolean);
    await Promise.all(pages.map(page => assertFinal(page, expected, show)));
    if (isSample) {
      await assertOverallFrames(viewerB, show.snapshot);
      await assertSampleFinalOrders(viewerC);
    }
    await assertFinalLayout(viewerC, teamCount);
    await assertFinalDetails(viewerC, show.snapshot.teams);
    if (teamCount === 32) await assertEdgeResults(viewerC);
    const a = await viewerB.evaluate(() => window.sceneChanges);
    const b = await viewerC.evaluate(() => window.sceneChanges);
    assert.deepEqual(a.map(({ key }) => key), expectedScenes);
    assert.deepEqual(b.map(({ key }) => key), expectedScenes);
    const displayOrder = expectedDisplayOrder(show.snapshot.teams);
    assertCueOrder(a, displayOrder);
    assertCueOrder(b, displayOrder);
    if (lateViewer) assertCueOrder(await lateViewer.evaluate(() => window.sceneChanges), displayOrder);
    const skew = assertSynchronized(a, b);
    assert.deepEqual(errors, [], 'Unexpected browser errors');
    if (isSample) await captureBoth(viewerB, viewerC, 'final');
    if (teamCount >= 30) {
      await capture(viewerC, `hotel-pulse-mobile-${teamCount}-teams-top.png`);
      await viewerC.locator(finalRows).last().scrollIntoViewIfNeeded();
      await capture(viewerC, `hotel-pulse-mobile-${teamCount}-teams.png`);
    }
    console.log(`${teamCount} teams${isSample ? ' (official example)' : ''}: ${expectedScenes.length} cues, maximum viewer skew ${skew} ms`);
    return { show, expected };
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
}

async function assertRestart(browser, origin, { show, expected }) {
  assert.deepEqual((await state(origin)).show, show);
  const context = await makeContext(browser);
  try {
    const page = await context.newPage();
    await page.goto(origin);
    await assertFinal(page, expected, show);
    assert.deepEqual((await page.evaluate(() => window.sceneChanges)).map(({ key }) => key), ['final:complete']);
  } finally {
    await context.close();
  }
  console.log('Local Worker restart: persistent D1 recovered the timeline, show ID and final scores');
}

async function assertRehearsalIsolation(browser, origin) {
  await reset(browser, origin);
  const [admin, viewer] = await Promise.all([makeContext(browser, adminOptions()), makeContext(browser)]);
  try {
    const [operator, publicPage] = await Promise.all([admin.newPage(), viewer.newPage()]);
    const writes = [];
    const errors = [];
    for (const page of [operator, publicPage]) observeBrowserErrors(page, errors);
    operator.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/admin/')) writes.push(request.url());
    });
    await Promise.all([operator.goto(new URL('/admin?rehearsal=1', origin).href), publicPage.goto(origin)]);
    const initialState = await state(origin);
    await operator.locator('#settings > summary').click();
    await operator.getByRole('button', { name: 'リハーサル', exact: true }).click();
    await operator.locator('#demo-mode').getByText('DEMO / リハーサル').waitFor();
    assert.deepEqual(await scoreRows(operator, '#preview-rows tr'), expectedScores(sampleFinal, rehearsalOrder));
    await operator.getByRole('button', { name: 'リハーサルを開始', exact: true }).click();
    await waitForScene(operator, 'opening');
    await operator.locator('.stage-demo').waitFor();
    await assertWaiting(publicPage);
    const rehearsalTimeline = makeTimeline({ schemaVersion: 2, teamCount: sample.length });
    const rehearsalTimeout = getShowTimeout({ timeline: rehearsalTimeline });
    await waitForScene(operator, 'overall-champion', 'complete', rehearsalTimeout);
    assert.equal((await operator.locator('.stage-champion-name').textContent()).trim(), 'TEAM 5');
    await assertFinal(operator, sampleFinal, undefined, rehearsalTimeout);
    await assertSampleFinalOrders(operator);
    const history = await operator.evaluate(() => window.sceneChanges);
    assert.deepEqual(history.map(({ key }) => key), expectedScenes);
    assertCueOrder(history, rehearsalOrder);
    await assertWaiting(publicPage);
    const afterState = await state(origin);
    assert.equal(afterState.revision, initialState.revision);
    assert.equal(afterState.show, initialState.show);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, [], 'Unexpected browser errors during rehearsal');
  } finally {
    await Promise.all([admin.close(), viewer.close()]);
  }
  console.log('Three-category rehearsal reached TEAM 5 and final automatically. Public and D1 state remained unchanged.');
}

async function routeSavedShow(page, show, elapsedMs) {
  let offsetMs;
  const seek = time => { offsetMs = show.startedAtMs + time - Date.now(); };
  seek(elapsedMs);
  await page.route('**/api/show**', route => route.fulfill({
    json: { revision: 1, serverNowMs: Date.now() + offsetMs, show },
  }));
  return seek;
}

async function assertLegacyPlayback(browser, origin) {
  const timelines = JSON.parse(await readFile(
    new URL('../test/fixtures/legacy-three-category-timelines.json', import.meta.url), 'utf8',
  ));
  const { sources } = fixture(sample.length, true);
  const context = await makeContext(browser);
  const errors = [];
  try {
    const page = await context.newPage();
    observeBrowserErrors(page, errors);
    for (const seconds of ['55', '97']) {
      const timeline = timelines[seconds];
      const show = { id: randomUUID(), startedAtMs: Date.now(), snapshot: buildSnapshot(sources), timeline };
      const scoreCue = timeline.find(({ scene }) => scene === 'performance-score');
      const seek = await routeSavedShow(page, show, scoreCue.fromMs + 250);
      await page.goto(origin);
      await waitForScene(page, 'performance-score');
      await waitForHeading(page, '性能得点表');
      assert.equal(await page.locator(stage).getAttribute('data-show-id'), show.id);
      await assertPerformanceScores(page, show.snapshot.teams);

      seek(timeline.at(-1).fromMs + 250);
      await page.reload();
      await assertFinal(page, sampleFinal, show, 3000);
      await assertSampleFinalOrders(page);
      await page.unroute('**/api/show**');
    }

    const snapshot = { schemaVersion: 1, ...buildLegacySnapshot({ tsv: sources.performanceTsv }) };
    const timeline = [
      { scene: 'opening', phase: 'title', fromMs: 0, toMs: 2000 },
      { scene: 'final', phase: 'complete', fromMs: 2000, toMs: null },
    ];
    const show = { id: randomUUID(), startedAtMs: Date.now(), snapshot, timeline };
    await routeSavedShow(page, show, 2250);
    await page.goto(origin);
    await waitForScene(page, 'final');
    await waitForHeading(page, '最終結果');
    assert.equal(await page.locator(stage).getAttribute('data-show-id'), show.id);
    const rows = await scoreRows(page, '.stage-result-table tbody tr');
    assert.deepEqual(rows.map(([rank, id]) => [rank, id]),
      sampleFinalOrders.performance.map((id, index) => [index + 1, id]));
    assert.deepEqual(errors, [], 'Unexpected browser errors during stored show playback');
  } finally {
    await context.close();
  }
  console.log('Legacy shows: 55- and 97-second timelines retained the performance score scene, and schema 1 reached its final results');
}

async function assertRunnerPreview(browser, origin, path) {
  assert(path, 'Runner preview requires --runner-tsv with a local file path');
  await reset(browser, origin);
  const performanceTsv = await readFile(path, 'utf8');
  const teamIds = parseResultTsv(performanceTsv).map(row => row.group_name);
  const sources = {
    performanceTsv,
    incidentTsv: tsv(['チームID', '障害成功件数', '障害数'], teamIds.map(id => [id, '1', '2'])),
    uiuxTsv: tsv(['チームID', 'UI/UX点数', 'MAX点数'], teamIds.map(id => [id, '1.5', '2'])),
  };
  const [admin, viewer] = await Promise.all([makeContext(browser, adminOptions()), makeContext(browser)]);
  try {
    const [operator, publicPage] = await Promise.all([admin.newPage(), viewer.newPage()]);
    await Promise.all([operator.goto(new URL('/admin', origin).href), publicPage.goto(origin)]);
    const before = await state(origin);
    await uploadSources(operator, sources, teamIds);
    await assertWaiting(publicPage);
    const after = await state(origin);
    assert.equal(after.revision, before.revision);
    assert.equal(after.show, null);
  } finally {
    await Promise.all([admin.close(), viewer.close()]);
  }
  console.log(`Actual runner TSV joined with synthetic category scores for ${teamIds.length} teams in private preview only`);
}

if (captures) await mkdir(captures, { recursive: true });
const runPath = await mkdtemp(join(tempRoot, runPrefix));
const port = await getPort();
let worker;
let browser;
try {
  worker = await startWorker(port, runPath);
  browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  console.log(`Chromium ${browser.version()}, local Worker and D1`);
  for (const scenario of values.cases.split(',')) {
    if (scenario === 'rehearsal') {
      await assertRehearsalIsolation(browser, worker.origin);
      continue;
    }
    if (scenario === 'runner') {
      await assertRunnerPreview(browser, worker.origin, values['runner-tsv']);
      continue;
    }
    if (scenario === 'legacy') {
      await assertLegacyPlayback(browser, worker.origin);
      continue;
    }
    const isSample = scenario === 'sample';
    const teamCount = isSample ? sample.length : Number(scenario);
    assert(Number.isSafeInteger(teamCount) && teamCount > 0, `Invalid browser scenario: ${scenario}`);
    const result = await runCase(browser, worker.origin, teamCount, isSample);
    if (isSample) {
      await worker.stop();
      worker = await startWorker(port, runPath);
      await assertRestart(browser, worker.origin, result);
    }
  }
} finally {
  await Promise.all([worker?.stop(), browser?.close()]);
  if (dirname(runPath) === tempRoot && basename(runPath).startsWith(runPrefix)) {
    await rm(runPath, { recursive: true, force: true, maxRetries: 3 });
  }
}
