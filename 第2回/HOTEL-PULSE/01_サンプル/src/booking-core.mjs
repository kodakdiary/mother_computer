import { createBookingRepository } from './booking-repository.mjs';
import { withBookingDeadline } from './booking-deadline.mjs';
import { hasGuestContactFields, parseGuestContact, verifiedPhoneDigits } from './guest-contact.mjs';
import {
  legacyReservationPreflight, legacyReservationConfirmation, withLegacySingleLane,
} from './legacy-booking-workload.mjs';

export const PRICE_JPY = 10_000;
const ID_RE = /^[A-Za-z0-9_.:-]+$/;
const CONFIRMATION_NO_RE = /^R[0-9]{7,16}$/;
const ROOM_TYPES = new Set(['standard', 'deluxe', 'suite']);

export function idValid(value, min = 1) {
  return typeof value === 'string' && value.length >= min && value.length <= 128 && ID_RE.test(value);
}

function isoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validate(body, idempotencyKey, channel) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { run_id, request_id, customer_id, check_in, check_out, room_type } = body;
  if (!idValid(run_id) || !idValid(request_id, 8) || !idValid(customer_id)) return null;
  if (idempotencyKey !== request_id || !isoDate(check_in) || !isoDate(check_out) || check_out <= check_in) return null;
  if (!ROOM_TYPES.has(room_type)) return null;
  const booking = { run_id, request_id, customer_id, check_in, check_out, room_type };
  if (channel === 'preview') return hasGuestContactFields(body) ? null : booking;
  const contact = parseGuestContact(body);
  return contact ? { ...booking, ...contact } : null;
}

export function admissionClosed(end, receivedAtMs) {
  return end > 0 && receivedAtMs >= end;
}

function canonical(data) {
  // Keep the stored payload compatible with existing bookings and compare contacts separately.
  return JSON.stringify([data.run_id, data.request_id, data.customer_id,
    data.check_in, data.check_out, data.room_type]);
}

function formatConfirmationNo(sequence) {
  if (!Number.isSafeInteger(sequence) || sequence < 1) return null;
  return `R${String(sequence).padStart(7, '0')}`;
}

function publicBooking(row, channel) {
  const booking = {
    run_id: row.run_id, request_id: row.request_id, customer_id: row.customer_id,
    booking_id: row.booking_id, check_in: row.check_in, check_out: row.check_out,
    room_type: row.room_type, status: row.status, amount_jpy: row.amount_jpy,
    confirmed_at: row.confirmed_at,
  };
  if (channel === 'preview') {
    const { run_id, customer_id, ...preview } = booking;
    return preview;
  }
  return { ...booking, confirmation_no: formatConfirmationNo(row.confirmation_seq) };
}

function failure(status, code, message) {
  return { kind: 'error', status, code, message };
}

export async function createBooking({
  binding, input, idempotencyKey, channel, now = Date.now, admissionEndMs = 0, receivedAtMs = now(),
  legacySleep,
}) {
  const data = validate(input, idempotencyKey, channel);
  const preview = channel === 'preview';
  if (!data || (preview ? data.run_id !== 'preview' : data.run_id.startsWith('demo-'))) {
    return { kind: 'invalid' };
  }

  if (channel === 'competition' && admissionClosed(admissionEndMs, receivedAtMs)) {
    return failure(503, 'ADMISSION_CLOSED', 'The booking window is closed');
  }

  return withLegacySingleLane(
    () => confirmBooking({ binding, data, channel, now, legacySleep }),
    { channel },
  );
}

async function confirmBooking({ binding, data, channel, now, legacySleep }) {
  const repository = createBookingRepository(binding, { strong: true });
  await legacyReservationPreflight({ repository, channel, data, sleep: legacySleep });
  await legacyReservationConfirmation({ data, amountJpy: PRICE_JPY, sleep: legacySleep });
  const operation = assertLive => persistBooking({ repository, data, channel, now, assertLive });
  if (channel === 'competition') return withBookingDeadline({ operation, now });
  return operation(() => {});
}

async function persistBooking({ repository, data, channel, now, assertLive }) {
  const requestPayload = canonical(data);
  const bookingId = `BK-${crypto.randomUUID()}`;
  const acceptedAt = now();
  assertLive();
  const inserted = await repository.insert(channel, data, {
    bookingId, requestPayload, amountJpy: PRICE_JPY, confirmedAt: new Date(acceptedAt).toISOString(),
  });
  assertLive();
  if (inserted) return { kind: 'success', status: 201, body: publicBooking(inserted, channel) };

  const stored = await repository.findByRunAndRequest(channel, data.run_id, data.request_id);
  assertLive();
  if (stored) {
    // Older demo rows use different customer IDs. Compare the stay to allow their retries.
    const matches = channel === 'preview'
      ? stored.check_in === data.check_in && stored.check_out === data.check_out && stored.room_type === data.room_type
      : stored.request_payload === requestPayload && stored.guest_name === data.guest_name &&
        stored.guest_email === data.guest_email && stored.guest_phone === data.guest_phone;
    if (!matches) {
      return failure(409, 'IDEMPOTENCY_CONFLICT', 'Same request ID used with a different payload');
    }
    return { kind: 'success', status: 200, body: publicBooking(stored, channel) };
  }
  const duplicateCustomer = await repository.customerExists(channel, data.run_id, data.customer_id);
  assertLive();
  if (duplicateCustomer) {
    return failure(409, 'CUSTOMER_ALREADY_BOOKED', 'Customer already has a reservation in this run');
  }
  return failure(503, 'TEMPORARILY_UNAVAILABLE', 'Please retry later');
}

export async function findBooking({ binding, channel, runId, requestId }) {
  const preview = channel === 'preview';
  const repository = createBookingRepository(binding, { strong: preview });
  const stored = preview
    ? await repository.findPreviewByRequest(requestId)
    : await repository.findByRunAndRequest(channel, runId, requestId);
  return stored ? publicBooking(stored, channel) : null;
}

export async function findReservation({ binding, confirmationNo, phone }) {
  if (typeof confirmationNo !== 'string' || !CONFIRMATION_NO_RE.test(confirmationNo)) return null;
  const sequence = Number(confirmationNo.slice(1));
  if (formatConfirmationNo(sequence) !== confirmationNo) return null;
  const phoneDigits = verifiedPhoneDigits(phone);
  if (!phoneDigits) return null;

  const repository = createBookingRepository(binding, { strong: true });
  const reservation = await repository.findReservation(sequence, phoneDigits);
  return reservation ? { confirmation_no: confirmationNo, ...reservation } : null;
}

export async function getCompetitionStats({ binding, runId }) {
  const count = await createBookingRepository(binding).countConfirmed(runId);
  return {
    run_id: runId,
    confirmed_count: count,
    displayed_revenue_jpy: count * PRICE_JPY,
    note: 'Informational only; not an authoritative competition score',
  };
}
