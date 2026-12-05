/**
 * Pure idempotency rules shared by the state, fleet and board stores: what binds a stored key to its first request, when a replay
 * matches, and when a stored key is old enough to be removed. No database, environment or ambient clock.
 */
import { createHash } from "node:crypto";

/** Retention of idempotency rows, in days; 0 turns the cleanup off. */
export const DEFAULT_IDEMPOTENCY_TTL_DAYS = 7;
export const IDEMPOTENCY_TTL_DISABLED = 0;
export const MAX_IDEMPOTENCY_TTL_DAYS = 3650;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The cleanup runs at most once per interval and process, and removes at most one batch of rows each time. */
export const IDEMPOTENCY_PURGE_INTERVAL_MS = 60 * 60 * 1000;
export const IDEMPOTENCY_PURGE_BATCH = 500;
/** After a failed cleanup pass none is started for at least this long, however many writes arrive. */
export const IDEMPOTENCY_PURGE_BACKOFF_MS = 60 * 1000;

/** Message of a key that is replayed with another principal or payload than the request that first used it. */
export const IDEMPOTENCY_MISMATCH_MESSAGE = "Idempotency key was already used with a different request";

/** Stable SHA-256 digest of the parts that identify a request (caller identity and payload). */
export const requestDigest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** How a replayed key relates to the stored one. */
export const REPLAY = Object.freeze({ MATCH: "match", MISMATCH: "mismatch" });

/**
 * Compare a stored row with the current request. A value the stored row does not have (a row written before the principal and the
 * digest were recorded) or the caller does not supply counts as matching, so such rows replay exactly as they always did.
 */
export const classifyReplay = (stored, principal, digest) => {
  const principalDiffers = stored.principal != null && principal != null && stored.principal !== principal;
  const digestDiffers = stored.digest != null && digest != null && stored.digest !== digest;
  return principalDiffers || digestDiffers ? REPLAY.MISMATCH : REPLAY.MATCH;
};

/** True when the TTL setting turns cleanup on. */
export const isRetentionEnabled = (ttlDays) => ttlDays !== IDEMPOTENCY_TTL_DISABLED;

/** Rows stored before this epoch millisecond are older than the TTL. */
export const retentionCutoff = (nowMs, ttlDays) => nowMs - ttlDays * MS_PER_DAY;

/** True while the last failed purge pass (at `failedAtMs`, undefined when none failed) is less than the back-off ago at `nowMs`. */
export const isPurgeBackedOff = (failedAtMs, nowMs) => failedAtMs !== undefined && nowMs - failedAtMs < IDEMPOTENCY_PURGE_BACKOFF_MS;

/** True when a purge ran at least one interval ago (or never) at `nowMs`. */
export const isPurgeDue = (lastPurgeMs, nowMs) => lastPurgeMs === undefined || nowMs - lastPurgeMs >= IDEMPOTENCY_PURGE_INTERVAL_MS;
