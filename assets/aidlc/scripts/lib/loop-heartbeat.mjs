/** Periodic lease renewal for a running worker or lead: serialized renewals with first-failure abort. */

/**
 * Start a periodic lease renewal. Renewals are serialized; the first failure is
 * remembered, passed to `onFailure`, and aborts `controller`.
 * Returns `{ signal, failure(), settled(), stop() }`; `stop()` clears the timer and returns the pending renewal.
 */
export function startHeartbeat(renew, intervalMs, { controller = new AbortController(), onFailure } = {}) {
  let failure;
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending.then(() => renew()).catch((error) => {
      failure = error;
      onFailure?.(error);
      controller.abort(error);
    });
  }, intervalMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    failure: () => failure,
    settled: () => pending,
    stop: () => {
      clearInterval(timer);
      return pending;
    },
  };
}

/**
 * Run `work(signal)` while renewing a lease; when a renewal failed, throw the error built by `failureError(failure)`.
 * `signal` aborts on the first renewal failure.
 */
export async function runWithHeartbeat(renew, intervalMs, work, failureError) {
  const heartbeat = startHeartbeat(renew, intervalMs);
  try {
    const result = await work(heartbeat.signal);
    await heartbeat.settled();
    if (heartbeat.failure()) throw failureError(heartbeat.failure());
    return result;
  } finally {
    await heartbeat.stop();
  }
}
