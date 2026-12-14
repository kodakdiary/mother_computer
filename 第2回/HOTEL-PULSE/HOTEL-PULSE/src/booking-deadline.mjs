export const BOOKING_COMMIT_TIMEOUT_MS = 100;

export const BOOKING_TIMEOUT = Object.freeze({
  kind: 'error',
  status: 504,
  code: 'BOOKING_PROCESSING_TIMEOUT',
  message: 'Booking processing deadline exceeded',
  origin: 'application',
});

export async function withBookingDeadline({ operation, now = Date.now }) {
  const startedAt = now();
  const deadlineAt = startedAt + BOOKING_COMMIT_TIMEOUT_MS;
  let expired = false;
  let timer;

  function assertLive() {
    if (expired || now() >= deadlineAt) {
      expired = true;
      throw new Error(BOOKING_TIMEOUT.message);
    }
  }

  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      expired = true;
      resolve(BOOKING_TIMEOUT);
    }, BOOKING_COMMIT_TIMEOUT_MS);
  });
  // The timer bounds the response wait. An in-flight D1 call can still settle later.
  const work = Promise.resolve().then(() => {
    assertLive();
    return operation(assertLive);
  });

  try {
    const outcome = await Promise.race([work, timeout]);
    assertLive();
    return { ...outcome, commitTiming: { startedAt, deadlineAt } };
  } catch (error) {
    if (expired || now() >= deadlineAt) return BOOKING_TIMEOUT;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
