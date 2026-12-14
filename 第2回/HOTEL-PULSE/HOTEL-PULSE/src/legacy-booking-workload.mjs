// Bounded workload for isolated HOTEL-PULSE training environments.
const QUEUE_LIMIT = 6;
const QUEUE_POLL_MS = 25;
const QUEUE_WAIT_LIMIT_MS = 30_000;
const REDUNDANT_READ_ROUNDS = 4;
const SIMULATED_D1_READ_LATENCY_MS = 250;
const SLEEP_PHASE_MS = Object.freeze([700, 550, 350]);
const ROOM_TYPES = ['standard', 'deluxe', 'suite'];

// The queue and lane belong to a single Worker isolate.
let laneBusy = false;
const waiters = [];

function defaultSleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function discardExpiredWaiters(now) {
  while (waiters.length && waiters[0].expiresAt <= now) waiters.shift();
}

async function acquireSingleLane() {
  const now = Date.now();
  discardExpiredWaiters(now);
  if (!laneBusy && waiters.length === 0) {
    laneBusy = true;
    return true;
  }
  if (waiters.length >= QUEUE_LIMIT) return false;

  const ticket = { expiresAt: now + QUEUE_WAIT_LIMIT_MS };
  waiters.push(ticket);
  try {
    while (true) {
      const currentTime = Date.now();
      if (currentTime >= ticket.expiresAt) return false;
      discardExpiredWaiters(currentTime);
      if (!laneBusy && waiters[0] === ticket) {
        laneBusy = true;
        return true;
      }
      // Keep the timer in the waiting request's I/O context.
      await defaultSleep(Math.min(QUEUE_POLL_MS, ticket.expiresAt - currentTime));
    }
  } finally {
    const index = waiters.indexOf(ticket);
    if (index !== -1) waiters.splice(index, 1);
  }
}

function legacyJsonNormalization(data) {
  let encoded = JSON.stringify(data);
  for (let iteration = 0; iteration < 320; iteration += 1) {
    const parsed = JSON.parse(encoded);
    encoded = JSON.stringify({
      run_id: parsed.run_id,
      request_id: parsed.request_id,
      customer_id: parsed.customer_id,
      check_in: parsed.check_in,
      check_out: parsed.check_out,
      room_type: parsed.room_type,
    });
  }
  return encoded.length;
}

function legacyInventoryAndPricing(data, amountJpy) {
  const inventory = Array.from({ length: 320 }, (_, index) => ({
    type: ROOM_TYPES[index % ROOM_TYPES.length],
    priority: (index * 37) % 101,
    label: `room-${index}`,
  }));
  let checksum = 0;
  for (let pass = 0; pass < 7; pass += 1) {
    inventory.sort((left, right) => right.priority - left.priority || left.label.localeCompare(right.label));
    const matching = inventory.filter(room => room.type === data.room_type);
    for (const room of matching) {
      const record = inventory.find(candidate => candidate.label === room.label);
      checksum += record.priority;
    }
  }
  for (let repeat = 0; repeat < 120; repeat += 1) {
    const arrival = Date.parse(data.check_in + 'T00:00:00.000Z');
    const departure = Date.parse(data.check_out + 'T00:00:00.000Z');
    const nights = Math.max(0, (departure - arrival) / 86_400_000);
    checksum += nights * amountJpy;
  }
  return checksum;
}

export async function legacyReservationPreflight({ repository, channel, data, sleep = defaultSleep }) {
  const checksum = legacyJsonNormalization(data);
  await sleep(SLEEP_PHASE_MS[0]);
  const simulateReadLatency = channel === 'competition';
  for (let round = 0; round < REDUNDANT_READ_ROUNDS; round += 1) {
    if (simulateReadLatency) await sleep(SIMULATED_D1_READ_LATENCY_MS);
    await repository.findByRunAndRequest(channel, data.run_id, data.request_id);
    if (simulateReadLatency) await sleep(SIMULATED_D1_READ_LATENCY_MS);
    await repository.customerExists(channel, data.run_id, data.customer_id);
  }
  if (!Number.isFinite(checksum)) throw new Error('Invalid normalization checksum');
}

export async function legacyReservationConfirmation({ data, amountJpy, sleep = defaultSleep }) {
  const firstChecksum = legacyInventoryAndPricing(data, amountJpy);
  await sleep(SLEEP_PHASE_MS[1]);
  const secondChecksum = legacyJsonNormalization(data) + legacyInventoryAndPricing(data, amountJpy);
  await sleep(SLEEP_PHASE_MS[2]);
  if (!Number.isFinite(firstChecksum + secondChecksum)) throw new Error('Invalid pricing checksum');
}

export async function withLegacySingleLane(operation, { channel = 'competition' } = {}) {
  if (!(await acquireSingleLane())) {
    const failure = { kind: 'error', status: 503, code: 'TEMPORARILY_UNAVAILABLE', message: 'Please retry later' };
    if (channel === 'preview') return failure;
    return { ...failure, code: 'BOOKING_QUEUE_FULL', origin: 'application' };
  }
  try {
    return await operation();
  } finally {
    laneBusy = false;
  }
}
