-- Fictional hotel booking contest. 10000 JPY per valid booking.
-- D1/SQLite. A new run uses a new run_id; no destructive reset endpoint.
CREATE TABLE IF NOT EXISTS bookings (
  run_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  booking_id TEXT NOT NULL,
  request_payload TEXT NOT NULL,
  check_in TEXT NOT NULL,
  check_out TEXT NOT NULL,
  room_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status='CONFIRMED'),
  amount_jpy INTEGER NOT NULL DEFAULT 10000 CHECK (amount_jpy=10000),
  confirmed_at TEXT NOT NULL,
  PRIMARY KEY (run_id, request_id),
  UNIQUE (run_id, customer_id),
  UNIQUE (run_id, booking_id)
);
CREATE INDEX IF NOT EXISTS ix_bookings_run_status
  ON bookings(run_id, status);
