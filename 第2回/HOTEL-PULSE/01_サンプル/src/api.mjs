// HTTP adapters for the guest booking screen and the competition API.
import { idValid, admissionClosed, createBooking, findBooking, findReservation, getCompetitionStats } from './booking-core.mjs';
import { BOOKING_TIMEOUT } from './booking-deadline.mjs';
export { PRICE_JPY } from './booking-core.mjs';

const PREVIEW_RUN_ID = 'preview';
const RESERVATIONS_PATH = '/api/v1/reservations';

function json(body, status = 200, { privateResponse = false } = {}) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (privateResponse) headers['referrer-policy'] = 'no-referrer';
  else headers['access-control-allow-origin'] = '*';
  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}
function error(status, code, message, options) {
  return json({ error: { code, message } }, status, options);
}

function bookingErrorResponse(outcome) {
  const response = error(outcome.status, outcome.code, outcome.message);
  if (outcome.origin === 'application') {
    response.headers.set('X-Hotel-Pulse-Error-Origin', 'application');
    response.headers.set('Access-Control-Expose-Headers', 'X-Hotel-Pulse-Error-Origin');
  }
  return response;
}

function bookingResponse(outcome, invalidMessage, now) {
  if (outcome.kind === 'invalid') return error(400, 'VALIDATION_ERROR', invalidMessage);
  const response = outcome.kind === 'error'
    ? bookingErrorResponse(outcome)
    : json(outcome.body, outcome.status);
  if (outcome.commitTiming) {
    const { startedAt, deadlineAt } = outcome.commitTiming;
    const finishedAt = now();
    if (finishedAt >= deadlineAt) return bookingErrorResponse(BOOKING_TIMEOUT);
    if (outcome.kind === 'success') {
      response.headers.set('X-Booking-Processing-Ms', String(Math.max(0, finishedAt - startedAt)));
      response.headers.set('Access-Control-Expose-Headers', 'X-Booking-Processing-Ms');
    }
  }
  return response;
}

async function previewCustomerId(requestId) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(requestId));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return `guest-${hex}`;
}

async function handlePreview(req, env, now, requestId) {
  if (!env.DB) return error(503, 'DB_UNAVAILABLE', 'Database binding is not configured');
  if (req.method === 'GET') {
    if (!idValid(requestId, 8)) return error(404, 'NOT_FOUND', 'Reservation not found');
    const stored = await findBooking({ binding: env.DB, channel: 'preview', requestId });
    return stored ? json(stored) : error(404, 'NOT_FOUND', 'Reservation not found');
  }
  if (!hasJsonContentType(req)) return error(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected application/json');
  let body;
  try { body = await req.json(); } catch { return error(400, 'BAD_JSON', 'Malformed JSON'); }
  if (!idValid(body?.request_id, 8)) return error(400, 'VALIDATION_ERROR', 'Invalid reservation');
  const input = {
    ...body,
    run_id: PREVIEW_RUN_ID,
    customer_id: await previewCustomerId(body.request_id),
  };
  const outcome = await createBooking({
    binding: env.DB, input, idempotencyKey: req.headers.get('idempotency-key'), channel: 'preview', now,
  });
  return bookingResponse(outcome, 'Invalid reservation');
}

function hasJsonContentType(req) {
  return req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
}

async function handleReservation(req, url, env) {
  const options = { privateResponse: true };
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }
  const confirmation = url.pathname.slice(RESERVATIONS_PATH.length + 1);
  const phones = url.searchParams.getAll('phone');
  const notFound = () => error(404, 'NOT_FOUND', 'Reservation not found', options);
  if (req.method !== 'GET' || !confirmation || phones.length !== 1) return notFound();
  try {
    const stored = await findReservation({ binding: env.DB, confirmationNo: confirmation, phone: phones[0] });
    return stored ? json(stored, 200, options) : notFound();
  } catch (err) {
    console.error('Reservation lookup failed:', err?.name);
    return error(503, 'TEMPORARILY_UNAVAILABLE', 'Please retry later', options);
  }
}

function hasCompetitionBearer(req, env) {
  const token = env.RUN_BEARER_TOKEN;
  return typeof token === 'string' && token.trim().length >= 16 &&
    req.headers.get('authorization') === `Bearer ${token}`;
}

export async function handleApi(req, env, now = () => Date.now()) {
  const receivedAtMs = now();
  const url = new URL(req.url);
  const path = url.pathname;
  if (path === RESERVATIONS_PATH || path.startsWith(`${RESERVATIONS_PATH}/`)) {
    return handleReservation(req, url, env);
  }
  if (req.method === 'OPTIONS' && path.startsWith('/api/v1/')) {
    return new Response(null, { status: 204, headers: {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Idempotency-Key, Authorization',
      'access-control-max-age': '86400',
    }});
  }
  if (req.method === 'GET' && path === '/api/v1/health') {
    return json({ status: 'ok', version: '3.0.0-starter', scenario: 'SURGE_10S_DRAIN20S_V3' });
  }
  const previewMatch = path.match(/^[/]api[/]v1[/]demo-bookings[/]([A-Za-z0-9_.:-]+)$/);
  if ((req.method === 'POST' && path === '/api/v1/demo-bookings') || (req.method === 'GET' && previewMatch)) {
    try { return await handlePreview(req, env, now, previewMatch?.[1]); }
    catch (err) {
      console.error('Preview reservation failed:', err?.name);
      return error(503, 'TEMPORARILY_UNAVAILABLE', 'Please retry later');
    }
  }
  if (!path.startsWith('/api/')) return error(404, 'NOT_FOUND', 'Unknown API route');
  const isBookingPost = req.method === 'POST' && path === '/api/v1/bookings';
  const bookingMatch = req.method === 'GET' && path.match(/^\/api\/v1\/bookings\/([A-Za-z0-9_.:-]+)$/);
  const isStatsGet = req.method === 'GET' && path === '/api/v1/stats';
  if ((isBookingPost || bookingMatch || isStatsGet) && !hasCompetitionBearer(req, env)) {
    const response = error(401, 'UNAUTHORIZED', 'Bearer token is missing or invalid');
    response.headers.set('WWW-Authenticate', 'Bearer');
    return response;
  }
  const db = env.DB;
  if (!db) return error(503, 'DB_UNAVAILABLE', 'Database binding is not configured');
  try {
    if (isBookingPost) {
      const endMs = Number(env.ADMISSION_END_EPOCH_MS || 0);
      if (admissionClosed(endMs, receivedAtMs)) {
        return error(503, 'ADMISSION_CLOSED', 'The booking window is closed');
      }
      if (!hasJsonContentType(req)) {
        return error(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected application/json');
      }
      let body;
      try { body = await req.json(); } catch { return error(400, 'BAD_JSON', 'Malformed JSON'); }
      // Admission was checked before reading the body using the original arrival time.
      const outcome = await createBooking({
        binding: db, input: body, idempotencyKey: req.headers.get('idempotency-key'),
        channel: 'competition', now, receivedAtMs,
      });
      return bookingResponse(outcome, 'Invalid booking payload, run ID or idempotency key', now);
    }
    if (bookingMatch) {
      const runId = url.searchParams.get('run_id');
      if (!idValid(runId) || !idValid(bookingMatch[1], 8)) {
        return error(400, 'VALIDATION_ERROR', 'Valid run_id and request_id are required');
      }
      const stored = await findBooking({ binding: db, channel: 'competition', runId, requestId: bookingMatch[1] });
      if (!stored) return error(404, 'NOT_FOUND', 'Booking does not exist');
      return json(stored);
    }
    if (isStatsGet) {
      const runId = url.searchParams.get('run_id');
      if (!idValid(runId)) return error(400, 'VALIDATION_ERROR', 'run_id is required');
      return json(await getCompetitionStats({ binding: db, runId }));
    }
    return error(404, 'NOT_FOUND', 'Unknown API route');
  } catch (err) {
    // Never leak database internals or secrets to users.
    console.error('Booking API failed:', err?.name);
    return error(503, 'TEMPORARILY_UNAVAILABLE', 'Please retry later');
  }
}
