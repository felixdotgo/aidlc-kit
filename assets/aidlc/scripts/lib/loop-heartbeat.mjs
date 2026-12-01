/** Periodic lease renewal for a running worker or lead: serialized renewals that tolerate transient failures. */
import { SERVICE_ERROR_CODE } from "./constants/index.mjs";
import { isTransportError } from "./mcp-client.mjs";

/** Consecutive transient renewal failures tolerated before the turn is aborted. */
export const HEARTBEAT_MAX_TRANSIENT_FAILURES = 3;
/** Intervals the lease must still cover after a failed renewal: the wait for the next attempt plus that attempt's own duration. */
const HEARTBEAT_ATTEMPT_INTERVALS = 2;

/**
 * Whether a renewal failure is only transient: a transport problem (connection failure, timeout, cut body) or a refusal that
 * applied nothing (`RATE_LIMITED`, `UNAVAILABLE`) which the client already retried within its bounded policy.
 * Everything else is a definite answer (lease lost/expired, conflict, authentication, HTTP or RPC error) and is authoritative.
 */
export const isTransientRenewalFailure = (error) =>
  isTransportError(error) || error?.code === SERVICE_ERROR_CODE.RATE_LIMITED || error?.code === SERVICE_ERROR_CODE.UNAVAILABLE;

/**
 * Start a periodic lease renewal. Renewals are serialized. A transient failure is tolerated until
 * `HEARTBEAT_MAX_TRANSIENT_FAILURES` happen in a row (a success resets the count); an authoritative failure, or a failure after which
 * the lease (`leaseMs`; unknown counts as too short) no longer covers two more intervals, is remembered, passed to `onFailure`, and aborts `controller`.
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
  // A transient failure is tolerated only while the lease, counted from when the last successful renewal was SENT, still
  // covers the next attempt and its own duration (two intervals). Without a known lease nothing is tolerated, as before.
  const leaseCoversAnotherAttempt = () => Number.isFinite(leaseMs) && leaseMs - (now() - lastRenewedAt) > HEARTBEAT_ATTEMPT_INTERVALS * intervalMs;
  const abort = (error) => {
    failure = error;
    onFailure?.(error);
    controller.abort(error);
  };
  const tick = async () => {
    // After an abort the lease is still renewed while the work winds down, as before; further failures change nothing.
    if (failure) { try { await renew(); } catch { /* already aborted */ } return; }
    const sentAt = now();
    try {
      await renew();
      consecutive = 0;
      lastRenewedAt = sentAt;
    } catch (error) {
      consecutive += 1;
      const tolerated = isTransientRenewalFailure(error) && consecutive < HEARTBEAT_MAX_TRANSIENT_FAILURES && leaseCoversAnotherAttempt();
      if (!tolerated) abort(error);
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
