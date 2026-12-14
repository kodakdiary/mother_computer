// Dependency-free shared API logic for a Web-standards Request/Response runtime.
// A Sites/Vinext route should delegate to handleApi; use server-side DB binding.
export const PRICE_JPY = 10_000;
const ID_RE = /^[A-Za-z0-9_.:-]+$/;
const ROOM_TYPES = new Set(['standard', 'deluxe', 'suite']);
const PREVIEW_RUN_ID = 'preview';
const COMPETITION_TABLE = 'bookings';
const PREVIEW_TABLE = 'preview_bookings';
const LOCAL_COOKIE_NAME = 'hotel_pulse_guest';
const GUEST_TOKEN_RE = /^[a-f0-9]{64}$/;
const ACCOUNT_BOOKING_LIMIT = 5;
const ACCOUNT_BOOKING_WINDOW_MS = 60 * 60 * 1000;

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}
function error(status, code, message) {
  return json({ error: { code, message } }, status);
}
function idValid(value, min = 1) {
  return typeof value === 'string' && value.length >= min && value.length <= 128 && ID_RE.test(value);
}
function isoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,120}$/;
const PHONE_RE = /^[0-9+()\- ]{10,20}$/;
function guestContact(body) {
  // 宿泊者の連絡先（任意）。送られた場合だけ形式を確認して保存する。
  const { guest_name, guest_email, guest_phone } = body;
  const absent = value => value === undefined || value === null;
  if (absent(guest_name) && absent(guest_email) && absent(guest_phone)) {
    return { guest_name: null, guest_email: null, guest_phone: null };
  }
  if (typeof guest_name !== 'string' || guest_name.trim().length < 1 || guest_name.length > 60) return null;
  if (typeof guest_email !== 'string' || !EMAIL_RE.test(guest_email)) return null;
  if (typeof guest_phone !== 'string' || !PHONE_RE.test(guest_phone)) return null;
  const digits = guest_phone.replace(/\D/g, '').length;
  if (digits < 10 || digits > 15) return null;
  return { guest_name: guest_name.trim(), guest_email, guest_phone };
}
function validate(body, idempotencyKey) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { run_id, request_id, customer_id, check_in, check_out, room_type } = body;
  if (!idValid(run_id) || !idValid(request_id, 8) || !idValid(customer_id)) return null;
  if (idempotencyKey !== request_id || !isoDate(check_in) || !isoDate(check_out) || check_out <= check_in) return null;
  if (!ROOM_TYPES.has(room_type)) return null;
  const contact = guestContact(body);
  if (!contact) return null;
  return { run_id, request_id, customer_id, check_in, check_out, room_type, ...contact };
}
function canonical(input) {
  // Use an explicit key order to detect conflicting idempotent retries.
  const keys = [input.run_id, input.request_id, input.customer_id,
    input.check_in, input.check_out, input.room_type];
  if (input.guest_name) keys.push(input.guest_name, input.guest_email, input.guest_phone);
  return JSON.stringify(keys);
}
function confirmationNo(seq) {
  return 'R' + String(seq).padStart(7, '0');
}
function publicBooking(row) {
  return {
    run_id: row.run_id, request_id: row.request_id, customer_id: row.customer_id,
    booking_id: row.booking_id, check_in: row.check_in, check_out: row.check_out,
    room_type: row.room_type, status: row.status, amount_jpy: row.amount_jpy,
    confirmed_at: row.confirmed_at,
    ...(row.confirmation_seq ? { confirmation_no: confirmationNo(row.confirmation_seq) } : {}),
  };
}
function authOk(req, secret) {
  // A missing server secret MUST NOT become a public API.
  return typeof secret === 'string' && secret.length >= 16
    && req.headers.get('authorization') === `Bearer ${secret}`;
}
async function lookup(db, runId, requestId, table = COMPETITION_TABLE) {
  return db.prepare(`SELECT rowid AS confirmation_seq, * FROM ${table} WHERE run_id=? AND request_id=?`)
    .bind(runId, requestId).first();
}
function admissionClosed(end, now) {
  return end > 0 && now() >= end;
}

function previewBooking(row) {
  const { run_id, customer_id, confirmation_no, ...booking } = publicBooking(row);
  return booking;
}

async function persistBooking(binding, data, now, { end = 0, preview = false, accountKey } = {}) {
  const db = binding.withSession?.('first-primary') ?? binding;
  const payload = canonical(data);
  const table = preview ? PREVIEW_TABLE : COMPETITION_TABLE;
  const serialize = preview ? previewBooking : publicBooking;
  const bookingId = `BK-${crypto.randomUUID()}`;
  const acceptedAt = now();
  if (admissionClosed(end, () => acceptedAt)) {
    return error(503, 'ADMISSION_CLOSED', 'The booking window is closed');
  }
  let fields = `run_id, request_id, customer_id, booking_id, request_payload, check_in,
    check_out, room_type, status, amount_jpy, confirmed_at`;
  let values = `?, ?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', 10000, ?`;
  const params = [data.run_id, data.request_id, data.customer_id, bookingId, payload,
    data.check_in, data.check_out, data.room_type, new Date(acceptedAt).toISOString()];
  if (!preview) {
    fields += ', guest_name, guest_email, guest_phone';
    values += ', ?, ?, ?';
    params.push(data.guest_name ?? null, data.guest_email ?? null, data.guest_phone ?? null);
  }
  // Check the rolling quota in the same SQL statement that creates the reservation.
  const cutoff = accountKey ? new Date(acceptedAt - ACCOUNT_BOOKING_WINDOW_MS).toISOString() : null;
  const insert = accountKey
    ? db.prepare(`INSERT INTO ${PREVIEW_TABLE} (${fields}, account_key)
      SELECT ${values}, ?
      WHERE (SELECT COUNT(*) FROM ${PREVIEW_TABLE} WHERE account_key=? AND confirmed_at>?) < ?
      ON CONFLICT DO NOTHING RETURNING rowid AS confirmation_seq, *`)
      .bind(...params, accountKey, accountKey, cutoff, ACCOUNT_BOOKING_LIMIT)
    : db.prepare(`INSERT INTO ${table} (${fields}) VALUES (${values})
      ON CONFLICT DO NOTHING RETURNING rowid AS confirmation_seq, *`).bind(...params);
  const inserted = await insert.first();
  if (inserted) return json(serialize(inserted), 201);
  const stored = await lookup(db, data.run_id, data.request_id, table);
  if (stored) {
    if (stored.request_payload !== payload) {
      return error(409, 'IDEMPOTENCY_CONFLICT', 'Same request ID used with a different payload');
    }
    return json(serialize(stored), 200);
  }
  const customer = await db.prepare(`SELECT 1 FROM ${table} WHERE run_id=? AND customer_id=?`)
    .bind(data.run_id, data.customer_id).first();
  if (customer) return error(409, 'CUSTOMER_ALREADY_BOOKED', 'Customer already has a reservation in this run');
  if (accountKey) {
    const quota = await db.prepare(`SELECT COUNT(*) AS total, MIN(confirmed_at) AS earliest
      FROM ${PREVIEW_TABLE} WHERE account_key=? AND confirmed_at>?`).bind(accountKey, cutoff).first();
    if (quota.total >= ACCOUNT_BOOKING_LIMIT) {
      const retryAfter = Math.max(1, Math.ceil((Date.parse(quota.earliest) + ACCOUNT_BOOKING_WINDOW_MS - acceptedAt) / 1000));
      return json({ error: { code: 'RATE_LIMITED', message: 'Booking limit reached for this account' } }, 429,
        { 'retry-after': String(retryAfter) });
    }
  }
  return error(503, 'TEMPORARILY_UNAVAILABLE', 'Please retry later');
}

export function isDemoEnabled(env) {
  return env.DEMO_MODE === 'enabled';
}

function isLocalGuest(req, env) {
  const { protocol, hostname } = new URL(req.url);
  return env.LOCAL_GUEST_BOOKINGS === 'enabled' && protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

function sitesAccount(req) {
  const id = req.headers.get('oai-authenticated-user-id')?.trim();
  return id && id.length <= 256 && !id.includes(',') ? id : null;
}

export function bookingAuthState(req, env) {
  if (isLocalGuest(req, env)) return 'local-guest';
  return sitesAccount(req) ? 'signed-in' : 'sign-in-required';
}

function guestToken(req) {
  const cookies = (req.headers.get('cookie') ?? '').split(';');
  const prefix = LOCAL_COOKIE_NAME + '=';
  const matching = cookies.map(cookie => cookie.trim()).filter(cookie => cookie.startsWith(prefix));
  if (matching.length !== 1) return null;
  const token = matching[0].slice(prefix.length);
  return GUEST_TOKEN_RE.test(token) ? token : null;
}

function toHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function newGuestCookie(req, env) {
  if (!isLocalGuest(req, env) || guestToken(req)) return null;
  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  return `${LOCAL_COOKIE_NAME}=${token}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`;
}

async function hashIdentity(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

async function previewCustomerId(owner, requestId) {
  // Keep the local guest format stable. Account identifiers never appear in browser responses.
  return `guest-${await hashIdentity(`${owner}:${requestId}`)}`;
}

async function handlePreview(req, env, now, requestId) {
  if (!isDemoEnabled(env)) return error(404, 'NOT_ENABLED', 'Preview reservations are unavailable');
  const local = isLocalGuest(req, env);
  const account = local ? null : sitesAccount(req);
  if (!local && !account) return error(401, 'SIGN_IN_REQUIRED', 'Sign in to access this reservation service');
  const accountKey = account ? await hashIdentity(`sites-account:${account}`) : null;
  const owner = local ? guestToken(req) : `account:${accountKey}`;
  if (req.method === 'GET') {
    if (!owner || !idValid(requestId, 8)) {
      return error(404, 'NOT_FOUND', 'Reservation not found');
    }
    if (!env.DB) return error(503, 'DB_UNAVAILABLE', 'Database binding is not configured');
    const customerId = await previewCustomerId(owner, requestId);
    const db = env.DB.withSession?.('first-primary') ?? env.DB;
    const stored = await db.prepare(
      `SELECT * FROM ${PREVIEW_TABLE} WHERE request_id=? AND customer_id=?`,
    ).bind(requestId, customerId).first();
    return stored ? json(previewBooking(stored)) : error(404, 'NOT_FOUND', 'Reservation not found');
  }

  const origin = req.headers.get('origin');
  if (((!local || origin) && origin !== new URL(req.url).origin) || req.headers.get('sec-fetch-site') === 'cross-site') {
    return error(403, 'CROSS_ORIGIN_REQUEST', 'Submit the booking from this site');
  }
  if (!owner) return error(401, 'SESSION_REQUIRED', 'Reload the booking page to start a session');
  if (!env.DB) return error(503, 'DB_UNAVAILABLE', 'Database binding is not configured');
  if (!hasJsonContentType(req)) return error(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected application/json');
  let body;
  try { body = await req.json(); } catch { return error(400, 'BAD_JSON', 'Malformed JSON'); }
  if (!idValid(body?.request_id, 8)) return error(400, 'VALIDATION_ERROR', 'Invalid reservation');
  const customerId = await previewCustomerId(owner, body.request_id);
  const data = validate({
    ...body,
    run_id: PREVIEW_RUN_ID,
    customer_id: customerId,
  }, req.headers.get('idempotency-key'));
  if (!data) return error(400, 'VALIDATION_ERROR', 'Invalid reservation');
  return persistBooking(env.DB, data, now, { preview: true, accountKey });
}

function parseConfirmationNo(value) {
  const m = /^R?(\d{1,10})$/i.exec(value ?? '');
  const seq = m ? Number(m[1]) : 0;
  return Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
}

function digitsOnly(value) {
  return String(value ?? '').replace(/\D/g, '');
}

async function handleReservationLookup(req, env, rawNo) {
  // お客様が「予約確認番号」と「電話番号」で予約内容を確認する窓口（フロント・コールセンター向け）。
  const seq = parseConfirmationNo(rawNo);
  if (!seq) return error(404, 'NOT_FOUND', 'Reservation not found');
  if (!env.DB) return error(503, 'DB_UNAVAILABLE', 'Database binding is not configured');
  const db = env.DB.withSession?.('first-primary') ?? env.DB;
  const row = await db.prepare(
    `SELECT rowid AS confirmation_seq, * FROM ${COMPETITION_TABLE} WHERE rowid=?`,
  ).bind(seq).first();
  if (!row || !row.guest_phone) return error(404, 'NOT_FOUND', 'Reservation not found');
  const phone = new URL(req.url).searchParams.get('phone');
  if (phone && digitsOnly(phone) !== digitsOnly(row.guest_phone)) {
    return error(404, 'NOT_FOUND', 'Reservation not found');
  }
  return json({
    confirmation_no: confirmationNo(row.confirmation_seq),
    guest_name: row.guest_name, guest_email: row.guest_email, guest_phone: row.guest_phone,
    check_in: row.check_in, check_out: row.check_out, room_type: row.room_type,
    status: row.status,
  });
}

function hasJsonContentType(req) {
  return req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
}

export async function handleApi(req, env, now = () => Date.now()) {
  const url = new URL(req.url);
  const path = url.pathname;
  if (req.method === 'GET' && path === '/api/v1/health') {
    return json({ status: 'ok', version: '3.0.0-starter', scenario: 'SURGE100000_10S_V2' });
  }
  const previewMatch = path.match(/^[/]api[/]v1[/]demo-bookings[/]([A-Za-z0-9_.:-]+)$/);
  if ((req.method === 'POST' && path === '/api/v1/demo-bookings') || (req.method === 'GET' && previewMatch)) {
    try { return await handlePreview(req, env, now, previewMatch?.[1]); }
    catch (err) {
      console.error('Preview reservation failed:', err?.name);
      return error(503, 'TEMPORARILY_UNAVAILABLE', 'Please retry later');
    }
  }
  const reservationMatch = path.match(/^[/]api[/]v1[/]reservations[/]([A-Za-z0-9]+)$/);
  if (req.method === 'GET' && reservationMatch) {
    try { return await handleReservationLookup(req, env, reservationMatch[1]); }
    catch (err) {
      console.error('Reservation lookup failed:', err?.name);
      return error(503, 'TEMPORARILY_UNAVAILABLE', 'Please retry later');
    }
  }
  if (!path.startsWith('/api/')) return error(404, 'NOT_FOUND', 'Unknown API route');
  if (!authOk(req, env.RUN_BEARER_TOKEN)) {
    return error(401, 'UNAUTHORIZED', 'A valid server-configured run token is required');
  }
  const db = env.DB;
  if (!db) return error(503, 'DB_UNAVAILABLE', 'Database binding is not configured');
  try {
    if (req.method === 'POST' && path === '/api/v1/bookings') {
      const endMs = Number(env.ADMISSION_END_EPOCH_MS || 0);
      if (admissionClosed(endMs, now)) {
        return error(503, 'ADMISSION_CLOSED', 'The booking window is closed');
      }
      if (!hasJsonContentType(req)) {
        return error(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected application/json');
      }
      let body;
      try { body = await req.json(); } catch { return error(400, 'BAD_JSON', 'Malformed JSON'); }
      const data = validate(body, req.headers.get('idempotency-key'));
      if (!data || data.run_id.startsWith('demo-')) {
        return error(400, 'VALIDATION_ERROR', 'Invalid booking payload, run ID or idempotency key');
      }
      return await persistBooking(db, data, now, { end: endMs });
    }
    const match = path.match(/^\/api\/v1\/bookings\/([A-Za-z0-9_.:-]+)$/);
    if (req.method === 'GET' && match) {
      const runId = url.searchParams.get('run_id');
      if (!idValid(runId) || !idValid(match[1], 8)) {
        return error(400, 'VALIDATION_ERROR', 'Valid run_id and request_id are required');
      }
      const stored = await lookup(db, runId, match[1]);
      if (!stored) return error(404, 'NOT_FOUND', 'Booking does not exist');
      return json(publicBooking(stored));
    }
    if (req.method === 'GET' && path === '/api/v1/stats') {
      const runId = url.searchParams.get('run_id');
      if (!idValid(runId)) return error(400, 'VALIDATION_ERROR', 'run_id is required');
      const row = await db.prepare(`SELECT COUNT(*) AS confirmed_count
        FROM bookings WHERE run_id=? AND status='CONFIRMED'`).bind(runId).first();
      const count = Number(row?.confirmed_count || 0);
      return json({ run_id: runId, confirmed_count: count,
        displayed_revenue_jpy: count * PRICE_JPY,
        note: 'Informational only; not an authoritative competition score' });
    }
    return error(404, 'NOT_FOUND', 'Unknown API route');
  } catch (err) {
    // Never leak database internals or secrets to users.
    console.error('Booking API failed:', err?.name);
    return error(503, 'TEMPORARILY_UNAVAILABLE', 'Please retry later');
  }
}
