/**
 * The one idempotency helper of the state, fleet and board use cases, and the opportunistic retention of idempotency rows.
 * A use case calls `findReplay` only after it holds the write lock of its store (so two identical concurrent requests are
 * serialised and the second sees the first one's row) and `recordResult` once its write succeeded.
 */
import {
  IDEMPOTENCY_PURGE_BATCH,
  REPLAY,
  classifyReplay,
  isPurgeBackedOff,
  isPurgeDue,
  isRetentionEnabled,
  retentionCutoff,
  DEFAULT_IDEMPOTENCY_TTL_DAYS,
} from "../domain/idempotency.mjs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { LOG_LEVEL_ERROR, writeStderrLine } from "../stderr-log.mjs";

/** The time one purge pass may spend removing batches before it leaves the rest to the next write. */
export const PURGE_TIME_BUDGET_MS = 200;
/** The longest a closing repository waits for the purge pass that is running before it closes the database anyway. */
export const PURGE_DRAIN_TIMEOUT_MS = 2000;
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
const purgeExpired = async (withTransaction, ttlDays, now, isClosing) => {
  const startedAt = now();
  for (;;) {
    if (isClosing()) return false;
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

/** Resolve when `promise` settles or after `ms`, whichever comes first; never rejects. */
const settleWithin = (promise, ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    promise.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });

/**
 * Wrap a write-transaction runner so that, at most once per interval in this process (sooner while a backlog remains), a committed
 * write is followed by a purge of idempotency rows older than `ttlDays`. The purge never runs inside the write and never delays it:
 * the write returns as soon as it has committed, and the purge starts afterwards, detached, in transactions of its own through the same
 * runner (so on SQLite it queues behind the connection's mutex and cannot interleave inside another request's transaction). A failure
 * is logged once per pass through `log` and swallowed, and no new pass starts for IDEMPOTENCY_PURGE_BACKOFF_MS after it. One purge
 * runs at a time per process; a write that finds one running skips it. There is no timer and the read runner is left alone. A pass
 * that did not finish (budget used) leaves the next write due again.
 * The returned runner has `purgeSettled()` (resolves when no purge is running or scheduled) and `stopPurging()`, called when the
 * repository closes: no purge starts afterwards, and it returns a promise for the running one (bounded by PURGE_DRAIN_TIMEOUT_MS),
 * or undefined when none runs.
 */
export const withIdempotencyRetention = (withTransaction, { ttlDays = DEFAULT_IDEMPOTENCY_TTL_DAYS, now = Date.now, log = writeStderrLine } = {}) => {
  if (!isRetentionEnabled(ttlDays)) return withTransaction;
  let lastPurge;
  let failedAt;
  let running = null;
  let closing = false;
  const isClosing = () => closing;
  const pass = async (at) => {
    await yieldToEventLoop();
    if (closing) return;
    try {
      if (await purgeExpired(withTransaction, ttlDays, now, isClosing)) lastPurge = at;
      failedAt = undefined;
    } catch (error) {
      failedAt = at;
      if (!closing) logPurgeFailure(log, error);
    }
  };
  const wrapped = async (work) => {
    const result = await withTransaction(work);
    const at = now();
    if (!running && !closing && isPurgeDue(lastPurge, at) && !isPurgeBackedOff(failedAt, at)) {
      const current = pass(at)
        .catch(() => {})
        .finally(() => {
          if (running === current) running = null;
        });
      running = current;
    }
    return result;
  };
  wrapped.read = withTransaction.read ?? withTransaction;
  wrapped.purgeSettled = () => running ?? Promise.resolve();
  wrapped.stopPurging = () => {
    closing = true;
    return running ? settleWithin(running, PURGE_DRAIN_TIMEOUT_MS) : undefined;
  };
  return wrapped;
};
