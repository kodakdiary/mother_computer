import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleApi, PRICE_JPY } from '../src/api.mjs';
import { withLegacySingleLane } from '../src/legacy-booking-workload.mjs';

const migrations = [
  '0000_bookings.sql',
  '0001_preview_bookings.sql',
  '0002_preview_account_rate.sql',
  '0003_guest_contact.sql',
].map(name => readFileSync(new URL('../drizzle/' + name, import.meta.url), 'utf8'));
const host = 'https://hotel-pulse.example.invalid';
const externalOrigin = 'https://other.example.invalid';
const bookingRoute = '/api/v1/bookings';
const previewRoute = '/api/v1/demo-bookings';
const reservationRoute = '/api/v1/reservations';
const statsRoute = '/api/v1/stats';
const competitionToken = 'test-run-bearer-token-only';
const competitionAuth = 'Bearer ' + competitionToken;
const guest = {
  guest_name: 'Test Guest',
  guest_email: 'test-guest@example.invalid',
  guest_phone: '+1 (202) 555-0142',
};

function makeDatabase(schema = migrations) {
  const database = new DatabaseSync(':memory:');
  for (const migration of schema) database.exec(migration);
  return database;
}

function makeEnv(t, extra = {}, database = makeDatabase()) {
  t.after(() => database.close());
  const DB = {
    prepare(sql) {
      const statement = database.prepare(sql);
      return {
        bind(...args) {
          return {
            first: async () => statement.get(...args) ?? null,
            run: async () => statement.run(...args),
          };
        },
      };
    },
  };
  return { DB, RUN_BEARER_TOKEN: competitionToken, ...extra };
}

function interceptFirst(env, onFirst) {
  const originalPrepare = env.DB.prepare;
  env.DB.prepare = sql => {
    const statement = originalPrepare(sql);
    return { bind(...args) {
      const query = statement.bind(...args);
      return { ...query, first: () => onFirst(sql, query.first) };
    } };
  };
}

async function assertProcessingTimeout(response) {
  assert.equal(response.status, 504);
  assertCors(response);
  assert.equal(response.headers.get('X-Hotel-Pulse-Error-Origin'), 'application');
  assert.equal(response.headers.get('Access-Control-Expose-Headers'), 'X-Hotel-Pulse-Error-Origin');
  assert.equal(response.headers.get('X-Booking-Processing-Ms'), null);
  assert.deepEqual((await response.json()).error, {
    code: 'BOOKING_PROCESSING_TIMEOUT', message: 'Booking processing deadline exceeded',
  });
}

function booking(requestId = 'req-000001', customerId = 'C000001') {
  return {
    run_id: 'run-001',
    request_id: requestId,
    customer_id: customerId,
    check_in: '2026-12-14',
    check_out: '2026-12-15',
    room_type: 'standard',
  };
}

function previewBody(requestId = 'demo-req-0001') {
  return {
    request_id: requestId,
    check_in: '2026-12-14',
    check_out: '2026-12-15',
    room_type: 'standard',
  };
}

function request(method, path, body, headers) {
  const route = path.split('?')[0];
  const isCompetition = (method === 'POST' && route === bookingRoute)
    || (method === 'GET' && (route.startsWith(bookingRoute + '/') || route === statsRoute));
  return new Request(host + path, {
    method,
    headers: {
      ...(isCompetition ? { authorization: competitionAuth } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(body?.request_id ? { 'idempotency-key': body.request_id } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function assertCors(response) {
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
}

function assertReservationPrivacy(response) {
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
}

test('both booking adapters use the same core and the repository owns SQL', () => {
  const api = readFileSync(new URL('../src/api.mjs', import.meta.url), 'utf8');
  const core = readFileSync(new URL('../src/booking-core.mjs', import.meta.url), 'utf8');
  const repository = readFileSync(new URL('../src/booking-repository.mjs', import.meta.url), 'utf8');
  const dbOperation = /\.prepare\s*\(|\.withSession\b|\bINSERT\s+INTO\b|\bSELECT\s+(?:\*|1\b|COUNT\s*\()/i;
  assert.doesNotMatch(api, dbOperation);
  assert.doesNotMatch(core, dbOperation);
  assert.match(api, /import\s*{[^}]*\bcreateBooking\b[^}]*}\s*from\s*['"]\.\/booking-core\.mjs['"]/);
  const channelCalls = /\b(createBooking|findBooking)\s*\(\s*\{[^{}]*\bchannel\s*:\s*['"](competition|preview)['"]/g;
  const calls = [...api.matchAll(channelCalls)];
  for (const name of ['createBooking', 'findBooking']) {
    const channels = calls.filter(match => match[1] === name).map(match => match[2]).sort();
    assert.deepEqual(channels, ['competition', 'preview'], name);
  }
  assert.match(api, /\bgetCompetitionStats\s*\(/);
  assert.match(core, /\bcreateBookingRepository\s*\(/);
  assert.equal((core.match(/\.insert\s*\(/g) ?? []).length, 1);
  assert.equal((repository.match(/\bINSERT\s+INTO\b/gi) ?? []).length, 1);
});

test('writes and preview lookup use first-primary and competition reads use the base binding', async t => {
  const { DB } = makeEnv(t);
  const sessionModes = [];
  const querySources = [];
  const prepareFrom = source => sql => {
    querySources.push(source);
    return DB.prepare(sql);
  };
  const env = {
    RUN_BEARER_TOKEN: competitionToken,
    DB: {
      prepare: prepareFrom('binding'),
      withSession(mode) {
        sessionModes.push(mode);
        return { prepare: prepareFrom('session-' + sessionModes.length) };
      },
    },
  };
  const competition = booking();
  const preview = previewBody();
  for (const [input, status] of [
    [request('POST', bookingRoute, competition), 201],
    [request('POST', bookingRoute, competition), 200],
    [request('POST', previewRoute, preview), 201],
    [request('GET', previewRoute + '/' + preview.request_id), 200],
    [request('GET', bookingRoute + '/' + competition.request_id + '?run_id=' + competition.run_id), 200],
    [request('GET', '/api/v1/stats?run_id=' + competition.run_id), 200],
  ]) {
    assert.equal((await handleApi(input, env)).status, status);
  }
  assert.deepEqual(sessionModes, Array(4).fill('first-primary'));
  assert.deepEqual(querySources, [
    'session-1',
    ...Array(2).fill('session-2'),
    'session-3',
    'session-4', 'binding', 'binding',
  ]);
});

test('public health requires no DB', async () => {
  const response = await handleApi(request('GET', '/api/v1/health'), {});
  assert.equal(response.status, 200);
  assertCors(response);
  assert.deepEqual(await response.json(), {
    status: 'ok', version: '3.0.0-fast-01', scenario: 'SURGE_10S_DRAIN20S_V3',
  });
});

test('competition booking is durable, idempotent and counted once at the fixed price', async t => {
  const env = makeEnv(t);
  const input = booking();
  const confirmedAt = '2026-12-01T00:00:00.000Z';
  const first = await handleApi(request('POST', bookingRoute, input), env, () => Date.parse(confirmedAt));
  assert.equal(first.status, 201);
  assertCors(first);
  assert.equal(first.headers.get('X-Booking-Processing-Ms'), '0');
  assert.equal(first.headers.get('Access-Control-Expose-Headers'), 'X-Booking-Processing-Ms');
  const saved = await first.json();
  assert.match(saved.booking_id, /^BK-/);
  assert.equal(PRICE_JPY, 10000);
  assert.deepEqual(saved, {
    ...input, booking_id: saved.booking_id, confirmation_no: 'R0000001',
    status: 'CONFIRMED', amount_jpy: 10000, confirmed_at: confirmedAt,
  });

  const repeated = await handleApi(request('POST', bookingRoute, booking()), env);
  assert.equal(repeated.status, 200);
  assert.match(repeated.headers.get('X-Booking-Processing-Ms'), /^\d+$/);
  assert.deepEqual(await repeated.json(), saved);

  const lookup = await handleApi(request('GET', bookingRoute + '/req-000001?run_id=run-001'), env);
  assert.equal(lookup.status, 200);
  assertCors(lookup);
  assert.deepEqual(await lookup.json(), saved);

  const aggregate = await handleApi(request('GET', '/api/v1/stats?run_id=run-001'), env);
  assert.equal(aggregate.status, 200);
  assertCors(aggregate);
  assert.deepEqual(await aggregate.json(), {
    run_id: input.run_id,
    confirmed_count: 1,
    displayed_revenue_jpy: 10000,
    note: 'Informational only; not an authoritative competition score',
  });
});

test('competition contact details are stored and only returned by an authenticated reservation lookup', async t => {
  const env = makeEnv(t);
  const input = { ...booking(), ...guest, guest_name: '  ' + guest.guest_name + '  ' };
  const first = await handleApi(request('POST', bookingRoute, input), env);
  assert.equal(first.status, 201);
  const created = await first.json();
  assert.equal(created.confirmation_no, 'R0000001');
  for (const field of Object.keys(guest)) assert.ok(!(field in created), field);

  const stored = await env.DB.prepare('SELECT guest_name, guest_email, guest_phone FROM bookings WHERE request_id=?')
    .bind(input.request_id).first();
  assert.deepEqual({ ...stored }, guest);
  const retry = await handleApi(request('POST', bookingRoute, input), env);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), created);
  const changed = await handleApi(request('POST', bookingRoute, { ...input, guest_email: 'else@example.invalid' }), env);
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).error.code, 'IDEMPOTENCY_CONFLICT');

  const competitionPath = bookingRoute + '/' + input.request_id + '?run_id=' + input.run_id;
  const competition = await handleApi(request('GET', competitionPath), env);
  assert.equal(competition.status, 200);
  assert.deepEqual(await competition.json(), created);

  const path = reservationRoute + '/' + created.confirmation_no;
  const lookup = await handleApi(request('GET', path + '?phone=12025550142', undefined, { origin: externalOrigin }), env);
  assert.equal(lookup.status, 200);
  assertReservationPrivacy(lookup);
  assert.deepEqual(await lookup.json(), {
    ...guest, confirmation_no: created.confirmation_no,
    check_in: input.check_in, check_out: input.check_out, room_type: input.room_type, status: 'CONFIRMED',
  });

  const withoutGuest = await handleApi(request('POST', bookingRoute, booking('req-000002', 'C000002')), env);
  assert.equal(withoutGuest.status, 201);
  const noContact = await withoutGuest.json();
  const expectedNotFound = { error: { code: 'NOT_FOUND', message: 'Reservation not found' } };
  for (const missingPath of [
    path,
    path + '?phone=',
    path + '?phone=invalid',
    path + '?phone=12025550143',
    path + '?phone=12025550142&phone=12025550143',
    reservationRoute + '/invalid?phone=12025550142',
    reservationRoute + '/R0000003?phone=12025550142',
    reservationRoute + '/' + noContact.confirmation_no + '?phone=12025550142',
  ]) {
    const response = await handleApi(request('GET', missingPath, undefined, { origin: externalOrigin }), env);
    assert.equal(response.status, 404, missingPath);
    assertReservationPrivacy(response);
    assert.deepEqual(await response.json(), expectedNotFound);
  }

  const missingPhone = await handleApi(request('GET', path), {
    ...env, LEAK_DRILL_MODE: 'enabled', SYNTHETIC_DATA_ONLY: 'enabled',
  });
  assert.equal(missingPhone.status, 404);
  assertReservationPrivacy(missingPhone);
  assert.deepEqual(await missingPhone.json(), expectedNotFound);

  const preflight = await handleApi(request('OPTIONS', path, undefined, {
    origin: externalOrigin,
    'access-control-request-method': 'GET',
  }), {});
  assert.equal(preflight.status, 204);
  assertReservationPrivacy(preflight);

  const failedDB = { prepare() { throw new Error('internal storage details'); } };
  const failure = await handleApi(request('GET', path + '?phone=12025550142'), { ...env, DB: failedDB });
  assert.equal(failure.status, 503);
  assertReservationPrivacy(failure);
  assert.doesNotMatch(await failure.text(), /internal storage details/);
});

test('competition contact validation requires all three fields and excludes preview', async t => {
  const env = makeEnv(t);
  const input = booking();
  const emptyGuest = { guest_name: null, guest_email: null, guest_phone: null };
  for (const invalid of [
    { guest_email: guest.guest_email },
    { ...guest, guest_phone: null },
    { ...guest, guest_name: '   ' },
    { ...guest, guest_name: 'x'.repeat(61) },
    { ...guest, guest_email: 'missing-at-sign.invalid' },
    { ...guest, guest_phone: 12025550142 },
    { ...guest, guest_phone: '123-456-789' },
    { ...guest, guest_phone: '1'.repeat(16) },
    { ...guest, guest_phone: '(+1) 202 555 0142 x42' },
  ]) {
    const response = await handleApi(request('POST', bookingRoute, { ...input, ...invalid }), env);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'VALIDATION_ERROR');
  }

  for (const contacts of [guest, emptyGuest, { guest_email: guest.guest_email }]) {
    const preview = await handleApi(request('POST', previewRoute, { ...previewBody(), ...contacts }), env);
    assert.equal(preview.status, 400);
    assert.equal((await preview.json()).error.code, 'VALIDATION_ERROR');
  }

  const accepted = await handleApi(request('POST', bookingRoute, { ...input, ...emptyGuest }), env);
  assert.equal(accepted.status, 201);
  const omitted = await handleApi(request('POST', bookingRoute, input), env);
  assert.equal(omitted.status, 200);
  assert.deepEqual(await omitted.json(), await accepted.json());

  const cleanPreview = await handleApi(request('POST', previewRoute, previewBody()), env);
  assert.equal(cleanPreview.status, 201);
  assert.ok(!('confirmation_no' in await cleanPreview.json()));
});

test('applying the contact migration preserves the preexisting booking and its six-field payload', async t => {
  const database = makeDatabase(migrations.slice(0, -1));
  const env = makeEnv(t, {}, database);
  const input = booking();
  const bookingId = 'BK-legacy-competition';
  const confirmedAt = '2026-11-22T00:00:00.000Z';
  const values = [input.run_id, input.request_id, input.customer_id, input.check_in, input.check_out, input.room_type];
  database.prepare(`INSERT INTO bookings
    (rowid, run_id, request_id, customer_id, check_in, check_out, room_type, booking_id, request_payload, confirmed_at)
    VALUES (10000001, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(...values, bookingId, JSON.stringify(values), confirmedAt);
  database.exec(migrations.at(-1));

  const retry = await handleApi(request('POST', bookingRoute, input), env);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), {
    ...input, booking_id: bookingId, confirmation_no: 'R10000001', confirmed_at: confirmedAt,
    status: 'CONFIRMED', amount_jpy: 10000,
  });
  const contacts = ['guest_name', 'guest_email', 'guest_phone'];
  const columns = table => database.prepare(`PRAGMA table_info(${table})`).all();
  assert.deepEqual(columns('bookings').filter(column => contacts.includes(column.name))
    .map(({ name, notnull }) => [name, notnull]), contacts.map(name => [name, 0]));
  assert.equal(columns('preview_bookings').some(column => contacts.includes(column.name)), false);
  const missing = await handleApi(request('GET', reservationRoute + '/R10000001?phone=12025550142'), env);
  assert.equal(missing.status, 404);
  assertReservationPrivacy(missing);

  const next = await handleApi(request('POST', bookingRoute, { ...booking('req-000002', 'C000002'), ...guest }), env);
  assert.equal(next.status, 201);
  assert.equal((await next.json()).confirmation_no, 'R10000002');
  const phone = new URLSearchParams({ phone: guest.guest_phone });
  const verified = await handleApi(request('GET', reservationRoute + '/R10000002?' + phone), env);
  assert.equal(verified.status, 200);
  assert.equal((await verified.json()).confirmation_no, 'R10000002');
});

test('competition validation, idempotency conflicts, duplicate customers and server-set price', async t => {
  const env = makeEnv(t);
  assert.equal((await handleApi(request('POST', bookingRoute, booking()), env)).status, 201);

  const conflict = { ...booking(), room_type: 'suite' };
  assert.equal((await handleApi(request('POST', bookingRoute, conflict), env)).status, 409);
  const sameCustomer = booking('req-000002');
  assert.equal((await handleApi(request('POST', bookingRoute, sameCustomer), env)).status, 409);

  const candidate = booking('req-000003', 'C000003');
  const wrongType = request('POST', bookingRoute, candidate, { 'content-type': 'text/plain' });
  const unsupported = await handleApi(wrongType, env);
  assert.equal(unsupported.status, 415);
  assert.equal((await unsupported.json()).error.code, 'UNSUPPORTED_MEDIA_TYPE');
  for (const invalid of [
    { check_in: '2026-02-30' },
    { check_out: candidate.check_in },
    { room_type: 'penthouse' },
  ]) {
    assert.equal((await handleApi(request('POST', bookingRoute, { ...candidate, ...invalid }), env)).status, 400);
  }
  const noKey = new Request(host + bookingRoute, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: competitionAuth },
    body: JSON.stringify(candidate),
  });
  assert.equal((await handleApi(noKey, env)).status, 400);
  assert.equal((await handleApi(request('POST', bookingRoute, candidate, { 'idempotency-key': 'another-id' }), env)).status, 400);

  const stored = await handleApi(request('POST', bookingRoute, { ...candidate, amount_jpy: 999999999 }), env);
  assert.equal(stored.status, 201);
  assert.equal((await stored.json()).amount_jpy, 10000);
});

test('all competition routes require a configured Bearer while demo POST does not', async t => {
  const env = makeEnv(t);
  const data = booking('req-auth001', 'C-AUTH001');
  const noAuth = new Request(host + bookingRoute, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': data.request_id },
    body: JSON.stringify(data),
  });
  const missing = await handleApi(noAuth, env);
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get('www-authenticate'), 'Bearer');
  assert.equal((await missing.json()).error.code, 'UNAUTHORIZED');
  assertCors(missing);

  for (const authorization of ['Bearer WRONG-TOKEN', competitionAuth.slice('Bearer '.length)]) {
    const rejected = await handleApi(request('POST', bookingRoute, data, { authorization }), env);
    assert.equal(rejected.status, 401);
    assert.equal(rejected.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await rejected.json()).error.code, 'UNAUTHORIZED');
    assertCors(rejected);
  }

  const malformedNoAuth = new Request(host + bookingRoute, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{ invalid',
  });
  const unavailableDB = { get DB() { assert.fail('Unauthorized requests must not access DB'); } };
  assert.equal((await handleApi(malformedNoAuth, unavailableDB)).status, 401);
  assert.equal(malformedNoAuth.bodyUsed, false);

  const statsPath = statsRoute + '?run_id=run-001';
  for (const [method, path, body] of [
    ['POST', bookingRoute, data],
    ['GET', bookingRoute + '/' + data.request_id + '?run_id=' + data.run_id],
    ['GET', statsPath],
  ]) {
    const noDatabase = {
      RUN_BEARER_TOKEN: competitionToken,
      get DB() { assert.fail('Unauthorized requests must not access DB'); },
    };
    const rejected = request(method, path, body);
    rejected.headers.delete('authorization');
    const absentHeader = await handleApi(rejected, noDatabase);
    assert.equal(absentHeader.status, 401);
    assert.equal(absentHeader.headers.get('www-authenticate'), 'Bearer');

    for (const configuredToken of [undefined, '', 'short-token']) {
      const response = await handleApi(request(method, path, body, {
        authorization: 'Bearer ' + configuredToken,
      }), { ...env, RUN_BEARER_TOKEN: configuredToken });
      assert.equal(response.status, 401);
      assert.equal((await response.json()).error.code, 'UNAUTHORIZED');
    }
  }

  const before = await handleApi(request('GET', statsPath), env);
  assert.equal((await before.json()).confirmed_count, 0);

  const accepted = await handleApi(request('POST', bookingRoute, data), env);
  assert.equal(accepted.status, 201);
  const after = await handleApi(request('GET', statsPath), env);
  assert.equal((await after.json()).confirmed_count, 1);

  const demo = await handleApi(request('POST', previewRoute, previewBody()), env);
  assert.equal(demo.status, 201);
});

test('preflight is public and can succeed without DB bindings', async () => {
  for (const route of [bookingRoute, previewRoute, '/api/v1/stats']) {
    const preflight = await handleApi(request('OPTIONS', route, undefined, {
      origin: externalOrigin,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type,idempotency-key,authorization',
    }), {});
    assert.equal(preflight.status, 204);
    assertCors(preflight);
    assert.equal(await preflight.text(), '');
    const methods = preflight.headers.get('access-control-allow-methods').split(/,\s*/);
    assert.deepEqual(new Set(methods), new Set(['GET', 'POST', 'OPTIONS']));
    const headers = preflight.headers.get('access-control-allow-headers').toLowerCase().split(/,\s*/);
    assert.deepEqual(new Set(headers), new Set(['content-type', 'idempotency-key', 'authorization']));
  }
});

test('cross-origin competition and preview submissions and reads return CORS headers', async t => {
  const env = makeEnv(t);
  const headers = { origin: externalOrigin, 'sec-fetch-site': 'cross-site' };
  const competition = await handleApi(request('POST', bookingRoute, booking(), headers), env);
  assert.equal(competition.status, 201);
  assertCors(competition);
  const preview = await handleApi(request('POST', previewRoute, previewBody(), headers), env);
  assert.equal(preview.status, 201);
  assertCors(preview);
  assert.equal(preview.headers.get('X-Booking-Processing-Ms'), null);
  const read = await handleApi(request('GET', previewRoute + '/demo-req-0001', undefined, headers), env);
  assert.equal(read.status, 200);
  assertCors(read);
  assert.equal((await read.json()).booking_id, (await preview.json()).booking_id);

  const invalid = await handleApi(request('GET', '/api/v1/stats', undefined, headers), env);
  assert.equal(invalid.status, 400);
  assertCors(invalid);
});

test('public preview booking preserves one record per request and can be looked up by ID', async t => {
  const env = makeEnv(t);
  const payload = previewBody();
  const confirmedAt = '2026-12-01T00:00:00.000Z';
  const input = { ...payload, run_id: 'ignored-run', customer_id: 'ignored-customer', amount_jpy: 1 };
  const first = await handleApi(request('POST', previewRoute, input), env, () => Date.parse(confirmedAt));
  assert.equal(first.status, 201);
  const saved = await first.json();
  assert.match(saved.booking_id, /^BK-/);
  assert.deepEqual(saved, {
    ...payload, booking_id: saved.booking_id, status: 'CONFIRMED', amount_jpy: 10000, confirmed_at: confirmedAt,
  });
  const identity = await env.DB.prepare('SELECT run_id, customer_id FROM preview_bookings WHERE request_id=?')
    .bind(payload.request_id).first();
  assert.equal(identity.run_id, 'preview');
  assert.equal(identity.customer_id, 'guest-' + createHash('sha256').update(payload.request_id).digest('hex'));

  const repeated = await handleApi(request('POST', previewRoute, payload), env);
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), saved);
  const changed = await handleApi(request('POST', previewRoute, { ...payload, room_type: 'deluxe' }), env);
  assert.equal(changed.status, 409);

  const lookup = await handleApi(request('GET', previewRoute + '/' + payload.request_id), env);
  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), saved);
  const missing = await handleApi(request('GET', previewRoute + '/unknown-id'), env);
  assert.equal(missing.status, 404);
  assertCors(missing);
});

test('all distinct preview reservations submitted in the same hour are accepted', async t => {
  const env = makeEnv(t);
  const now = () => Date.parse('2026-12-01T00:00:00Z');
  const payloads = Array.from({ length: 7 }, (_, index) => previewBody('preview-000' + index));
  const responses = await Promise.all(payloads.map(payload =>
    handleApi(request('POST', previewRoute, payload), env, now),
  ));
  assert.deepEqual(responses.map(response => response.status), Array(7).fill(201));
  const rows = await Promise.all(responses.map(response => response.json()));
  assert.equal(new Set(rows.map(row => row.booking_id)).size, 7);
  const aggregate = await handleApi(request('GET', '/api/v1/stats?run_id=preview'), env);
  assert.equal(aggregate.status, 200);
  const stats = await aggregate.json();
  assert.equal(stats.confirmed_count, 0);
  assert.equal(stats.displayed_revenue_jpy, 0);
});

test('preview reservations written by the previous schema remain readable and retryable', async t => {
  const env = makeEnv(t);
  const payload = previewBody('legacy-000001');
  const customer = 'guest-legacy-customer';
  const bookingId = 'BK-legacy-000001';
  const confirmedAt = '2026-11-22T00:00:00.000Z';
  const legacyPayload = JSON.stringify([
    'preview', payload.request_id, customer, payload.check_in, payload.check_out, payload.room_type,
  ]);
  await env.DB.prepare(`INSERT INTO preview_bookings
    (run_id, request_id, customer_id, booking_id, request_payload, check_in, check_out, room_type, confirmed_at, account_key)
    VALUES ('preview', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(payload.request_id, customer, bookingId, legacyPayload, payload.check_in, payload.check_out,
      payload.room_type, confirmedAt, 'legacy-record-key')
    .run();
  const expected = {
    ...payload, booking_id: bookingId, confirmed_at: confirmedAt, status: 'CONFIRMED', amount_jpy: 10000,
  };
  const lookup = await handleApi(request('GET', previewRoute + '/' + payload.request_id), env);
  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), expected);

  const retry = await handleApi(request('POST', previewRoute, payload), env);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), expected);
  const conflict = await handleApi(request('POST', previewRoute, { ...payload, room_type: 'suite' }), env);
  assert.equal(conflict.status, 409);
});

test('preview and competition bookings are isolated even with the same request ID and run preview', async t => {
  const env = makeEnv(t);
  const payload = previewBody();
  const guest = await handleApi(request('POST', previewRoute, payload), env);
  assert.equal(guest.status, 201);
  const previewBooking = await guest.json();
  const competitionLookup = bookingRoute + '/' + payload.request_id + '?run_id=preview';
  assert.equal((await handleApi(request('GET', competitionLookup), env)).status, 404);
  const stats = '/api/v1/stats?run_id=preview';
  assert.equal((await (await handleApi(request('GET', stats), env)).json()).confirmed_count, 0);

  const entry = { ...payload, run_id: 'preview', customer_id: 'competitor' };
  const response = await handleApi(request('POST', bookingRoute, entry), env);
  assert.equal(response.status, 201);
  const competitionBooking = await response.json();
  assert.equal(competitionBooking.run_id, 'preview');
  assert.notEqual(competitionBooking.booking_id, previewBooking.booking_id);
  const lookup = await handleApi(request('GET', competitionLookup), env);
  assert.equal(lookup.status, 200);
  assert.equal((await lookup.json()).booking_id, competitionBooking.booking_id);
  const previewLookup = await handleApi(request('GET', previewRoute + '/' + payload.request_id), env);
  assert.equal((await previewLookup.json()).booking_id, previewBooking.booking_id);

  const totals = await (await handleApi(request('GET', stats), env)).json();
  assert.equal(totals.confirmed_count, 1);
  assert.equal(totals.displayed_revenue_jpy, 10000);
  const legacy = { ...entry, run_id: 'demo-2026-12-14' };
  assert.equal((await handleApi(request('POST', bookingRoute, legacy), env)).status, 400);
  assert.equal((await handleApi(request('GET', bookingRoute + '/' + legacy.request_id
    + '?run_id=' + legacy.run_id), env)).status, 404);
  assert.equal((await handleApi(request('GET', '/api/v1/stats?run_id=' + legacy.run_id), env)).status, 200);
});

test('fast booking performs one SQL query for a new reservation', async t => {
  const env = makeEnv(t);
  const queries = [];
  interceptFirst(env, (sql, first) => {
    queries.push(sql);
    return first();
  });

  const response = await handleApi(request('POST', bookingRoute, booking()), env);
  assert.equal(response.status, 201);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /^INSERT INTO bookings\b/);

  const saved = await response.json();
  assert.equal(saved.status, 'CONFIRMED');
  assert.equal(saved.amount_jpy, 10_000);

  const processingHeader = response.headers.get('X-Booking-Processing-Ms');
  assert.notEqual(processingHeader, null);
  const processingMs = Number(processingHeader);
  assert.ok(Number.isFinite(processingMs) && processingMs >= 0 && processingMs < 100);
});

test('ten distinct bookings can complete concurrently', async t => {
  const env = makeEnv(t);
  const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => {
    const id = String(i + 1).padStart(4, '0');
    return handleApi(request('POST', bookingRoute, booking(`fast-req-${id}`, `fast-customer-${id}`)), env);
  }));

  assert.equal(responses.filter(response => response.status === 201).length, 10);
  const bodies = await Promise.all(responses.map(response => response.json()));
  assert.equal(new Set(bodies.map(body => body.booking_id)).size, 10);

  const stats = await handleApi(request('GET', statsRoute + '?run_id=run-001'), env);
  assert.equal(stats.status, 200);
  const totals = await stats.json();
  assert.equal(totals.confirmed_count, 10);
  assert.equal(totals.displayed_revenue_jpy, 100_000);
});

test('distinct bookings reach their inserts before either write is released', async t => {
  const database = makeDatabase();
  const env = makeEnv(t, {}, database);
  const releaseWrites = Promise.withResolvers();
  const bothAtInsert = Promise.withResolvers();
  let pendingInserts = 0;
  interceptFirst(env, async (sql, first) => {
    if (!sql.startsWith('INSERT INTO bookings')) return first();
    pendingInserts++;
    if (pendingInserts === 2) bothAtInsert.resolve(true);
    await releaseWrites.promise;
    return first();
  });

  const attempts = [
    handleApi(request('POST', bookingRoute, booking('fast-gated-0001', 'fast-guest-0001')), env),
    handleApi(request('POST', bookingRoute, booking('fast-gated-0002', 'fast-guest-0002')), env),
  ];
  try {
    const reachedConcurrently = await Promise.race([
      bothAtInsert.promise,
      Promise.race(attempts).then(() => false),
    ]);
    assert.equal(reachedConcurrently, true);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM bookings').get().count, 0);
  } finally {
    releaseWrites.resolve();
    await Promise.allSettled(attempts);
  }

  const responses = await Promise.all(attempts);
  assert.deepEqual(responses.map(response => response.status), [201, 201]);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM bookings').get().count, 2);
});

test('overlapping retries produce one creation and one booking ID for each endpoint', async t => {
  const env = makeEnv(t);
  for (const [route, body] of [[bookingRoute, booking()], [previewRoute, previewBody()]]) {
    const attempts = await Promise.all(Array.from({ length: 7 }, () =>
      handleApi(request('POST', route, body), env)));
    attempts.push(await handleApi(request('POST', route, body), env));
    assert.equal(attempts.filter(response => response.status === 201).length, 1);
    assert.equal(attempts.filter(response => response.status === 200).length, 7);
    const rows = await Promise.all(attempts.map(response => response.json()));
    assert.equal(new Set(rows.map(row => row.booking_id)).size, 1);
  }
});

test('concurrent distinct requests cannot double-book a competition customer', async t => {
  const env = makeEnv(t);
  const attempts = await Promise.all([
    handleApi(request('POST', bookingRoute, booking('req-000001')), env),
    handleApi(request('POST', bookingRoute, booking('req-000002')), env),
  ]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [201, 409]);
  const response = await handleApi(request('GET', '/api/v1/stats?run_id=run-001'), env);
  assert.equal((await response.json()).displayed_revenue_jpy, 10000);
  const otherRun = { ...booking(), run_id: 'run-002' };
  assert.equal((await handleApi(request('POST', bookingRoute, otherRun), env)).status, 201);
});

test('competition cutoff denies new writes but allows read-only verification', async t => {
  const env = makeEnv(t, { ADMISSION_END_EPOCH_MS: 900 });
  const early = await handleApi(request('POST', bookingRoute, booking()), env, () => 800);
  assert.equal(early.status, 201);
  const late = await handleApi(request('POST', bookingRoute, booking('req-000002', 'C000002')), env, () => 900);
  assert.equal(late.status, 503);
  assert.equal((await late.json()).error.code, 'ADMISSION_CLOSED');
  const lookup = await handleApi(request('GET', bookingRoute + '/req-000001?run_id=run-001'), env, () => 1000);
  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), await early.json());
  const read = await handleApi(request('GET', '/api/v1/stats?run_id=run-001'), env, () => 1000);
  assert.equal(read.status, 200);
  assert.equal((await read.json()).confirmed_count, 1);
});

test('competition uses the arrival time even if reading the body crosses the cutoff', async t => {
  const env = makeEnv(t, { ADMISSION_END_EPOCH_MS: 900 });
  const req = request('POST', bookingRoute, booking());
  let currentTime = 899;
  const readBody = req.json.bind(req);
  t.mock.method(req, 'json', async () => {
    currentTime = 1000;
    return readBody();
  });
  const response = await handleApi(req, env, () => currentTime);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('X-Booking-Processing-Ms'), '0');
  const stats = await handleApi(request('GET', '/api/v1/stats?run_id=run-001'), env);
  assert.equal((await stats.json()).confirmed_count, 1);
});

for (const duration of [99, 100, 101]) {
  test(`competition confirms only if D1 finishes before 100 ms (${duration} ms)`, async t => {
    const env = makeEnv(t);
    let currentTime = 1000;
    interceptFirst(env, async (sql, first) => {
      if (!sql.startsWith('INSERT INTO bookings')) return first();
      const inserted = await first();
      currentTime += duration;
      return inserted;
    });
    const response = await handleApi(request('POST', bookingRoute, booking()), env, () => currentTime);
    if (duration < 100) {
      assert.equal(response.status, 201);
      assert.equal(response.headers.get('X-Booking-Processing-Ms'), '99');
      assert.equal((await response.json()).status, 'CONFIRMED');
    } else {
      await assertProcessingTimeout(response);
    }
  });
}

test('competition counts JSON response construction in the commit deadline', async t => {
  const env = makeEnv(t);
  let currentTime = 1000;
  interceptFirst(env, async (sql, first) => {
    if (!sql.startsWith('INSERT INTO bookings')) return first();
    const inserted = await first();
    currentTime += 99;
    return inserted;
  });
  const stringify = JSON.stringify;
  const serialization = t.mock.method(JSON, 'stringify', (value, ...args) => {
    if (value?.status === 'CONFIRMED') currentTime += 1;
    return stringify(value, ...args);
  });
  const response = await handleApi(request('POST', bookingRoute, booking()), env, () => currentTime);
  assert.equal(currentTime, 1100);
  assert.ok(serialization.mock.calls.some(call => call.arguments[0]?.status === 'CONFIRMED'));
  await assertProcessingTimeout(response);
});

for (const duplicate of [false, true]) {
  test(`competition leaves a timed-out insert alone and starts no follow-up query (duplicate=${duplicate})`, async t => {
    const database = makeDatabase();
    const env = makeEnv(t, {}, database);
    const payload = booking();
    if (duplicate) assert.equal((await handleApi(request('POST', bookingRoute, payload), env)).status, 201);
    const resume = Promise.withResolvers();
    const settled = Promise.withResolvers();
    const queries = [];
    const savedCount = () => database.prepare('SELECT COUNT(*) AS count FROM bookings').get().count;
    interceptFirst(env, async (sql, first) => {
      queries.push(sql);
      if (!sql.startsWith('INSERT INTO bookings')) return first();
      await resume.promise;
      const result = await first();
      settled.resolve();
      return result;
    });
    const response = await handleApi(request('POST', bookingRoute, payload), env);
    await assertProcessingTimeout(response);
    assert.equal(savedCount(), duplicate ? 1 : 0);
    resume.resolve();
    await settled.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(response.status, 504);
    assert.equal(savedCount(), 1);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /^INSERT INTO bookings\b/);
  });
}

test('booking endpoints can persist reservations while the legacy queue is full', async t => {
  const env = makeEnv(t);
  const gate = Promise.withResolvers();
  const admissions = Array.from({ length: 7 }, () => withLegacySingleLane(() => gate.promise));
  try {
    const competition = await handleApi(request('POST', bookingRoute, booking()), env);
    assert.equal(competition.status, 201);
    assert.equal(competition.headers.get('X-Hotel-Pulse-Error-Origin'), null);
    const preview = await handleApi(request('POST', previewRoute, previewBody()), env);
    assert.equal(preview.status, 201);
    assert.equal(preview.headers.get('X-Hotel-Pulse-Error-Origin'), null);
  } finally {
    gate.resolve();
    await Promise.allSettled(admissions);
  }
});

test('asynchronous DB failures return 503 with CORS and a same-key retry can succeed', async t => {
  const env = makeEnv(t);
  const failedDB = {
    prepare: () => ({ bind: () => ({
      first: async () => { throw new Error('internal storage details'); },
    }) }),
  };
  for (const [route, payload] of [[bookingRoute, booking()], [previewRoute, previewBody()]]) {
    const response = await handleApi(request('POST', route, payload), { ...env, DB: failedDB });
    assert.equal(response.status, 503);
    assertCors(response);
    assert.equal(response.headers.get('X-Hotel-Pulse-Error-Origin'), null);
    assert.deepEqual((await response.json()).error, {
      code: 'TEMPORARILY_UNAVAILABLE', message: 'Please retry later',
    });
    const retry = await handleApi(request('POST', route, payload), env);
    assert.equal(retry.status, 201);
  }
});

test('preview booking is available without mode settings and preserves input validation', async t => {
  const env = makeEnv(t);
  const body = previewBody();
  const path = previewRoute + '/' + body.request_id;
  const missing = await handleApi(request('GET', path), env);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, 'NOT_FOUND');
  assertCors(missing);

  const wrongType = request('POST', previewRoute, body, { 'content-type': 'text/plain' });
  assert.equal((await handleApi(wrongType, env)).status, 415);
  const wrongKey = request('POST', previewRoute, body, { 'idempotency-key': 'another-id' });
  assert.equal((await handleApi(wrongKey, env)).status, 400);
  const noKey = request('POST', previewRoute, body);
  noKey.headers.delete('idempotency-key');
  const missingKey = await handleApi(noKey, env);
  assert.equal(missingKey.status, 400);
  assert.equal((await missingKey.json()).error.code, 'VALIDATION_ERROR');
  for (const invalid of [{ check_in: '2026-02-30' }, { check_out: body.check_in }, { room_type: 'penthouse' }]) {
    assert.equal((await handleApi(request('POST', previewRoute, { ...body, ...invalid }), env)).status, 400);
  }

  const created = await handleApi(request('POST', previewRoute, body), env);
  assert.equal(created.status, 201);
  const lookup = await handleApi(request('GET', path), env);
  assert.equal(lookup.status, 200);
  assert.deepEqual(await lookup.json(), await created.json());
});

for (const oldValue of [undefined, 'enabled', 'disabled', 'arbitrary-value']) {
  test(`GUI and competition bookings use one insert with retired variables set to ${oldValue}`, async t => {
    const retiredVariables = oldValue === undefined ? {} : {
      DEMO_MODE: oldValue,
      BOOKING_TRAINING_MODE: oldValue,
    };
    const env = makeEnv(t, retiredVariables);
    const queries = [];
    interceptFirst(env, (sql, first) => {
      queries.push(sql);
      return first();
    });

    for (const [route, body, table, lookupQuery] of [
      [previewRoute, previewBody(), 'preview_bookings', ''],
      [bookingRoute, booking(), 'bookings', '?run_id=run-001'],
    ]) {
      const created = await handleApi(request('POST', route, body), env);
      assert.equal(created.status, 201);
      assert.equal(queries.length, 1);
      assert.match(queries[0], /^INSERT INTO /);
      assert.equal(queries[0].split(/\s+/)[2], table);

      const lookup = await handleApi(request('GET', route + '/' + body.request_id + lookupQuery), env);
      assert.equal(lookup.status, 200);
      assert.deepEqual(await lookup.json(), await created.json());
      queries.length = 0;
    }
  });
}

test('the three SQL uniqueness constraints apply to both booking tables', t => {
  const db = makeDatabase();
  t.after(() => db.close());
  for (const [table, runId] of [['bookings', 'run-1'], ['preview_bookings', 'preview']]) {
    const write = db.prepare(`INSERT INTO ${table}
      (run_id, request_id, customer_id, booking_id, request_payload, check_in, check_out, room_type, confirmed_at)
      VALUES (?, ?, ?, ?, '[]', '2026-12-14', '2026-12-15', 'suite', '2026-11-22T00:00:00Z')`);
    write.run(runId, 'request-1', 'customer-1', 'booking-1');
    assert.throws(() => write.run(runId, 'request-1', 'customer-2', 'booking-2'), /UNIQUE constraint failed/);
    assert.throws(() => write.run(runId, 'request-2', 'customer-1', 'booking-2'), /UNIQUE constraint failed/);
    assert.throws(() => write.run(runId, 'request-2', 'customer-2', 'booking-1'), /UNIQUE constraint failed/);
    if (table === 'bookings') {
      assert.equal(write.run('run-2', 'request-1', 'customer-1', 'booking-1').changes, 1);
    }
  }
});
