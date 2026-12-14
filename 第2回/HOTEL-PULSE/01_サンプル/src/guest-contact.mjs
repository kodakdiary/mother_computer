const CONTACT_FIELDS = ['guest_name', 'guest_email', 'guest_phone'];
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,120}$/;
const PHONE_RE = /^[0-9+() -]{10,20}$/;

export function hasGuestContactFields(input) {
  return CONTACT_FIELDS.some(field => Object.hasOwn(input, field));
}

export function verifiedPhoneDigits(phone) {
  if (typeof phone !== 'string' || !PHONE_RE.test(phone)) return null;
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}

export function parseGuestContact(input) {
  const { guest_name, guest_email, guest_phone } = input;
  if ([guest_name, guest_email, guest_phone].every(value => value === null || value === undefined)) {
    return { guest_name: null, guest_email: null, guest_phone: null };
  }
  if (typeof guest_name !== 'string' || !guest_name.trim() || Array.from(guest_name).length > 60) return null;
  if (typeof guest_email !== 'string' || !EMAIL_RE.test(guest_email)) return null;
  if (!verifiedPhoneDigits(guest_phone)) return null;
  return { guest_name: guest_name.trim(), guest_email, guest_phone };
}
