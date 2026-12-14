import http from 'k6/http';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';

const VUS = 10;
const SEND_WINDOW_MS = 10_000;
const ACCEPT_WINDOW_MS = 20_000;
const COMMIT_LIMIT_MS = 100;
const PRICE_JPY = 10_000;

const BASE_URL = (__ENV.BASE_URL || '').replace(/\/+$/, '');
const TOKEN = __ENV.RUN_BEARER_TOKEN;
const RUN_ID = __ENV.BOOKING_RUN_ID;

// Go's HTTP/2 transport can replay streams even without connection reuse.
if (!(__ENV.GODEBUG || '').split(',').includes('http2client=0')) {
  throw new Error('Run via run_k6.py or disable HTTP/2 using GODEBUG=http2client=0.');
}
if (!BASE_URL) throw new Error('BASE_URL is required.');
if (!TOKEN || TOKEN.trim().length < 16) throw new Error('RUN_BEARER_TOKEN is missing or too short.');
if (!RUN_ID || !/^[A-Za-z0-9_.:-]{1,128}$/.test(RUN_ID)) throw new Error('Valid BOOKING_RUN_ID is required.');

for (const [key, expected] of Object.entries({
  BOOKING_VUS: VUS,
  BOOKING_SEND_DURATION_MS: SEND_WINDOW_MS,
  BOOKING_ACCEPT_DEADLINE_MS: ACCEPT_WINDOW_MS,
  BOOKING_COMMIT_TIMEOUT_MS: COMMIT_LIMIT_MS,
  BOOKING_PRICE_JPY: PRICE_JPY,
})) {
  if (__ENV[key] !== undefined && __ENV[key] !== String(expected)) {
    throw new Error(`Invalid competition setting: ${key}`);
  }
}

const sent = new Counter('booking_sent');
const candidate = new Counter('booking_candidate');
const result = new Counter('booking_result');
const preflight = new Counter('booking_preflight');
const runComplete = new Counter('booking_run_complete');
const commitDuration = new Trend('booking_commit_duration_ms', true);
const responseDuration = new Trend('booking_response_duration_ms', true);

export const options = {
  // Go can replay POSTs with Idempotency-Key on a reused connection.
  noConnectionReuse: true,
  // Keep request names on k6 metrics; score evidence carries its own labels.
  systemTags: ['name'],
  scenarios: {
    booking_load: {
      executor: 'constant-vus',
      vus: VUS,
      duration: `${SEND_WINDOW_MS}ms`,
      gracefulStop: `${ACCEPT_WINDOW_MS - SEND_WINDOW_MS}ms`,
    },
  },
  thresholds: { booking_preflight: ['count==1'] },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

const auth = { Authorization: `Bearer ${TOKEN}` };

function jsonOrNull(response) {
  try { return response.json(); } catch (_) { return null; }
}

function header(response, name) {
  const key = Object.keys(response.headers || {}).find(key => key.toLowerCase() === name.toLowerCase());
  return response.headers?.[key];
}

function getStats(runId) {
  return http.get(`${BASE_URL}/api/v1/stats?run_id=${encodeURIComponent(runId)}`, {
    redirects: 0,
    timeout: '5s',
    headers: auth,
    tags: { name: 'GET /api/v1/stats' },
  });
}

export function setup() {
  const response = getStats(RUN_ID);
  const body = jsonOrNull(response);
  const valid = response.status === 200 && body?.run_id === RUN_ID &&
    body.confirmed_count === 0 && body.displayed_revenue_jpy === 0;

  let failureKind = 'none';
  if (!valid) {
    failureKind = [401, 403, 404].includes(response.status) ? 'target_configuration' : 'unknown';
  }
  preflight.add(valid ? 1 : 0, {
    run_id: RUN_ID,
    http_status: String(response.status),
    failure_kind: failureKind,
  });
  if (!valid) {
    exec.test.abort(`Preflight failed: HTTP ${response.status}. category=${failureKind}. No bookings were sent.`);
  }

  console.log(`START run_id=${RUN_ID} vus=${VUS} send_ms=${SEND_WINDOW_MS} accept_ms=${ACCEPT_WINDOW_MS} commit_timeout_ms=${COMMIT_LIMIT_MS}`);
  return { runId: RUN_ID };
}

function classify(response, body, receivedMs, validBooking, matchesBooking) {
  const status = response.status;
  const code = body?.error?.code;
  const origin = header(response, 'X-Hotel-Pulse-Error-Origin');

  if (status === 504 && code === 'BOOKING_PROCESSING_TIMEOUT' && origin === 'application') {
    return 'application_timeout';
  }
  if ([429, 503].includes(status) && origin === 'application' &&
      ['BOOKING_QUEUE_FULL', 'TEMPORARILY_UNAVAILABLE', 'BOOKING_RATE_LIMITED'].includes(code)) {
    return 'application_overload';
  }
  if (status === 0 && Number(response.error_code) === 1050) return 'client_timeout';
  if (status === 0 || [401, 403, 429, 502, 503, 504].includes(status) ||
      ['DB_UNAVAILABLE', 'ADMISSION_CLOSED'].includes(code)) return 'infrastructure_suspected';
  if (receivedMs > ACCEPT_WINDOW_MS) return 'late_response';
  if (validBooking) return 'confirmed_candidate';
  if (status === 200 && matchesBooking) return 'idempotent_replay';
  if (status === 400 || status === 409) return 'booking_rejected';
  return 'invalid_response';
}

export default function ({ runId }) {
  const startedAt = exec.scenario.startTime;
  if (Date.now() - startedAt >= SEND_WINDOW_MS) return;

  const n = exec.scenario.iterationInTest + 1;
  const requestId = `req-${runId}-${n}`;
  const payload = {
    run_id: runId,
    request_id: requestId,
    customer_id: `synthetic-${runId}-${n}`,
    check_in: '2026-12-14',
    check_out: '2026-12-15',
    room_type: 'standard',
  };
  const encoded = JSON.stringify(payload);
  const tags = { run_id: runId, request_id: requestId };
  const params = {
    redirects: 0,
    headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': requestId },
    tags: { name: 'POST /api/v1/bookings' },
  };

  const sentAt = Date.now();
  const sentMs = sentAt - startedAt;
  if (sentMs < 0 || sentMs >= SEND_WINDOW_MS) return;

  params.timeout = ACCEPT_WINDOW_MS - sentMs;
  sent.add(1, { ...tags, sent_ms: String(sentMs) });
  const response = http.post(`${BASE_URL}/api/v1/bookings`, encoded, params);

  const receivedAt = Date.now();
  const receivedMs = receivedAt - startedAt;
  responseDuration.add(receivedAt - sentAt);

  const body = jsonOrNull(response);
  const processingHeader = header(response, 'X-Booking-Processing-Ms');
  const processingMs = typeof processingHeader === 'string' && processingHeader.trim() !== ''
    ? Number(processingHeader)
    : NaN;
  if (Number.isFinite(processingMs) && processingMs >= 0) commitDuration.add(processingMs);

  const matchesBooking = body?.status === 'CONFIRMED' &&
    body.amount_jpy === PRICE_JPY && body.run_id === runId && body.request_id === requestId &&
    body.customer_id === payload.customer_id && body.check_in === payload.check_in &&
    body.check_out === payload.check_out && body.room_type === payload.room_type &&
    typeof body.booking_id === 'string' && body.booking_id.trim() !== '' && !body.booking_id.includes(TOKEN);
  const validBooking = response.status === 201 && matchesBooking &&
    Number.isFinite(processingMs) && processingMs >= 0 && processingMs < COMMIT_LIMIT_MS;
  const category = classify(response, body, receivedMs, validBooking && receivedMs >= sentMs, matchesBooking);

  result.add(1, {
    ...tags,
    category,
    http_status: String(response.status),
    received_ms: String(receivedMs),
    normal_201: String(validBooking),
  });

  if (category === 'confirmed_candidate') {
    candidate.add(1, {
      ...tags,
      booking_id: body.booking_id,
      sent_ms: String(sentMs),
      received_ms: String(receivedMs),
      commit_ms: String(processingMs),
    });
  } else if (category === 'infrastructure_suspected') {
    exec.test.abort(`Infrastructure suspected: HTTP ${response.status}. Review the cause before another run.`);
  }
}

export function teardown(data) {
  if (data?.runId) runComplete.add(1, { run_id: data.runId });
}
