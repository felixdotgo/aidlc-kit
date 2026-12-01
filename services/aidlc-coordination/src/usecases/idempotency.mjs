/**
 * The one idempotency helper of the state, fleet and board use cases, and the opportunistic retention of idempotency rows.
 * A use case calls `findReplay` only after it holds the write lock of its store (so two identical concurrent requests are
 * serialised and the second sees the first one's row) and `recordResult` once its write succeeded.
 */
import {
  IDEMPOTENCY_PURGE_BATCH,
  REPLAY,
  classifyReplay,
  isPurgeDue,
  isRetentionEnabled,
  retentionCutoff,
  DEFAULT_IDEMPOTENCY_TTL_DAYS,
} from "../domain/idempotency.mjs";

/** Batches one purge may remove before it leaves the rest to the next write. */
const MAX_PURGE_BATCHES = 4;

/**
 * The stored row of a key, or undefined when the key is new. A stored principal or digest that differs from the supplied one throws
 * the error `mismatchError()` builds; one that is missing on either side matches. `unboundError`, when given, is thrown for a
 * supplied principal replaying a row that recorded no digest at all (a row of an unauthenticated caller).
 */
export const findReplay = async (tx, { workspace, key, principal, digest, mismatchError, unboundError }) => {
  const stored = await tx.getIdempotent(workspace, key);
  if (!stored) return undefined;
  if (unboundError && stored.digest == null && principal != null) throw unboundError();
  if (classifyReplay(stored, principal, digest) === REPLAY.MISMATCH) throw mismatchError();
  return stored;
};

/** Store the result of a committed request under its key, bound to the principal and the payload digest that used it. */
export const recordResult = async (tx, { workspace, key, principal, digest, response }) =>
  tx.putIdempotent(workspace, key, {
    response,
    principal: principal ?? null,
    digest: digest ?? null,
    createdAt: Math.floor(await tx.now()),
  });

/** Remove expired rows in bounded batches; returns true when nothing expired is left. */
const purgeExpired = async (tx, ttlDays) => {
  const cutoff = Math.floor(retentionCutoff(await tx.now(), ttlDays));
  for (let batch = 0; batch < MAX_PURGE_BATCHES; batch += 1) {
    if ((await tx.purgeIdempotent(cutoff, IDEMPOTENCY_PURGE_BATCH)) < IDEMPOTENCY_PURGE_BATCH) return true;
  }
  return false;
};

/**
 * Wrap a write-transaction runner so that, at most once per interval in this process, a committed-bound write transaction also
 * removes idempotency rows older than `ttlDays`. There is no timer and the read runner is left alone. A purge that did not finish
 * is retried by the next write; one that rolled back is not counted.
 */
export const withIdempotencyRetention = (withTransaction, { ttlDays = DEFAULT_IDEMPOTENCY_TTL_DAYS, now = Date.now } = {}) => {
  if (!isRetentionEnabled(ttlDays)) return withTransaction;
  let lastPurge;
  const wrapped = async (work) => {
    const at = now();
    const due = isPurgeDue(lastPurge, at);
    let drained = false;
    const result = await withTransaction(async (tx) => {
      const outcome = await work(tx);
      if (due) drained = await purgeExpired(tx, ttlDays);
      return outcome;
    });
    if (due && drained) lastPurge = at;
    return result;
  };
  wrapped.read = withTransaction.read ?? withTransaction;
  return wrapped;
};
