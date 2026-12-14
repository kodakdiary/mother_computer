-- Guest contact details for the reservation desk (fictional data only).
ALTER TABLE bookings ADD COLUMN guest_name TEXT;
ALTER TABLE bookings ADD COLUMN guest_email TEXT;
ALTER TABLE bookings ADD COLUMN guest_phone TEXT;
