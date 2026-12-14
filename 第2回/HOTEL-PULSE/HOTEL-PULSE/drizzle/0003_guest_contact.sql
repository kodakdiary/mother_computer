-- Existing bookings and new bookings without contact details keep NULL values.
ALTER TABLE bookings ADD COLUMN guest_name TEXT;
ALTER TABLE bookings ADD COLUMN guest_email TEXT;
ALTER TABLE bookings ADD COLUMN guest_phone TEXT;
