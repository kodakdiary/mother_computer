import test from 'node:test';
import assert from 'node:assert/strict';
import { BOOKING_COMMIT_TIMEOUT_MS, BOOKING_TIMEOUT, withBookingDeadline } from '../src/booking-deadline.mjs';

test('the timer settles a hanging commit and disallows further work even if the clock is frozen', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checkDeadline;
  const commit = withBookingDeadline({
    now: () => 1000,
    operation: assertLive => {
      checkDeadline = assertLive;
      return new Promise(() => {});
    },
  });
  await Promise.resolve();
  assert.doesNotThrow(checkDeadline);
  t.mock.timers.tick(BOOKING_COMMIT_TIMEOUT_MS);
  assert.deepEqual(await commit, BOOKING_TIMEOUT);
  assert.throws(checkDeadline, /deadline exceeded/);
});

test('completed and rejected work both clear their timer', async t => {
  const clearTimer = t.mock.method(globalThis, 'clearTimeout');
  const success = { kind: 'success', status: 201 };
  assert.deepEqual(await withBookingDeadline({ now: () => 1000, operation: () => success }), {
    ...success, commitTiming: { startedAt: 1000, deadlineAt: 1100 },
  });
  const unavailable = new Error('injected storage failure');
  await assert.rejects(withBookingDeadline({ now: () => 1000, operation: () => { throw unavailable; } }), unavailable);
  assert.equal(clearTimer.mock.callCount(), 2);
  for (const call of clearTimer.mock.calls) assert.ok(call.arguments[0]);
});
