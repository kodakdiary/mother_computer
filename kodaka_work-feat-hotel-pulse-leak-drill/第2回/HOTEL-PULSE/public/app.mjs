const form = document.querySelector('#booking-form');
const result = document.querySelector('#result');
const checkIn = document.querySelector('#checkin');
const checkOut = document.querySelector('#checkout');
const room = document.querySelector('#room');
const submit = document.querySelector('#submit');
const signIn = document.querySelector('#booking-sign-in');
const history = document.querySelector('#history-list');
const historyStatus = document.querySelector('#history-status');
const refresh = document.querySelector('#refresh');

const historyKey = 'hotel-pulse-recent-bookings';
const attemptPrefix = 'hotel-pulse-pending-booking:';
const draftKey = 'hotel-pulse-booking-selection';
const authState = document.body.dataset.authenticated;
const canBook = authState === 'signed-in' || authState === 'local-guest';
const maxRecent = 5;
const requestIdPattern = /^guest-[0-9a-f-]{36}$/;
const money = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'JPY' });
const roomNames = new Map(Array.from(room.options, option => [option.value, option.text]));
const attempts = new Map();
let recentIds = readRecentIds();
let refreshVersion = 0;

function dateValue(date) {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return [year, month, day].join('-');
}

function updateDates() {
  const next = new Date(checkIn.value + 'T12:00:00');
  next.setDate(next.getDate() + 1);
  checkOut.min = Number.isFinite(next.getTime()) ? dateValue(next) : '';
  const invalidOrder = checkIn.value && checkOut.value && checkOut.value <= checkIn.value;
  checkOut.setCustomValidity(invalidOrder ? 'チェックアウトはチェックインの翌日以降を選んでください。' : '');
}

function bookingSelection() {
  return { check_in: checkIn.value, check_out: checkOut.value, room_type: room.value };
}

function restoreBookingSelection() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(draftKey) || 'null');
    sessionStorage.removeItem(draftKey);
    if (!draft) return;
    if (roomNames.has(draft.room_type)) room.value = draft.room_type;
    const inDate = new Date(draft.check_in + 'T12:00:00');
    const outDate = new Date(draft.check_out + 'T12:00:00');
    if (dateValue(inDate) === draft.check_in && dateValue(outDate) === draft.check_out
        && draft.check_in >= checkIn.min && draft.check_out > draft.check_in) {
      checkIn.value = draft.check_in;
      checkOut.value = draft.check_out;
    }
  } catch {
    // The form uses its default dates when browser storage is unavailable.
  }
}

function readRecentIds() {
  try {
    const saved = JSON.parse(localStorage.getItem(historyKey) || '[]');
    return Array.isArray(saved) ? saved.filter(id => typeof id === 'string' && requestIdPattern.test(id)).slice(0, maxRecent) : [];
  } catch {
    return [];
  }
}

function rememberBooking(requestId) {
  recentIds = [...new Set([requestId, ...readRecentIds(), ...recentIds])].slice(0, maxRecent);
  try {
    localStorage.setItem(historyKey, JSON.stringify(recentIds));
  } catch {
    // The current page can still show reservations when browser storage is unavailable.
  }
}

async function bookingAttempt(payload) {
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded));
  const key = attemptPrefix + Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  let id = attempts.get(key);
  try {
    const saved = localStorage.getItem(key);
    if (!id && saved && requestIdPattern.test(saved)) id = saved;
  } catch {
    // Keep retries stable in memory while this page is open.
  }
  id ??= 'guest-' + crypto.randomUUID();
  attempts.set(key, id);
  try {
    localStorage.setItem(key, id);
  } catch {
    // The memory entry still protects retries on this page.
  }
  return { key, id };
}

const bookingMessages = {
  NOT_ENABLED: '現在、ご予約を受け付けていません。',
  VALIDATION_ERROR: '宿泊日と客室タイプをご確認ください。',
  SIGN_IN_REQUIRED: 'ご予約には ChatGPT でのサインインが必要です。',
  SESSION_REQUIRED: 'ページを再読み込みしてから、もう一度お試しください。',
  IDEMPOTENCY_CONFLICT: '予約内容が一致しません。最近のご予約をご確認ください。',
  CUSTOMER_ALREADY_BOOKED: 'このご予約はすでに登録されています。最近のご予約をご確認ください。',
  RATE_LIMITED: 'しばらく時間をおいてから、もう一度お試しください。',
};

async function requestBooking(path, requestId, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(15_000),
      ...options,
    });
  } catch {
    throw new Error('通信が途切れました。同じ内容でもう一度お試しください。');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(bookingMessages[data?.error?.code] || '現在、予約情報を確認できません。しばらくしてからお試しください。');
  }
  if (!data || data.request_id !== requestId || typeof data.booking_id !== 'string'
      || typeof data.check_in !== 'string' || typeof data.check_out !== 'string'
      || !roomNames.has(data.room_type) || !Number.isFinite(data.amount_jpy)) {
    throw new Error('予約結果を確認できませんでした。同じ内容でもう一度お試しください。');
  }
  return data;
}

function bookingDetails(booking) {
  const number = document.createElement('span');
  number.className = 'reservation-id';
  number.textContent = '予約番号 ' + booking.booking_id;
  const terms = document.createElement('span');
  terms.className = 'reservation-terms';
  terms.textContent = booking.check_in.replaceAll('-', '/') + ' 〜 ' + booking.check_out.replaceAll('-', '/')
    + ' ／ ' + roomNames.get(booking.room_type) + ' ／ ' + money.format(booking.amount_jpy);
  return [number, terms];
}

function showResult(state, message, booking) {
  result.dataset.state = state;
  result.hidden = false;
  result.textContent = message;
  if (booking) result.append(...bookingDetails(booking));
}

async function refreshHistory() {
  if (!canBook) {
    historyStatus.textContent = 'サインイン後に、最近のご予約を確認できます。';
    return;
  }
  const version = ++refreshVersion;
  refresh.hidden = recentIds.length === 0;
  if (recentIds.length === 0) {
    historyStatus.textContent = 'このブラウザーでのご予約はまだありません。';
    return;
  }
  refresh.disabled = true;
  historyStatus.textContent = 'ご予約を確認しています…';
  const lookups = await Promise.allSettled(recentIds.map(id => (
    requestBooking('/api/v1/demo-bookings/' + encodeURIComponent(id), id)
  )));
  if (version !== refreshVersion) return;

  const rows = lookups.filter(lookup => lookup.status === 'fulfilled');
  history.replaceChildren(...rows.map(({ value }) => {
    const item = document.createElement('li');
    const title = document.createElement('b');
    title.textContent = '予約確定';
    item.append(title, ...bookingDetails(value));
    return item;
  }));
  history.hidden = rows.length === 0;
  historyStatus.textContent = rows.length < lookups.length
    ? '確認できない予約があります。時間をおいて履歴を更新してください。'
    : 'このブラウザーでのご予約です。';
  refresh.disabled = false;
}

const today = new Date();
checkIn.min = dateValue(today);
today.setDate(today.getDate() + 7);
checkIn.value = dateValue(today);
today.setDate(today.getDate() + 1);
checkOut.value = dateValue(today);
restoreBookingSelection();
updateDates();

checkIn.addEventListener('input', updateDates);
checkOut.addEventListener('input', updateDates);
signIn.addEventListener('click', () => {
  try {
    sessionStorage.setItem(draftKey, JSON.stringify(bookingSelection()));
  } catch {
    // Signing in still works when browser storage is unavailable.
  }
});
for (const link of document.querySelectorAll('[data-room]')) {
  link.addEventListener('click', () => {
    room.value = link.dataset.room;
  });
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  updateDates();
  if (submit.disabled || !form.reportValidity()) return;
  if (!canBook) {
    showResult('error', bookingMessages.SIGN_IN_REQUIRED);
    signIn.focus();
    return;
  }
  submit.disabled = true;
  form.setAttribute('aria-busy', 'true');
  showResult('pending', 'ご予約を登録しています…');
  try {
    const payload = bookingSelection();
    const { key, id } = await bookingAttempt(payload);
    const booked = await requestBooking('/api/v1/demo-bookings', id, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': id },
      body: JSON.stringify({ ...payload, request_id: id }),
    });
    rememberBooking(booked.request_id);
    try {
      localStorage.removeItem(key);
    } catch {
      // Recent lookups and repeat submissions can still use the verified ID.
    }
    showResult('success', 'ご予約が確定しました。', booked);
    refreshHistory();
  } catch (error) {
    showResult('error', error.message);
  } finally {
    form.removeAttribute('aria-busy');
    submit.disabled = false;
  }
});

refresh.addEventListener('click', refreshHistory);
refreshHistory();
