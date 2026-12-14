-- Hosted reservations are owned and rate-limited by a Sites account.
ALTER TABLE preview_bookings ADD COLUMN account_key TEXT;
CREATE INDEX IF NOT EXISTS ix_preview_bookings_account_confirmed_at
  ON preview_bookings(account_key, confirmed_at);
