import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSnapshot, makeDemoSources } from '../dist/aggregate.mjs';
import { createShowSync } from '../dist/show-sync.mjs';
import { makeTimeline } from '../dist/timeline.mjs';
import legacyTimelines from './fixtures/legacy-three-category-timelines.json' with { type: 'json' };

const snapshot = {
  teamCount: 1,
  teams: [{ groupName: 'TEAM A', rank: 1, successCount: 100, revenue: 1_000_000, performanceScore: 40, originalIndex: 0 }],
  staticOnly: false,
  overall: null,
};
const show = { id: 'show-a', startedAtMs: 100_000, snapshot, timeline: makeTimeline(snapshot) };

async function settle() {
  await new Promise(resolve => setImmediate(resolve));
}

function setup(t, responses, initialize = () => {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const connections = [];
  const frames = [];
  const shows = [];
  const animationCallbacks = new Map();
  const browserWindow = new EventTarget();
  let nextAnimationId = 0;
  let localMs = 0;
  let waiting = 0;
  const globals = {
    window: browserWindow,
    document: Object.assign(new EventTarget(), { hidden: false }),
    performance: { now: () => localMs },
    requestAnimationFrame(callback) {
      animationCallbacks.set(++nextAnimationId, callback);
      return nextAnimationId;
    },
    cancelAnimationFrame(id) { animationCallbacks.delete(id); },
    async fetch(path) {
      requests.push(path);
      const response = responses.shift();
      if (!response) throw new Error('Network unavailable');
      return { ok: true, async json() { return response; } };
    },
  };

  const savedDescriptors = new Map();
  for (const [name, value] of Object.entries(globals)) {
    savedDescriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  const sync = createShowSync({
    onNewShow(value) {
      initialize(value);
      shows.push(value.id);
    },
    onFrame(frame) { frames.push(frame); },
    onWaiting() { waiting++; },
    onConnection(connected) { connections.push(connected); },
  });
  t.after(() => {
    sync.stop();
    for (const [name, prior] of savedDescriptors) {
      if (prior) Object.defineProperty(globalThis, name, prior);
      else delete globalThis[name];
    }
  });
  sync.start();

  return {
    requests, connections, frames, shows, animationCallbacks,
    get waiting() { return waiting; },
    async tick(ms) {
      localMs += ms;
      t.mock.timers.tick(ms);
      await settle();
    },
    drawAt(ms) {
      localMs = ms;
      const pending = [...animationCallbacks.values()];
      animationCallbacks.clear();
      for (const callback of pending) callback();
    },
    async online() {
      browserWindow.dispatchEvent(new Event('online'));
      await settle();
    },
  };
}

test('waiting polls back off after failures and restore the healthy cadence on success', async t => {
  const waiting = { revision: 0, serverNowMs: 100_000, show: null };
  const sync = setup(t, [waiting, null, null, { revision: 0, serverNowMs: 106_300, unchanged: true }]);
  await settle();
  await sync.tick(900);
  await sync.tick(1_799);
  assert.equal(sync.requests.length, 2);
  await sync.tick(1);
  await sync.tick(3_599);
  assert.equal(sync.requests.length, 3);
  await sync.tick(1);
  assert.deepEqual(sync.connections, [true, false, false, true]);
  await sync.tick(900);
  assert.deepEqual(sync.requests, ['/api/show', ...Array(4).fill('/api/show?revision=0')]);
});

test('a final result polls less often and reinitializes only for a new show ID', async t => {
  const final = { revision: 1, serverNowMs: 124_000, show };
  const sync = setup(t, [final, { ...final, revision: 2 }, { revision: 3, serverNowMs: 128_000, show: null }]);
  await settle();
  assert.equal(sync.frames.at(-1).scene, 'final');
  assert.equal(sync.animationCallbacks.size, 0);
  await sync.tick(1_999);
  assert.equal(sync.requests.length, 1);
  await sync.tick(1);
  assert.deepEqual(sync.shows, [show.id]);
  await sync.tick(2_000);
  assert.equal(sync.waiting, 1);
  await sync.tick(900);
  assert.equal(sync.requests.at(-1), '/api/show?revision=3');
});

test('an active show keeps drawing during a failure and immediately polls on reconnect', async t => {
  const sync = setup(t, [
    { revision: 1, serverNowMs: 100_000, show },
    null,
    { revision: 1, serverNowMs: 105_000, unchanged: true },
  ]);
  await settle();
  assert.equal(sync.frames.at(-1).scene, 'opening');
  await sync.tick(900);
  assert.equal(sync.connections.at(-1), false);
  sync.drawAt(5_000);
  assert.equal(sync.frames.at(-1).scene, 'race');
  assert.equal(sync.frames.at(-1).phase, 'playing');
  await sync.online();
  assert.equal(sync.requests.length, 3);
  assert.equal(sync.connections.at(-1), true);
  assert.deepEqual(sync.shows, [show.id]);
});

function threePartShow(sources = makeDemoSources()) {
  const scoreSnapshot = buildSnapshot(sources);
  return { ...show, id: 'three-part-a', snapshot: scoreSnapshot, timeline: makeTimeline(scoreSnapshot) };
}

test('a late viewer accepts the complete server-scored three-part show and opens at the current cue', async t => {
  const sources = makeDemoSources();
  const maximum = 10_000_000_000_000_000_000_000_000_000n + 8n * 3_333_333_444_477n;
  sources.uiuxTsv = sources.uiuxTsv.replace('5\t40\t40', `5\t${maximum - 1n}\t${maximum}`);
  const current = threePartShow(sources);
  const uiux = current.timeline.find(cue => cue.scene === 'uiux-race' && cue.phase === 'playing');
  const sync = setup(t, [{ revision: 2, serverNowMs: current.startedAtMs + uiux.fromMs + 800, show: current }]);
  await settle();
  assert.deepEqual(sync.shows, [current.id]);
  assert.equal(sync.frames[0].scene, 'uiux-race');
  assert.equal(sync.frames[0].phase, 'playing');
  assert.deepEqual(sync.connections, [true]);
});

for (const [seconds, timeline] of Object.entries(legacyTimelines)) {
  test(`a late viewer can replay the saved ${seconds}-second three-part show through the final cue`, async t => {
    const current = { ...threePartShow(), timeline };
    const previousScoreTable = timeline.find(cue => cue.scene === 'performance-score');
    const elapsedMs = previousScoreTable.fromMs;
    const sync = setup(t, [{ revision: 2, serverNowMs: current.startedAtMs + elapsedMs, show: current }]);
    await settle();
    assert.deepEqual(sync.shows, [current.id]);
    assert.deepEqual(sync.connections, [true]);
    assert.equal(sync.frames.at(-1).scene, 'performance-score');
    sync.drawAt(previousScoreTable.toMs - elapsedMs);
    assert.equal(sync.frames.at(-1).scene, 'incident-race');
    sync.drawAt(Number(seconds) * 1_000 - elapsedMs);
    assert.equal(sync.frames.at(-1).scene, 'final');
  });
}

test('invalid three-part payloads cannot replace the last valid show or advance its revision', async t => {
  const current = threePartShow();
  const invalid = threePartShow();
  invalid.id = 'invalid';
  invalid.snapshot.teams[0].uiuxMax = '0';
  const sync = setup(t, [
    { revision: 2, serverNowMs: current.startedAtMs, show: current },
    { revision: 3, serverNowMs: current.startedAtMs + 900, show: invalid },
    { revision: 3, serverNowMs: current.startedAtMs + 2_700, show: { ...current, id: 'wrong-timeline', timeline: show.timeline } },
  ]);
  await settle();
  await sync.tick(900);
  await sync.tick(1_800);
  assert.deepEqual(sync.shows, [current.id]);
  assert.deepEqual(sync.connections, [true, false, false]);
  assert.deepEqual(sync.requests, ['/api/show', '/api/show?revision=2', '/api/show?revision=2']);
});

test('a failed renderer initialization can retry the same full snapshot', async t => {
  const current = threePartShow();
  const response = { revision: 2, serverNowMs: current.startedAtMs, show: current };
  let attempts = 0;
  const sync = setup(t, [response, response], () => {
    if (++attempts === 1) throw new Error('Renderer initialization failed');
  });
  await settle();
  await sync.tick(1_800);
  assert.deepEqual(sync.requests, ['/api/show', '/api/show']);
  assert.deepEqual(sync.connections, [false, true]);
  assert.deepEqual(sync.shows, [current.id]);
});
