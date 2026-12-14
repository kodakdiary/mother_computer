import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { createBooking, findBooking, getCompetitionStats } from '../src/booking-core.mjs';
import {
  legacyReservationConfirmation, legacyReservationPreflight, withLegacySingleLane,
} from '../src/legacy-booking-workload.mjs';

const data = {
  run_id: 'preview',
  request_id: 'training-001',
  customer_id: 'customer-001',
  check_in: '2026-12-14',
  check_out: '2026-12-15',
  room_type: 'standard',
};

const competitionSleeps = [700, ...Array(8).fill(250), 550, 350];

const migrations = [
  '0000_bookings.sql',
  '0001_preview_bookings.sql',
  '0002_preview_account_rate.sql',
  '0003_guest_contact.sql',
].map(name => readFileSync(new URL('../drizzle/' + name, import.meta.url), 'utf8'));

test('competition legacy workload delays each of the eight redundant reads by 250 ms', async () => {
  const calls = [];
  const channel = 'competition';
  const repository = {
    async findByRunAndRequest(...args) { calls.push(['request', ...args]); },
    async customerExists(...args) { calls.push(['customer', ...args]); },
  };
  const sleep = async ms => { calls.push(['sleep', ms]); };
  await legacyReservationPreflight({ repository, channel, data, sleep });
  await legacyReservationConfirmation({ data, amountJpy: 10_000, sleep });
  const readRound = [
    ['sleep', 250],
    ['request', channel, data.run_id, data.request_id],
    ['sleep', 250],
    ['customer', channel, data.run_id, data.customer_id],
  ];
  assert.deepEqual(calls, [
    ['sleep', 700],
    ...Array.from({ length: 4 }, () => readRound).flat(),
    ['sleep', 550],
    ['sleep', 350],
  ]);
});

test('legacy lane rejects an eighth operation and releases six waiters in FIFO order', async () => {
  const first = Promise.withResolvers();
  const started = [];
  const tasks = Array.from({ length: 8 }, (_, index) => withLegacySingleLane(async () => {
    started.push(index);
    if (index === 0) await first.promise;
    return index;
  }));
  try {
    const overflow = await Promise.race([tasks[7], setImmediate()]);
    assert.deepEqual(overflow, {
      kind: 'error', status: 503, code: 'BOOKING_QUEUE_FULL', message: 'Please retry later', origin: 'application',
    });
    assert.deepEqual(started, [0]);
  } finally {
    first.resolve();
    await Promise.allSettled(tasks);
  }
  assert.deepEqual(await Promise.all(tasks.slice(0, 7)), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6]);
});

test('an operation exception releases the lane to the queued operation', async () => {
  const first = Promise.withResolvers();
  const failure = new Error('simulated D1 failure');
  const broken = withLegacySingleLane(async () => {
    await first.promise;
    throw failure;
  });
  let nextStarted = false;
  const next = withLegacySingleLane(async () => {
    nextStarted = true;
    return 'queued result';
  });
  const rejection = assert.rejects(broken, error => error === failure);
  try {
    await setImmediate();
    assert.equal(nextStarted, false);
  } finally {
    first.resolve();
    await Promise.allSettled([rejection, next]);
  }
  await rejection;
  assert.equal(await next, 'queued result');
  assert.equal(await withLegacySingleLane(async () => 'lane remains available'), 'lane remains available');
});

test('arrival before cutoff allows queue wait and all legacy phases before the commit clock starts', async t => {
  let currentMs = 800;
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  for (const migration of migrations) database.exec(migration);
  const calls = [];
  const sleeps = [];
  const gate = Promise.withResolvers();
  const occupied = withLegacySingleLane(() => gate.promise);
  const queued = createBooking({
    binding: {
      prepare(sql) {
        calls.push(sql);
        const statement = database.prepare(sql);
        return { bind: (...args) => ({ first: async () => statement.get(...args) ?? null }) };
      },
    },
    input: data,
    idempotencyKey: data.request_id,
    channel: 'competition',
    now: () => currentMs,
    admissionEndMs: 900,
    legacySleep: async ms => {
      sleeps.push(ms);
      currentMs += ms;
    },
  });
  try {
    await setImmediate();
    assert.equal(calls.length, 0);
    currentMs += 200;
  } finally {
    gate.resolve();
    await occupied;
  }
  const result = await queued;
  assert.deepEqual(sleeps, competitionSleeps);
  assert.equal(calls.length, 9);
  assert.match(calls.at(-1), /^INSERT INTO bookings\b/);
  assert.equal(result.status, 201);
  assert.deepEqual(result.commitTiming, { startedAt: 4600, deadlineAt: 4700 });
});

test('booking and isolation contracts include legacy processing without mode settings', async t => {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  for (const migration of migrations) database.exec(migration);
  const sqlCalls = [];
  const sleeps = [];
  const binding = {
    prepare(sql) {
      sqlCalls.push(sql);
      const statement = database.prepare(sql);
      return { bind: (...args) => ({ first: async () => statement.get(...args) ?? null }) };
    },
  };
  const reserve = (channel, input) => createBooking({
    binding, channel, input, idempotencyKey: input.request_id,
    now: () => 1_800_000_000_000,
    legacySleep: async ms => { sleeps.push(ms); },
  });
  const competition = await reserve('competition', data);
  assert.equal(competition.status, 201);
  assert.equal(competition.body.amount_jpy, 10_000);
  assert.deepEqual(sleeps, competitionSleeps);
  assert.equal(sqlCalls.length, 9);
  assert.match(sqlCalls.at(-1), /^\s*INSERT\s+INTO\s+bookings\b/i);

  const retry = await reserve('competition', data);
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body, competition.body);
  const conflict = await reserve('competition', { ...data, room_type: 'suite' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
  const duplicate = await reserve('competition', { ...data, request_id: 'training-002' });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.code, 'CUSTOMER_ALREADY_BOOKED');

  const sleepsBeforeGui = sleeps.length;
  const gui = await reserve('preview', { ...data, customer_id: 'guest-test' });
  assert.equal(gui.status, 201);
  assert.deepEqual(sleeps.slice(sleepsBeforeGui), [700, 550, 350]);
  assert.notEqual(gui.body.booking_id, competition.body.booking_id);
  assert.equal(gui.body.run_id, undefined);
  assert.equal(gui.body.customer_id, undefined);
  assert.deepEqual(await findBooking({ binding, channel: 'preview', requestId: data.request_id }), gui.body);
  const stats = await getCompetitionStats({ binding, runId: data.run_id });
  assert.equal(stats.confirmed_count, 1);
  assert.equal(stats.displayed_revenue_jpy, 10_000);

  const workBefore = [sqlCalls.length, sleeps.length];
  const invalid = await reserve('competition', { ...data, check_out: data.check_in });
  assert.equal(invalid.kind, 'invalid');
  assert.deepEqual([sqlCalls.length, sleeps.length], workBefore);
});
