import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { handleApi, newGuestCookie } from '../src/api.mjs';

const token = randomBytes(24).toString('hex');
const originalMigration = readFileSync(new URL('../drizzle/0000_bookings.sql', import.meta.url), 'utf8');
const previewMigration = readFileSync(new URL('../drizzle/0001_preview_bookings.sql', import.meta.url), 'utf8');
const quotaMigration = readFileSync(new URL('../drizzle/0002_preview_account_rate.sql', import.meta.url), 'utf8');
const contactMigration = readFileSync(new URL('../drizzle/0003_guest_contact.sql', import.meta.url), 'utf8');
const loopbackOrigin = 'http://127.0.0.1';
const hostedOrigin = 'https://example.invalid';

function makeEnv(extra={}) {
  const database = new DatabaseSync(':memory:');
  database.exec(originalMigration);
  database.exec(previewMigration);
  database.exec(quotaMigration);
  database.exec(contactMigration);
  const DB={prepare(sql){const stmt=database.prepare(sql);return {bind(...args){return {
    first: async()=>stmt.get(...args)||null,
    run: async()=>stmt.run(...args),
  };}};}};
  return { DB, RUN_BEARER_TOKEN: token, LOCAL_GUEST_BOOKINGS: 'enabled', ...extra };
}
function booking(id='req-000001', customer='C000001') {
  return {run_id:'run-001',request_id:id,customer_id:customer,
    check_in:'2026-12-14',check_out:'2026-12-15',room_type:'standard'};
}
function request(method, path, body, bearer=token, extraHeaders={}, origin=loopbackOrigin) {
  return new Request(origin+path,{method,
    headers:{authorization:`Bearer ${bearer}`,'content-type':'application/json',
      ...(body?.request_id ? {'Idempotency-Key': body.request_id}: {}),...extraHeaders},
    ...(method==='GET'?{}:{body:JSON.stringify(body)}),
  });
}
test('health, auth, idempotency, fixed price, durable read and aggregate stats',async()=>{
  const env=makeEnv();
  const health = await handleApi(request('GET', '/api/v1/health'), env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    status: 'ok', version: '3.0.0-starter', scenario: 'SURGE100000_10S_V2',
  });
  assert.equal((await handleApi(request('GET','/api/v1/stats?run_id=run-001',null,'bad'),env)).status,401);
  let res=await handleApi(request('POST','/api/v1/bookings',booking()),env);
  assert.equal(res.status,201);
  const first=await res.json();
  assert.equal(first.amount_jpy,10000);
  res=await handleApi(request('POST','/api/v1/bookings',booking()),env);
  assert.equal(res.status,200);
  assert.equal((await res.json()).booking_id,first.booking_id);
  res=await handleApi(request('GET','/api/v1/bookings/req-000001?run_id=run-001'),env);
  assert.equal((await res.json()).booking_id,first.booking_id);
  res=await handleApi(request('GET','/api/v1/stats?run_id=run-001'),env);
  const stats=await res.json();
  assert.equal(stats.confirmed_count,1);
  assert.equal(stats.displayed_revenue_jpy,10000);
});
test('conflicting replay, duplicate customer, invalid date, and client price ignored',async()=>{
  const env=makeEnv();
  assert.equal((await handleApi(request('POST','/api/v1/bookings',booking()),env)).status,201);
  const conflict={...booking(), room_type:'suite'};
  assert.equal((await handleApi(request('POST','/api/v1/bookings',conflict),env)).status,409);
  assert.equal((await handleApi(request('POST','/api/v1/bookings',booking('req-000002','C000001')),env)).status,409);
  const invalid={...booking('req-000003','C000003'),check_in:'2026-02-30'};
  assert.equal((await handleApi(request('POST','/api/v1/bookings',invalid),env)).status,400);
  const forged={...booking('req-000004','C000004'),amount_jpy:999999999};
  const stored=await handleApi(request('POST','/api/v1/bookings',forged),env);
  assert.equal((await stored.json()).amount_jpy,10000);
});
test('cutoff denies new writes but allows read-only verification',async()=>{
  const env=makeEnv({ADMISSION_END_EPOCH_MS:900});
  const early=await handleApi(request('POST','/api/v1/bookings',booking()),env,()=>800);
  assert.equal(early.status,201);
  const late=await handleApi(request('POST','/api/v1/bookings',booking('req-000002','C000002')),env,()=>900);
  assert.equal(late.status,503);
  const read=await handleApi(request('GET','/api/v1/stats?run_id=run-001'),env,()=>1000);
  assert.equal((await read.json()).confirmed_count,1);
});
function guestCookie() {
  return newGuestCookie(new Request(loopbackOrigin), { LOCAL_GUEST_BOOKINGS: 'enabled' }).split(';')[0];
}

function previewBody(requestId = 'demo-req-0001') {
  return { request_id: requestId, check_in: '2026-12-14', check_out: '2026-12-15', room_type: 'standard' };
}

const previewRoute = '/api/v1/demo-bookings';

function hostedBooking(method, path, body, account, headers = {}) {
  return request(method, path, body, 'bad', {
    ...(account ? { 'oai-authenticated-user-id': account } : {}),
    ...(method === 'POST' ? { origin: hostedOrigin } : {}),
    ...headers,
  }, hostedOrigin);
}

test('public reservations require a Sites account and honor account ownership and same origin', async () => {
  const env = makeEnv({ DEMO_MODE: 'enabled', LOCAL_GUEST_BOOKINGS: undefined });
  const body = previewBody();
  const lookup = previewRoute + '/' + body.request_id;
  const anon = await handleApi(hostedBooking('POST', previewRoute, body, null, { cookie: guestCookie() }), env);
  assert.equal(anon.status, 401);
  assert.equal((await anon.json()).error.code, 'SIGN_IN_REQUIRED');
  assert.equal((await handleApi(hostedBooking('GET', lookup), env)).status, 401);
  assert.equal((await handleApi(hostedBooking('POST', previewRoute, body, 'account-a', { origin: 'https://external.invalid' }), env)).status, 403);
  assert.equal((await handleApi(hostedBooking('POST', previewRoute, body, 'account-a', { origin: '' }), env)).status, 403);
  const created = await handleApi(hostedBooking('POST', previewRoute, body, 'account-a'), env);
  assert.equal(created.status, 201);
  const row = await created.json();
  assert.ok(!Object.hasOwn(row, 'account_key'));
  const own = await handleApi(hostedBooking('GET', lookup, null, 'account-a'), env);
  assert.equal(own.status, 200);
  assert.equal((await own.json()).booking_id, row.booking_id);
  assert.equal((await handleApi(hostedBooking('GET', lookup, null, 'account-b'), env)).status, 404);
  assert.equal(newGuestCookie(new Request(hostedOrigin), { LOCAL_GUEST_BOOKINGS: 'enabled' }), null);
  assert.equal(newGuestCookie(new Request(loopbackOrigin), env), null);
});

test('rolling account quota is atomic and excludes exact retries', async () => {
  const env = makeEnv({ DEMO_MODE: 'enabled' });
  const start = Date.parse('2026-12-01T00:00:00Z');
  const payloads = Array.from({ length: 7 }, (_, index) => previewBody('quota-0000' + index));
  const create = (payload, account = 'quota-account', now = start) => handleApi(
    hostedBooking('POST', previewRoute, payload, account), env, () => now,
  );
  const requests = await Promise.all(payloads.map(payload => create(payload)));
  assert.equal(requests.filter(response => response.status === 201).length, 5);
  assert.equal(requests.filter(response => response.status === 429).length, 2);
  const first = requests.findIndex(response => response.status === 201);
  const replay = await create(payloads[first]);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).booking_id, (await requests[first].json()).booking_id);
  const limited = requests.find(response => response.status === 429);
  assert.equal(limited.headers.get('retry-after'), '3600');
  assert.equal((await limited.json()).error.code, 'RATE_LIMITED');
  assert.equal((await create(previewBody('quota-00100'), 'other-account')).status, 201);
  assert.equal((await create(previewBody('quota-00101'), 'quota-account', start + 3_600_000)).status, 201);
});

test('guest reservation persists across requests and can be read only by its browser', async () => {
  const env = makeEnv({ DEMO_MODE: 'enabled' });
  const owner = guestCookie();
  const body = previewBody();
  const create = (payload = body, cookie = owner) =>
    handleApi(request('POST', previewRoute, payload, 'bad', { cookie }), env);
  const first = await create();
  assert.equal(first.status, 201);
  const saved = await first.json();
  assert.equal(saved.amount_jpy, 10000);
  assert.equal(saved.request_id, body.request_id);
  assert.ok(saved.booking_id.startsWith('BK-'));
  assert.ok(!Object.hasOwn(saved, 'customer_id'));
  assert.ok(!Object.hasOwn(saved, 'run_id'));
  const repeated = await create();
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).booking_id, saved.booking_id);
  assert.equal((await create({ ...body, room_type: 'deluxe' })).status, 409);
  assert.equal((await create(body, guestCookie())).status, 409);

  const route = previewRoute + '/' + body.request_id;
  const read = (cookie) => handleApi(request('GET', route, null, 'bad', cookie ? { cookie } : {}), env);
  const lookup = await read(owner);
  assert.equal(lookup.status, 200);
  assert.equal((await lookup.json()).booking_id, saved.booking_id);
  assert.equal((await read()).status, 404);
  assert.equal((await read(guestCookie())).status, 404);
  const next = await create(previewBody('demo-req-0002'));
  assert.equal(next.status, 201);
  assert.notEqual((await next.json()).booking_id, saved.booking_id);
});

test('guest reservations are excluded from competition lookup and totals even for run preview', async () => {
  const env = makeEnv({ DEMO_MODE: 'enabled' });
  const cookie = guestCookie();
  const payload = previewBody();
  const guest = await handleApi(request('POST', previewRoute, payload, 'bad', { cookie }), env);
  assert.equal(guest.status, 201);
  const guestBooking = await guest.json();
  const competitionLookup = '/api/v1/bookings/' + payload.request_id + '?run_id=preview';
  assert.equal((await handleApi(request('GET', competitionLookup), env)).status, 404);
  const stats = '/api/v1/stats?run_id=preview';
  assert.equal((await (await handleApi(request('GET', stats), env)).json()).confirmed_count, 0);

  const entry = { ...payload, run_id: 'preview', customer_id: 'competitor' };
  const response = await handleApi(request('POST', '/api/v1/bookings', entry), env);
  assert.equal(response.status, 201);
  const competitionBooking = await response.json();
  assert.equal(competitionBooking.run_id, 'preview');
  assert.notEqual(competitionBooking.booking_id, guestBooking.booking_id);
  const lookup = await handleApi(request('GET', competitionLookup), env);
  assert.equal(lookup.status, 200);
  assert.equal((await lookup.json()).booking_id, competitionBooking.booking_id);
  const totals = await (await handleApi(request('GET', stats), env)).json();
  assert.equal(totals.confirmed_count, 1);
  assert.equal(totals.displayed_revenue_jpy, 10000);

  const legacy = { ...entry, run_id: 'demo-2026-12-14' };
  assert.equal((await handleApi(request('POST', '/api/v1/bookings', legacy), env)).status, 400);
  assert.equal((await handleApi(request('GET', '/api/v1/bookings/' + legacy.request_id
    + '?run_id=' + legacy.run_id), env)).status, 404);
  assert.equal((await handleApi(request('GET', '/api/v1/stats?run_id=' + legacy.run_id), env)).status, 200);
});

test('overlapping retries produce one creation and one booking ID', async () => {
  const env = makeEnv();
  const attempts = await Promise.all(Array.from({ length: 8 }, () =>
    handleApi(request('POST', '/api/v1/bookings', booking()), env)));
  assert.equal(attempts.filter(response => response.status === 201).length, 1);
  assert.equal(attempts.filter(response => response.status === 200).length, 7);
  const rows = await Promise.all(attempts.map(response => response.json()));
  assert.equal(new Set(rows.map(row => row.booking_id)).size, 1);
});

test('concurrent distinct requests cannot double-book the same customer', async () => {
  const env = makeEnv();
  const attempts = await Promise.all([
    handleApi(request('POST', '/api/v1/bookings', booking('req-000001')), env),
    handleApi(request('POST', '/api/v1/bookings', booking('req-000002')), env),
  ]);
  assert.deepEqual(attempts.map(response => response.status).sort(), [201, 409]);
  const response = await handleApi(request('GET', '/api/v1/stats?run_id=run-001'), env);
  assert.equal((await response.json()).displayed_revenue_jpy, 10000);
  const otherRun = { ...booking(), run_id: 'run-002' };
  assert.equal((await handleApi(request('POST', '/api/v1/bookings', otherRun), env)).status, 201);
});

test('misconfigured token or missing authorization fails closed', async () => {
  const configured = makeEnv();
  const missing = new Request('https://example.invalid/api/v1/stats?run_id=run-001');
  assert.equal((await handleApi(missing, configured)).status, 401);
  for (const RUN_BEARER_TOKEN of [undefined, '', 'short']) {
    assert.equal((await handleApi(request('GET', '/api/v1/stats?run_id=run-001'),
      { ...configured, RUN_BEARER_TOKEN })).status, 401);
  }
});

test('cutoff is checked again after body validation immediately before writing', async () => {
  const env = makeEnv({ ADMISSION_END_EPOCH_MS: 900 });
  const timestamps = [899, 900];
  const response = await handleApi(request('POST', '/api/v1/bookings', booking()), env,
    () => timestamps.shift());
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'ADMISSION_CLOSED');
  const stats = await handleApi(request('GET', '/api/v1/stats?run_id=run-001'), env);
  assert.equal((await stats.json()).confirmed_count, 0);
});

test('asynchronous DB failures return 503 and a same-key retry can succeed', async () => {
  const env = makeEnv();
  const original = env.DB;
  env.DB = { prepare: () => ({ bind: () => ({
    first: async () => { throw new Error('internal storage details'); },
  }) }) };
  const response = await handleApi(request('POST', '/api/v1/bookings', booking()), env);
  assert.equal(response.status, 503);
  assert.deepEqual((await response.json()).error, {
    code: 'TEMPORARILY_UNAVAILABLE', message: 'Please retry later',
  });
  assert.equal((await handleApi(request('POST', '/api/v1/bookings', booking()), {
    ...env, DB: original,
  })).status, 201);
});

test('preview feature flag, same-origin requirement and input validation fail closed', async () => {
  const env = makeEnv();
  const body = previewBody();
  const cookie = guestCookie();
  const makePost = (headers = {}, data = body) =>
    request('POST', previewRoute, data, 'bad', headers);
  const disabled = await handleApi(makePost({ cookie }), env);
  assert.equal(disabled.status, 404);
  assert.equal((await disabled.json()).error.code, 'NOT_ENABLED');
  assert.equal((await handleApi(request('GET', previewRoute + '/' + body.request_id,
    null, 'bad', { cookie }), env)).status, 404);
  const enabled = { ...env, DEMO_MODE: 'enabled' };
  assert.equal((await handleApi(makePost(), enabled)).status, 401);
  assert.equal((await handleApi(makePost({ cookie, origin: 'https://external.invalid' }), enabled)).status, 403);
  assert.equal((await handleApi(makePost({ cookie, 'sec-fetch-site': 'cross-site' }), enabled)).status, 403);
  assert.equal((await handleApi(makePost({ cookie, 'content-type': 'text/plain' }), enabled)).status, 415);
  assert.equal((await handleApi(makePost({ cookie, 'Idempotency-Key': 'another-id' }), enabled)).status, 400);
  assert.equal((await handleApi(makePost({ cookie }, { ...body, check_in: '2026-02-30' }), enabled)).status, 400);
  assert.equal((await handleApi(makePost({ cookie }, { ...body, check_out: body.check_in }), enabled)).status, 400);
});

test('all three SQL uniqueness constraints apply outside the HTTP layer', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(originalMigration);
    const write = db.prepare(`INSERT INTO bookings
      (run_id, request_id, customer_id, booking_id, request_payload, check_in, check_out, room_type, confirmed_at)
      VALUES (?, ?, ?, ?, '[]', '2026-12-14', '2026-12-15', 'suite', '2026-11-22T00:00:00Z')`);
    write.run('run-1', 'request-1', 'customer-1', 'booking-1');
    assert.throws(() => write.run('run-1', 'request-1', 'customer-2', 'booking-2'), /UNIQUE constraint failed/);
    assert.throws(() => write.run('run-1', 'request-2', 'customer-1', 'booking-2'), /UNIQUE constraint failed/);
    assert.throws(() => write.run('run-1', 'request-2', 'customer-2', 'booking-1'), /UNIQUE constraint failed/);
    assert.equal(write.run('run-2', 'request-1', 'customer-1', 'booking-1').changes, 1);
  } finally {
    db.close();
  }
});

test('guest contact is stored and the reservation desk finds it by confirmation number and phone', async () => {
  const env = makeEnv();
  const body = { ...booking('req-contact-01', 'C-contact-01'),
    guest_name: '山田 花子', guest_email: 'hanako@example.invalid', guest_phone: '090-0000-1234' };
  const created = await handleApi(request('POST', '/api/v1/bookings', body), env);
  assert.equal(created.status, 201);
  const { confirmation_no } = await created.json();
  assert.match(confirmation_no, /^R\d{7}$/);
  const ok = await handleApi(new Request(`${loopbackOrigin}/api/v1/reservations/${confirmation_no}?phone=09000001234`), env);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).guest_name, '山田 花子');
  const wrong = await handleApi(new Request(`${loopbackOrigin}/api/v1/reservations/${confirmation_no}?phone=09099999999`), env);
  assert.equal(wrong.status, 404);
  const missing = await handleApi(new Request(`${loopbackOrigin}/api/v1/reservations/R9999999?phone=09000001234`), env);
  assert.equal(missing.status, 404);
});

test('bookings without contact details keep working and invalid contact is rejected', async () => {
  const env = makeEnv();
  const plain = await handleApi(request('POST', '/api/v1/bookings', booking('req-plain-001', 'C-plain-001')), env);
  assert.equal(plain.status, 201);
  const bad = { ...booking('req-bad-0001', 'C-bad-0001'), guest_name: 'x', guest_email: 'not-an-email', guest_phone: '090' };
  assert.equal((await handleApi(request('POST', '/api/v1/bookings', bad), env)).status, 400);
});

test('contact fields may be omitted or all null, and a phone must contain 10-15 digits', async () => {
  const env = makeEnv();
  const nulls = { ...booking('req-null-0001', 'C-null-0001'), guest_name: null, guest_email: null, guest_phone: null };
  assert.equal((await handleApi(request('POST', '/api/v1/bookings', nulls), env)).status, 201);
  const noDigits = { ...booking('req-nodig-001', 'C-nodig-001'), guest_name: 'A', guest_email: 'a@example.invalid', guest_phone: '++++++++++' };
  assert.equal((await handleApi(request('POST', '/api/v1/bookings', noDigits), env)).status, 400);
  const partial = { ...booking('req-part-0001', 'C-part-0001'), guest_name: 'A', guest_email: null, guest_phone: null };
  assert.equal((await handleApi(request('POST', '/api/v1/bookings', partial), env)).status, 400);
});
