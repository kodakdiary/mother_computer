import { buildSnapshot } from '../dist/aggregate.mjs';
import { MAX_BYTES, resultTsvExceedsLimit } from '../dist/scoring.mjs';
import { makeTimeline } from '../dist/timeline.mjs';

const START_DELAY_MS = 2000;
// Leave memory for UTF-8 decoding, JSON parsing and scoring in the shared Worker isolate.
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
// D1 limits a complete row to 2,000,000 bytes. Leave room for the row's other columns.
const MAX_INLINE_BYTES = 1_999_000;
const CHUNK_BYTES = 512 * 1024;
const ENCODER = new TextEncoder();
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;
const TSV_FILES = {
  performanceTsv: 'result.tsv',
  incidentTsv: 'incident_result.tsv',
  uiuxTsv: 'uiux_result.tsv'
};
const TSV_FIELDS = Object.keys(TSV_FILES);
const START_FIELDS = new Set(['requestId', 'expectedRevision', ...TSV_FIELDS]);
const ADMIN_METHODS = new Map([
  ['/api/admin/status', 'GET'],
  ['/api/admin/start', 'POST'],
  ['/api/admin/reset', 'POST']
]);

export function json(body, status = 200, headers = {}) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff',
      ...headers
    }
  });
}

function errorResponse(error, status, code, headers) {
  return json({ error, code }, status, headers);
}

function identityId(request) {
  return request.headers.get('oai-authenticated-user-id')?.trim();
}

export function hasSitesIdentity(request) {
  return Boolean(identityId(request));
}

export function verifyAdmin(request, env) {
  // Sites dispatch supplies these identity headers after authentication.
  const id = identityId(request);
  if (!id) return false;
  const email = request.headers.get('oai-authenticated-user-email')?.trim().toLowerCase();
  const ids = (env.PRESENTATION_ADMIN_IDS ?? '').split(',').map(value => value.trim());
  const emails = (env.PRESENTATION_ADMIN_EMAILS ?? '').toLowerCase().split(',').map(value => value.trim());
  return ids.includes(id) || Boolean(email && emails.includes(email));
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function parseStart(body) {
  if (!isObject(body) || !Object.keys(body).every(key => START_FIELDS.has(key)) ||
    typeof body.requestId !== 'string' || !UUID.test(body.requestId) ||
    !validRevision(body.expectedRevision) || TSV_FIELDS.some(field => typeof body[field] !== 'string')) {
    throw new Error('結果発表のリクエストが不正です。3部門のTSVを指定してください。');
  }

  return { ...body, requestId: body.requestId.toLowerCase() };
}

async function readJson(request) {
  const length = request.headers.get('Content-Length');
  if (length !== null && Number(length) > MAX_REQUEST_BYTES) {
    return { tooLarge: true };
  }
  if (!request.body) throw new Error('リクエスト本文がありません。');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let content = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return { body: JSON.parse(content + decoder.decode()) };
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST_BYTES) {
        await reader.cancel();
        return { tooLarge: true };
      }
      content += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function readState(db, knownRevision = null) {
  const header = db.prepare(`
    SELECT state.revision, state.show_id, state.started_at_ms, requests.request_hash,
      CASE WHEN state.revision = ? THEN NULL ELSE state.payload_json END AS payload_json
    FROM presentation_state AS state
    LEFT JOIN presentation_requests AS requests ON requests.request_id = state.show_id
    WHERE state.id = 1
  `).bind(knownRevision);
  const row = await header.first();
  if (!row) throw new Error('Presentation state was not initialized');
  const payload = readPayload(row);
  if (payload?.teamChunkCount === undefined) return { ...row, payload };

  // Read the current header and its chunks in one transaction in case a reset
  // or a new start committed after the first lookup.
  const [headers, chunks] = await db.batch([
    header,
    db.prepare(`
      SELECT part.chunk_index, part.teams_json_part
      FROM presentation_team_chunks AS part
      JOIN presentation_state AS state ON state.show_id = part.show_id
      WHERE state.id = 1 AND state.revision IS NOT ?
      ORDER BY part.chunk_index
    `).bind(knownRevision)
  ]);
  const current = headers.results[0];
  if (!current) throw new Error('Presentation state was not initialized');
  const currentPayload = readPayload(current);
  if (currentPayload?.teamChunkCount !== undefined) {
    const parts = chunks.results;
    if (parts.length !== currentPayload.teamChunkCount || parts.some((part, index) => part.chunk_index !== index)) {
      throw new Error('Presentation team data is incomplete');
    }
    const teams = JSON.parse(parts.map(part => part.teams_json_part).join(''));
    if (!Array.isArray(teams) || teams.length !== currentPayload.snapshot.teamCount) {
      throw new Error('Presentation team data is invalid');
    }
    currentPayload.snapshot.teams = teams;
  }
  return { ...current, payload: currentPayload };
}

function readPayload(row) {
  return row.payload_json === null ? null : JSON.parse(row.payload_json);
}

async function readPublicState(db, knownRevision) {
  const revision = /^(?:0|[1-9][0-9]*)$/u.test(knownRevision ?? '') && validRevision(Number(knownRevision))
    ? Number(knownRevision)
    : null;
  const row = await readState(db, revision);
  if (row.revision === revision) return { revision, serverNowMs: Date.now(), unchanged: true };
  return publicState(row);
}

function publicState(row, payload = row.payload) {
  return {
    revision: row.revision,
    serverNowMs: Date.now(),
    show: row.show_id ? {
      id: row.show_id,
      startedAtMs: row.started_at_ms,
      snapshot: payload.snapshot,
      timeline: payload.timeline
    } : null
  };
}

function prepareSnapshot(payload) {
  const inline = JSON.stringify(payload);
  if (ENCODER.encode(inline).byteLength <= MAX_INLINE_BYTES) return { header: inline, chunks: [] };

  const { teams, ...snapshot } = payload.snapshot;
  const bytes = ENCODER.encode(JSON.stringify(teams));
  const decoder = new TextDecoder();
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
    const end = Math.min(offset + CHUNK_BYTES, bytes.length);
    chunks.push(decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.length }));
  }
  return {
    header: JSON.stringify({ snapshot, timeline: payload.timeline, teamChunkCount: chunks.length }),
    chunks
  };
}

function conflict() {
  return errorResponse('発表済み、または状態が更新されています。最新の状態を確認してください。', 409, 'conflict');
}

function repeatedStart(row, requestHash) {
  return row.request_hash === requestHash
    ? json(publicState(row))
    : errorResponse('同じ発表リクエストIDに異なるデータが送信されました。', 409, 'conflict');
}

async function startShow(db, body) {
  let input;
  try {
    input = parseStart(body);
  } catch (error) {
    return errorResponse(error.message, 400, 'invalid_input');
  }

  const oversizedField = TSV_FIELDS.find(field => resultTsvExceedsLimit(input[field]));
  if (oversizedField) {
    return json({
      error: `${TSV_FILES[oversizedField]}のサイズが上限（${MAX_BYTES / (1024 * 1024)} MiB）を超えています。`,
      code: 'tsv_too_large',
      field: oversizedField
    }, 413);
  }

  const existing = await readState(db);
  if (existing.show_id !== input.requestId && (existing.show_id || existing.revision !== input.expectedRevision)) return conflict();

  const tsvPayload = JSON.stringify(TSV_FIELDS.map(field => input[field]));
  const digest = await crypto.subtle.digest('SHA-256', ENCODER.encode(tsvPayload));
  const requestHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  if (existing.show_id === input.requestId) return repeatedStart(existing, requestHash);

  let snapshot;
  try {
    snapshot = buildSnapshot(input);
  } catch (error) {
    return errorResponse(error.message, 400, 'invalid_input');
  }
  const payload = { snapshot, timeline: makeTimeline(snapshot) };
  const { header, chunks } = prepareSnapshot(payload);

  const now = Date.now();
  // A winning revision and matching receipt are necessary to write any team
  // chunks. A competing request with the same UUID and different TSVs cannot add to them.
  const [updated] = await db.batch([
    db.prepare(`
      UPDATE presentation_state
      SET revision = revision + 1, show_id = ?, started_at_ms = ?, payload_json = ?, updated_at_ms = ?
      WHERE id = 1 AND revision = ? AND show_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM presentation_requests WHERE request_id = ?)
      RETURNING *
    `).bind(input.requestId, now + START_DELAY_MS, header, now, input.expectedRevision, input.requestId),
    db.prepare(`
      INSERT INTO presentation_requests (request_id, request_hash)
      SELECT show_id, ? FROM presentation_state WHERE id = 1 AND show_id = ? AND revision = ?
      ON CONFLICT (request_id) DO NOTHING
    `).bind(requestHash, input.requestId, input.expectedRevision + 1),
    ...chunks.map((part, index) => db.prepare(`
      INSERT INTO presentation_team_chunks (show_id, chunk_index, teams_json_part)
      SELECT state.show_id, ?, ?
      FROM presentation_state AS state
      JOIN presentation_requests AS requests ON requests.request_id = state.show_id
      WHERE state.id = 1 AND state.show_id = ? AND state.revision = ? AND requests.request_hash = ?
      ON CONFLICT (show_id, chunk_index) DO NOTHING
    `).bind(index, part, input.requestId, input.expectedRevision + 1, requestHash))
  ]);
  if (updated.results[0]) return json(publicState(updated.results[0], payload));

  const latest = await readState(db);
  return latest.show_id === input.requestId ? repeatedStart(latest, requestHash) : conflict();
}

async function resetShow(db, body) {
  if (!isObject(body) || !Object.keys(body).every(key => ['confirm', 'expectedRevision'].includes(key)) ||
    body.confirm !== true || !validRevision(body.expectedRevision)) {
    return errorResponse('リセットには確認操作が必要です。', 400, 'invalid_input');
  }

  const [updated] = await db.batch([
    db.prepare(`
      UPDATE presentation_state
      SET revision = revision + 1, show_id = NULL, started_at_ms = NULL, payload_json = NULL, updated_at_ms = ?
      WHERE id = 1 AND revision = ? AND show_id IS NOT NULL
      RETURNING *
    `).bind(Date.now(), body.expectedRevision),
    db.prepare(`
      DELETE FROM presentation_team_chunks
      WHERE show_id IS NOT (SELECT show_id FROM presentation_state WHERE id = 1)
    `)
  ]);
  const row = updated.results[0];
  return row ? json(publicState(row)) : conflict();
}

export async function handlePresentationApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const adminMethod = ADMIN_METHODS.get(path);
  const expectedMethod = path === '/api/show' ? 'GET' : adminMethod;
  if (!expectedMethod) return errorResponse('ページが見つかりません。', 404, 'not_found');

  if (adminMethod && !hasSitesIdentity(request)) {
    return errorResponse('運営者としてログインしてください。', 401, 'sign_in_required');
  }
  if (adminMethod && !verifyAdmin(request, env)) {
    return errorResponse('運営画面を操作する権限がありません。', 403, 'forbidden');
  }
  if (request.method !== expectedMethod) {
    return errorResponse('この操作は許可されていません。', 405, 'method_not_allowed', { Allow: expectedMethod });
  }

  let body;
  if (expectedMethod === 'POST') {
    const fetchSite = request.headers.get('Sec-Fetch-Site');
    if (request.headers.get('Origin') !== url.origin || (fetchSite && fetchSite !== 'same-origin')) {
      return errorResponse('運営画面から操作してください。', 403, 'origin_not_allowed');
    }
    const contentType = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return errorResponse('JSON形式のリクエストが必要です。', 415, 'unsupported_media_type');
    }
    try {
      const input = await readJson(request);
      if (input.tooLarge) return errorResponse('送信データが8 MiBを超えています。', 413, 'request_too_large');
      body = input.body;
    } catch {
      return errorResponse('リクエストのJSONを読み込めません。', 400, 'invalid_input');
    }
  }

  try {
    const db = env.DB;
    if (path === '/api/show') return json(await readPublicState(db, url.searchParams.get('revision')));
    if (expectedMethod === 'GET') return json(publicState(await readState(db)));
    if (path === '/api/admin/start') return await startShow(db, body);
    return await resetShow(db, body);
  } catch (error) {
    console.error('Presentation database unavailable', error.name);
    return errorResponse('発表データに接続できませんでした。少し待ってから再試行してください。', 503, 'database_unavailable');
  }
}
