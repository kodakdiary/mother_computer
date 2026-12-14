const TABLES = Object.freeze({
  competition: 'bookings',
  preview: 'preview_bookings',
});

function tableFor(channel) {
  if (!Object.hasOwn(TABLES, channel)) throw new TypeError('Unknown booking channel');
  return TABLES[channel];
}

export function createBookingRepository(binding, { strong = false } = {}) {
  const db = strong ? (binding.withSession?.('first-primary') ?? binding) : binding;

  return {
    async insert(channel, data, meta) {
      const table = tableFor(channel);
      const competition = channel === 'competition';
      const contactColumns = competition ? ', guest_name, guest_email, guest_phone' : '';
      const contactParameters = competition ? ', ?, ?, ?' : '';
      const contactValues = competition ? [data.guest_name, data.guest_email, data.guest_phone] : [];
      return db.prepare(`INSERT INTO ${table}
        (run_id, request_id, customer_id, booking_id, request_payload,
         check_in, check_out, room_type, status, amount_jpy, confirmed_at${contactColumns})
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CONFIRMED', ?, ?${contactParameters})
        ON CONFLICT DO NOTHING RETURNING rowid AS confirmation_seq, *`).bind(
        data.run_id, data.request_id, data.customer_id, meta.bookingId, meta.requestPayload,
        data.check_in, data.check_out, data.room_type, meta.amountJpy, meta.confirmedAt,
        ...contactValues,
      ).first();
    },
    async findByRunAndRequest(channel, runId, requestId) {
      const table = tableFor(channel);
      return db.prepare(`SELECT rowid AS confirmation_seq, * FROM ${table} WHERE run_id=? AND request_id=?`)
        .bind(runId, requestId).first();
    },
    async findPreviewByRequest(requestId) {
      return db.prepare(`SELECT * FROM ${TABLES.preview} WHERE request_id=?`).bind(requestId).first();
    },
    async findReservation(sequence, phoneDigits) {
      // Strip only the formatting allowed by the contact validator.
      return db.prepare(`SELECT guest_name, guest_email, guest_phone, check_in, check_out, room_type, status
        FROM ${TABLES.competition}
        WHERE rowid=? AND guest_name<>'' AND guest_email<>''
          AND replace(replace(replace(replace(replace(guest_phone, '+', ''), '(', ''), ')', ''), '-', ''), ' ', '')=?`)
        .bind(sequence, phoneDigits).first();
    },
    async customerExists(channel, runId, customerId) {
      const table = tableFor(channel);
      const row = await db.prepare(`SELECT 1 FROM ${table} WHERE run_id=? AND customer_id=?`)
        .bind(runId, customerId).first();
      return Boolean(row);
    },
    async countConfirmed(runId) {
      const row = await db.prepare(`SELECT COUNT(*) AS confirmed_count
        FROM ${TABLES.competition} WHERE run_id=? AND status='CONFIRMED'`).bind(runId).first();
      return Number(row?.confirmed_count || 0);
    },
  };
}
