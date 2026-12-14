import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeDemoSources } from '../dist/aggregate.mjs';
import { MAX_BYTES, buildSnapshot as buildLegacySnapshot, makeDemoTsv } from '../dist/scoring.mjs';
import { resolveFrame } from '../dist/timeline.mjs';
import { handlePresentationApi, verifyAdmin } from '../server/api.mjs';
import { openPresentationDatabase } from './helpers/sqlite-d1.mjs';

const ORIGIN = 'https://hotel-pulse.example.invalid';
const ADMIN_EMAIL = 'operator@example.invalid';
const ADMIN = {
  'oai-authenticated-user-id': 'site-local-operator',
  'oai-authenticated-user-email': ADMIN_EMAIL.toUpperCase()
};
const VIEWER = {
  'oai-authenticated-user-id': 'site-local-viewer',
  'oai-authenticated-user-email': 'viewer@example.invalid'
};

function request(path, { method = 'GET', body, headers = {} } = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: method === 'POST' ? {
      Origin: ORIGIN, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...headers
    } : headers,
    body: method === 'POST' ? JSON.stringify(body) : undefined
  });
}

function run(env, path, options) {
  return handlePresentationApi(request(path, options), env);
}

function startBody(overrides = {}) {
  return { requestId: crypto.randomUUID(), expectedRevision: 0, ...makeDemoSources(), ...overrides };
}

function makeSources(teamCount, teamIdPrefix = '') {
  const sources = Object.fromEntries(Object.entries(makeDemoSources()).map(([field, tsv]) => [field, [tsv.split(/\r?\n/u, 1)[0]]]));
  for (let i = 1; i <= teamCount; i++) {
    const teamId = teamIdPrefix + i;
    sources.performanceTsv.push([
      `https://team-${i}.example.invalid`, teamId, i * 1000, i * 10_000_000,
      'PROVISIONAL', `load-k6-${String(i).padStart(32, '0')}`
    ].join('\t'));
    sources.incidentTsv.push(`${teamId}\t${i}\t${teamCount}`);
    sources.uiuxTsv.push(`${teamId}\t${i}\t${teamCount}`);
  }
  return Object.fromEntries(Object.entries(sources).map(([field, rows]) => [field, rows.join('\n')]));
}

function start(env, body, headers = ADMIN) {
  return run(env, '/api/admin/start', { method: 'POST', body, headers });
}

function reset(env, body, headers = ADMIN) {
  return run(env, '/api/admin/reset', { method: 'POST', body, headers });
}

function fixture(t, path) {
  const DB = openPresentationDatabase(path);
  const env = { DB, PRESENTATION_ADMIN_EMAILS: ADMIN_EMAIL };
  t.after(() => DB.close());
  return env;
}

test('only an allowlisted Sites identity may access status, start or reset', async t => {
  const env = fixture(t);
  for (const [headers, status] of [[{}, 401], [VIEWER, 403]]) {
    assert.equal((await run(env, '/api/admin/status', { headers })).status, status);
    assert.equal((await start(env, startBody(), headers)).status, status);
    assert.equal((await reset(env, { confirm: true, expectedRevision: 0 }, headers)).status, status);
  }

  assert.equal(verifyAdmin(request('/admin', { headers: ADMIN }), {}), false);
  assert.equal(verifyAdmin(request('/admin', { headers: ADMIN }), { PRESENTATION_ADMIN_IDS: 'site-local-operator' }), true);
  assert.equal(verifyAdmin(request('/admin', { headers: { 'oai-authenticated-user-email': ADMIN_EMAIL } }), env), false);
  assert.equal((await run(env, '/api/admin/status', { headers: ADMIN })).status, 200);
  const publicResponse = await run(env, '/api/show');
  assert.match(publicResponse.headers.get('cache-control'), /no-store/u);
  assert.equal((await publicResponse.json()).show, null);
});

test('admin writes require the same origin and JSON', async t => {
  const env = fixture(t);
  assert.equal((await start(env, startBody(), { ...ADMIN, Origin: 'https://off-site.example.invalid' })).status, 403);
  assert.equal((await start(env, startBody(), { ...ADMIN, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await start(env, startBody(), { ...ADMIN, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await run(env, '/api/admin/start', { headers: ADMIN })).status, 405);
  assert.equal((await reset(env, { confirm: true, expectedRevision: 0 }, { ...ADMIN, Origin: 'null' })).status, 403);
});

test('server bounds request size and validates schema and source TSV', async t => {
  const env = fixture(t);
  assert.equal((await start(env, startBody(), { ...ADMIN, 'Content-Length': '9000000' })).status, 413);
  const oversizedRequest = await start(env, startBody({ performanceTsv: 'x'.repeat(8 * 1024 * 1024) }));
  assert.equal(oversizedRequest.status, 413);
  assert.equal((await oversizedRequest.json()).code, 'request_too_large');
  const malformed = new Request(`${ORIGIN}/api/admin/start`, {
    method: 'POST', headers: { ...ADMIN, Origin: ORIGIN, 'Content-Type': 'application/json' }, body: '{'
  });
  assert.equal((await handlePresentationApi(malformed, env)).status, 400);

  const sources = makeDemoSources();
  for (const body of [null, startBody({ teamCount: 6 }), startBody({ expectedTeams: 6 }),
    startBody({ expectedRevision: -1 }), startBody({ requestId: 'none' }),
    startBody({ overallRecords: {} }), startBody({ ranking: [] }),
    startBody({ incidentTsv: undefined }), startBody({ uiuxTsv: 0 }),
    startBody({ performanceTsv: sources.performanceTsv.split('\n')[0] }),
    startBody({ performanceTsv: sources.performanceTsv.replace('75000000', '1') }),
    startBody({ incidentTsv: 'チームID\t障害成功件数\t障害数\n1\t40\t40' }),
    startBody({ uiuxTsv: sources.uiuxTsv.replace('5\t40\t40', '5\t41\t40') })]) {
    assert.equal((await start(env, body)).status, 400);
  }
  assert.equal((await (await run(env, '/api/show')).json()).show, null);
});

test('server checks the separate UTF-8 upload limit for each of the three source TSVs', async t => {
  const env = fixture(t);
  const tsv = 'あ'.repeat(Math.floor(MAX_BYTES / 3) + 1);
  assert.ok(tsv.length < MAX_BYTES);
  for (const [field, filename] of Object.entries({
    performanceTsv: 'result.tsv', incidentTsv: 'incident_result.tsv', uiuxTsv: 'uiux_result.tsv'
  })) {
    const response = await start(env, startBody({ [field]: tsv }));
    assert.equal(response.status, 413);
    const error = await response.json();
    assert.equal(error.code, 'tsv_too_large');
    assert.equal(error.field, field);
    assert.ok(error.error.startsWith(filename));
  }
  assert.equal((await (await run(env, '/api/show')).json()).show, null);
});

test('competing starts commit a single revision and never replace published data', async t => {
  const env = fixture(t);
  const before = Date.now();
  const [first, second] = await Promise.all([start(env, startBody()), start(env, startBody())]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  const { show, revision } = await (first.ok ? first : second).json();
  assert.equal(revision, 1);
  assert.equal(show.snapshot.schemaVersion, 2);
  assert.equal(show.snapshot.teamCount, 6);
  assert.deepEqual(resolveFrame(show.timeline, 13_000), { scene: 'incident-race', phase: 'ready', progress: 0, sceneProgress: 0 });
  assert.deepEqual(show.timeline.at(-1), { scene: 'final', phase: 'complete', fromMs: 52_000, toMs: null });
  const sorted = [...show.snapshot.teams].sort((a, b) => a.overallRank - b.overallRank);
  assert.deepEqual(sorted.map(team => [team.teamId, team.performanceScore, team.incidentScore, team.uiScore, team.totalScore]), [
    ['5', 28, 38, 20, 86], ['3', 34, 32, 18, 84], ['1', 30, 40, 12, 82],
    ['6', 21, 35, 16, 72], ['4', 26, 30, 15, 71], ['2', 40, 18, 10, 68]
  ]);
  assert.ok(show.startedAtMs >= before + 2000);
  assert.equal((await start(env, { ...startBody(), expectedRevision: 1 })).status, 409);
  const publicJson = await (await run(env, '/api/show')).text();
  assert.deepEqual(JSON.parse(publicJson).show, show);
  const persisted = await env.DB.prepare('SELECT payload_json FROM presentation_state WHERE id = 1').first();
  for (const serialized of [publicJson, persisted.payload_json]) {
    assert.doesNotMatch(serialized, /site_url|run_id|load-k6-|\.example\.invalid|performanceTsv|incidentTsv|uiuxTsv|request_hash|oai-authenticated/u);
  }
  const compact = await (await run(env, '/api/show?revision=1')).json();
  assert.equal(compact.unchanged, true);
  assert.equal(Object.hasOwn(compact, 'show'), false);
  assert.deepEqual((await (await run(env, '/api/show?revision=0')).json()).show, show);
});

test('the same request binds to one start time even on concurrent retry', async t => {
  const env = fixture(t);
  const body = startBody();
  const replies = await Promise.all([start(env, body), start(env, body)]);
  assert.deepEqual(replies.map(reply => reply.status), [200, 200]);
  const [first, second] = await Promise.all(replies.map(reply => reply.json()));
  assert.deepEqual(first.show, second.show);
  assert.equal(first.show.id, body.requestId);
  assert.equal(first.revision, 1);
  for (const field of ['performanceTsv', 'incidentTsv', 'uiuxTsv']) {
    assert.equal((await start(env, { ...body, [field]: body[field] + '\n' })).status, 409);
  }
  assert.deepEqual((await (await start(env, body)).json()).show, first.show);
});

test('one atomic snapshot handles 100 teams without a separately configured team count', async t => {
  const env = fixture(t);
  const response = await start(env, startBody(makeSources(100)));
  assert.equal(response.status, 200);
  const { show } = await response.json();
  assert.equal(show.snapshot.teamCount, 100);
  assert.equal(show.snapshot.teams.find(team => team.overallRank === 1)?.teamId, '100');
  assert.deepEqual((await (await run(env, '/api/show')).json()).show, show);
  const { count } = await env.DB.prepare('SELECT count(*) AS count FROM presentation_team_chunks').first();
  assert.equal(count, 0);
});

test('oversized snapshots commit and read UTF-8 chunks atomically and remove them on reset', async t => {
  const env = fixture(t);
  const sources = makeSources(6_500, 'チーム🌐');
  for (const tsv of Object.values(sources)) assert.ok(Buffer.byteLength(tsv, 'utf8') < MAX_BYTES);

  const body = startBody(sources);
  const differentBody = { ...body, incidentTsv: body.incidentTsv.replace(/\t6500\t6500$/u, '\t6499\t6500') };
  const [first, second] = await Promise.all([start(env, body), start(env, differentBody)]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  const acceptedBody = first.ok ? body : differentBody;
  const { show } = await (first.ok ? first : second).json();
  assert.ok(Buffer.byteLength(JSON.stringify(show.snapshot), 'utf8') > 2_000_000);
  assert.equal(show.snapshot.teamCount, 6_500);
  const lastTeam = show.snapshot.teams.find(team => team.teamId === 'チーム🌐6500');
  assert.equal(lastTeam.incidentSuccess, first.ok ? 6500 : 6499);

  const row = await env.DB.prepare('SELECT payload_json FROM presentation_state WHERE id = 1').first();
  const header = JSON.parse(row.payload_json);
  const parts = await env.DB.prepare(`
    SELECT count(*) AS count, max(length(CAST(teams_json_part AS BLOB))) AS bytes
    FROM presentation_team_chunks WHERE show_id = ?
  `).bind(body.requestId).first();
  assert.equal(Object.hasOwn(header.snapshot, 'teams'), false);
  assert.ok(parts.count > 1);
  assert.equal(parts.count, header.teamChunkCount);
  assert.ok(parts.bytes <= 512 * 1024 + 3);
  assert.deepEqual((await (await run(env, '/api/show')).json()).show, show);
  assert.deepEqual((await (await start(env, acceptedBody)).json()).show, show);

  const compactDb = { ...env.DB, batch() { throw new Error('Unchanged polling must skip the chunks'); } };
  const compact = await (await run({ DB: compactDb }, '/api/show?revision=1')).json();
  assert.equal(compact.unchanged, true);

  const racedReadDb = {
    ...env.DB,
    async batch(statements) {
      const result = await reset(env, { confirm: true, expectedRevision: 1 });
      assert.equal(result.status, 200);
      return env.DB.batch(statements);
    }
  };
  const cleared = await (await run({ DB: racedReadDb }, '/api/show')).json();
  assert.equal(cleared.revision, 2);
  assert.equal(cleared.show, null);
  assert.equal((await env.DB.prepare('SELECT count(*) AS count FROM presentation_team_chunks').first()).count, 0);
});

test('existing legacy results remain viewable, and old requests cannot start a new show', async t => {
  const env = fixture(t);
  const priorRequest = { requestId: crypto.randomUUID(), expectedRevision: 0, tsv: makeDemoTsv(), overallRecords: null };
  const payload = {
    snapshot: buildLegacySnapshot(priorRequest),
    timeline: [
      { scene: 'opening', phase: 'title', fromMs: 0, toMs: 2000 },
      { scene: 'final', phase: 'complete', fromMs: 2000, toMs: null }
    ]
  };
  const startedAtMs = Date.now() - 10_000;
  const hash = createHash('sha256').update(JSON.stringify(priorRequest)).digest('hex');
  await env.DB.batch([
    env.DB.prepare('UPDATE presentation_state SET revision = 1, show_id = ?, started_at_ms = ?, payload_json = ? WHERE id = 1')
      .bind(priorRequest.requestId, startedAtMs, JSON.stringify(payload)),
    env.DB.prepare('INSERT INTO presentation_requests (request_id, request_hash) VALUES (?, ?)')
      .bind(priorRequest.requestId, hash)
  ]);
  const state = await (await run(env, '/api/show')).json();
  assert.deepEqual(state.show, { id: priorRequest.requestId, startedAtMs, ...payload });
  assert.equal(state.revision, 1);
  assert.equal((await start(env, priorRequest)).status, 400);
  assert.equal((await reset(env, { confirm: true, expectedRevision: 1 })).status, 200);
  assert.equal((await start(env, startBody({ requestId: priorRequest.requestId, expectedRevision: 2 }))).status, 409);
  const next = await (await start(env, startBody({ expectedRevision: 2 }))).json();
  assert.equal(next.revision, 3);
  assert.equal(next.show.snapshot.schemaVersion, 2);
});

test('reset requires confirmation and current revision, and historical requests cannot be replayed', async t => {
  const env = fixture(t);
  const body = startBody();
  assert.equal((await start(env, body)).status, 200);
  assert.equal((await reset(env, { confirm: false, expectedRevision: 1 })).status, 400);
  assert.equal((await reset(env, { confirm: true, expectedRevision: 0 })).status, 409);
  const cleared = await reset(env, { confirm: true, expectedRevision: 1 });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).revision, 2);
  assert.equal((await (await run(env, '/api/show')).json()).show, null);
  assert.equal((await start(env, body)).status, 409);
  assert.equal((await start(env, { ...body, expectedRevision: 2 })).status, 409);
  assert.equal((await start(env, { ...startBody(), expectedRevision: 2 })).status, 200);
});

test('the stored presentation restores its final result after the database client restarts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hotel-pulse-db-'));
  const path = join(directory, 'state.sqlite');
  let database = openPresentationDatabase(path);
  try {
    const saved = await (await start({ DB: database, PRESENTATION_ADMIN_EMAILS: ADMIN_EMAIL }, startBody())).json();
    database.close();
    database = openPresentationDatabase(path);
    const restored = await (await run({ DB: database }, '/api/show')).json();
    assert.deepEqual(restored.show, saved.show);
    assert.equal(resolveFrame(restored.show.timeline, 86_400_000).scene, 'final');
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a deployment with unavailable D1 produces a no-cache retryable response', async () => {
  const broken = { DB: { prepare() { throw new Error('Private D1 details'); } } };
  const response = await run(broken, '/api/show');
  assert.equal(response.status, 503);
  assert.match(response.headers.get('cache-control'), /no-store/u);
  const fields = await response.json();
  assert.equal(fields.code, 'database_unavailable');
  assert.doesNotMatch(fields.error, /Private D1 details/u);
});
