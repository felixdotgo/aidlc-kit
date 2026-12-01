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
import { LOG_LEVEL_ERROR, writeStderrLine } from "../stderr-log.mjs";

/** The time one purge pass may spend removing batches before it leaves the rest to the next write. */
export const PURGE_TIME_BUDGET_MS = 200;
const LOG_EVENT_PURGE_FAILED = "idempotency_purge_failed";
const LOG_MESSAGE_MAX_CHARS = 500;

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

/**
 * Remove expired rows, one batch per transaction of its own, until a batch comes back short (nothing expired is left: returns true)
 * or the time budget is used (returns false, and the next write continues). `now` is the clock the budget is measured on.
 */
const purgeExpired = async (withTransaction, ttlDays, now) => {
  const startedAt = now();
  for (;;) {
    const removed = await withTransaction(async (tx) => tx.purgeIdempotent(Math.floor(retentionCutoff(await tx.now(), ttlDays)), IDEMPOTENCY_PURGE_BATCH));
    if (removed < IDEMPOTENCY_PURGE_BATCH) return true;
    if (now() - startedAt >= PURGE_TIME_BUDGET_MS) return false;
  }
};

const logPurgeFailure = (log, error) =>
  log({
    ts: new Date().toISOString(),
    level: LOG_LEVEL_ERROR,
    event: LOG_EVENT_PURGE_FAILED,
    name: error?.name,
    code: error?.code,
    message: String(error?.message).slice(0, LOG_MESSAGE_MAX_CHARS),
  });

/**
 * Wrap a write-transaction runner so that, at most once per interval in this process (sooner while a backlog remains), a committed
 * write is followed by a purge of idempotency rows older than `ttlDays`. The purge never runs inside the write: it starts after the
 * write has committed, in transactions of its own, and a failure is logged through `log` and swallowed, so it can neither undo nor
 * fail the write. One purge runs at a time per process; a write that finds one running skips it. There is no timer and the read
 * runner is left alone. A purge that did not finish (budget used, failure) leaves the next write due again.
 */
export const withIdempotencyRetention = (withTransaction, { ttlDays = DEFAULT_IDEMPOTENCY_TTL_DAYS, now = Date.now, log = writeStderrLine } = {}) => {
  if (!isRetentionEnabled(ttlDays)) return withTransaction;
  let lastPurge;
  let purging = false;
  const wrapped = async (work) => {
    const result = await withTransaction(work);
    const at = now();
    if (purging || !isPurgeDue(lastPurge, at)) return result;
    purging = true;
    try {
      if (await purgeExpired(withTransaction, ttlDays, now)) lastPurge = at;
    } catch (error) {
      logPurgeFailure(log, error);
    } finally {
      purging = false;
    }
    return result;
  };
  wrapped.read = withTransaction.read ?? withTransaction;
  return wrapped;
};
