/**
 * In-memory request limits per authenticated principal: a token bucket for the request rate and a cap on concurrent long waits.
 * Both take an injectable clock, start no timers, and are disabled by a limit of 0. State lives in the process only.
 */

const MS_PER_MINUTE = 60000;
const MIN_RETRY_AFTER_MS = 1;

/** Default request budget of one principal per minute (also the burst size). */
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 600;
/** Default number of concurrent `workspace_wait` calls of one principal. */
export const DEFAULT_MAX_CONCURRENT_WAITS = 16;
/** How long a refused `workspace_wait` suggests to wait before trying again. */
export const WAIT_RETRY_AFTER_MS = 1000;

/**
 * A token bucket per key. The bucket holds up to `perMinute` tokens and refills at `perMinute` tokens per minute; it starts full.
 * `take(key, cost)` spends `cost` tokens (default 1): `{ allowed: true }`, or `{ allowed: false, retryAfterMs }` when the bucket holds
 * fewer; a cost above the whole bucket is never allowed.
 */
export const createRateLimiter = ({ perMinute = DEFAULT_RATE_LIMIT_PER_MINUTE, now = Date.now } = {}) => {
  const buckets = new Map();
  const refillPerMs = perMinute / MS_PER_MINUTE;
  const take = (key, cost = 1) => {
    if (perMinute <= 0) return { allowed: true };
    const price = Math.max(1, cost);
    if (price > perMinute) return { allowed: false, retryAfterMs: MS_PER_MINUTE };
    const time = now();
    const bucket = buckets.get(key) ?? { tokens: perMinute, updatedAt: time };
    const elapsed = Math.max(0, time - bucket.updatedAt);
    bucket.tokens = Math.min(perMinute, bucket.tokens + elapsed * refillPerMs);
    bucket.updatedAt = time;
    buckets.set(key, bucket);
    if (bucket.tokens >= price) {
      bucket.tokens -= price;
      return { allowed: true };
    }
    return { allowed: false, retryAfterMs: Math.max(MIN_RETRY_AFTER_MS, Math.ceil((price - bucket.tokens) / refillPerMs)) };
  };
  return { take };
};

/**
 * A cap on concurrent holders per key. `acquire(key)` returns a `release` function (safe to call more than once), or `null`
 * when the key already holds `max`. With `max` 0 the cap is off and `acquire` always succeeds.
 */
export const createConcurrencyGate = ({ max = DEFAULT_MAX_CONCURRENT_WAITS } = {}) => {
  const held = new Map();
  const acquire = (key) => {
    const current = held.get(key) ?? 0;
    if (max > 0 && current >= max) return null;
    held.set(key, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (held.get(key) ?? 1) - 1;
      if (remaining > 0) held.set(key, remaining);
      else held.delete(key);
    };
  };
  return { acquire, held: (key) => held.get(key) ?? 0 };
};
