/** Periodic lease renewal for a running worker or lead: serialized renewals that tolerate transient failures. */
import { isTransportError } from "./mcp-client.mjs";

/** Consecutive transient renewal failures tolerated before the turn is aborted. */
export const HEARTBEAT_MAX_TRANSIENT_FAILURES = 3;

/**
 * Whether a renewal failure is only a transport problem (connection failure, timeout, cut body).
 * Everything else is a definite answer (lease lost/expired, conflict, authentication, HTTP or RPC error) and is authoritative.
 */
export const isTransientRenewalFailure = (error) => isTransportError(error);

/**
 * Start a periodic lease renewal. Renewals are serialized. A transient failure is tolerated until
 * `HEARTBEAT_MAX_TRANSIENT_FAILURES` happen in a row (a success resets the count); an authoritative failure, or a failure after which
 * the lease (`leaseMs`, when known) has less than one interval left, is remembered, passed to `onFailure`, and aborts `controller`.
 * `now`, `setIntervalFn` and `clearIntervalFn` are injectable for tests.
 * Returns `{ signal, failure(), settled(), stop() }`; `stop()` clears the timer and returns the pending renewal.
 */
export function startHeartbeat(renew, intervalMs, {
  controller = new AbortController(), onFailure, leaseMs, now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval,
} = {}) {
  let failure;
  let consecutive = 0;
  let lastRenewedAt = now();
  let pending = Promise.resolve();
  const leaseNearlyExpired = () => Number.isFinite(leaseMs) && leaseMs - (now() - lastRenewedAt) < intervalMs;
  const abort = (error) => {
    failure = error;
    onFailure?.(error);
    controller.abort(error);
  };
  const tick = async () => {
    // After an abort the lease is still renewed while the work winds down, as before; further failures change nothing.
    if (failure) { try { await renew(); } catch { /* already aborted */ } return; }
    try {
      await renew();
      consecutive = 0;
      lastRenewedAt = now();
    } catch (error) {
      consecutive += 1;
      if (!isTransientRenewalFailure(error) || consecutive >= HEARTBEAT_MAX_TRANSIENT_FAILURES || leaseNearlyExpired()) abort(error);
    }
  };
  const timer = setIntervalFn(() => {
    pending = pending.then(tick);
  }, intervalMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    failure: () => failure,
    settled: () => pending,
    stop: () => {
      clearIntervalFn(timer);
      return pending;
    },
  };
}

/**
 * Run `work(signal)` while renewing a lease; when a renewal failed, throw the error built by `failureError(failure)`.
 * `signal` aborts on an authoritative renewal failure or after repeated transient ones; `options` are `startHeartbeat`'s (`leaseMs`, `now`).
 */
export async function runWithHeartbeat(renew, intervalMs, work, failureError, options = {}) {
  const heartbeat = startHeartbeat(renew, intervalMs, options);
  try {
    const result = await work(heartbeat.signal);
    await heartbeat.settled();
    if (heartbeat.failure()) throw failureError(heartbeat.failure());
    return result;
  } finally {
    await heartbeat.stop();
  }
}
