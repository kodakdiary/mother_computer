-- Reservations from the hotel UI use a separate table from competition runs.
CREATE TABLE IF NOT EXISTS preview_bookings (
  run_id TEXT NOT NULL CHECK (run_id = 'preview'),
  request_id TEXT PRIMARY KEY NOT NULL,
  customer_id TEXT NOT NULL UNIQUE,
  booking_id TEXT NOT NULL UNIQUE,
  request_payload TEXT NOT NULL,
  check_in TEXT NOT NULL,
  check_out TEXT NOT NULL,
  room_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status = 'CONFIRMED'),
  amount_jpy INTEGER NOT NULL DEFAULT 10000 CHECK (amount_jpy = 10000),
  confirmed_at TEXT NOT NULL
);
