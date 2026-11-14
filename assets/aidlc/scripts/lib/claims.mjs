// One claim record shape for work-item claims, whichever backend holds them:
// local assignments (assignment-store.mjs) or fleet jobs (coordination service).
// Pure functions only: no I/O, no backend imports.
import { CLAIM_EFFECTIVE_STATE, CLAIM_STATUS, JOB_STATUS } from "./constants/index.mjs";

/** Where a claim is stored. */
export const CLAIM_SOURCE = Object.freeze({ LOCAL: "local", FLEET: "fleet" });

/**
 * One claim state vocabulary: the union of `CLAIM_STATUS` and `JOB_STATUS`.
 * Both backends share leased/reported/uncertain/integrated; `ready` exists
 * only for fleet jobs and `released` only for local assignments.
 */
export const CLAIM_STATE = Object.freeze({ ...CLAIM_STATUS, READY: JOB_STATUS.READY });

/**
 * @typedef {object} Claim
 * @property {string} id assignment id (local) or job id (fleet)
 * @property {string} taskId
 * @property {string} itemId
 * @property {string} workerId
 * @property {string[]} ownedPaths
 * @property {string} state persisted state, a `CLAIM_STATE` value
 * @property {string} effectiveState `state`, or `expired` for a leased claim past its lease
 * @property {string|null} leaseExpiresAt ISO time the lease ends
 * @property {number|null} attempt
 * @property {string|null} commit commit reported by the worker
 * @property {string|null} updatedAt ISO time of the last change
 * @property {number|null} epoch job epoch (fleet only, else null)
 * @property {string} source a `CLAIM_SOURCE` value
 */

/**
 * Display state computed at read time: a leased claim whose lease has ended
 * (or has no readable end for a fleet job) shows as expired.
 * @param {string} state persisted state
 * @param {string|null|undefined} leaseExpiresAt
 * @param {number} now epoch ms
 * @param {boolean} [unreadableIsExpired] treat a missing/invalid time as expired
 */
export function effectiveClaimState(state, leaseExpiresAt, now, unreadableIsExpired = false) {
  if (state !== CLAIM_STATE.LEASED) return state;
  const ends = Date.parse(leaseExpiresAt ?? "");
  const expired = Number.isNaN(ends) ? unreadableIsExpired : ends <= now;
  return expired ? CLAIM_EFFECTIVE_STATE.EXPIRED : state;
}

export const toClaim = Object.freeze({
  /** Normalise a local assignment record. @returns {Claim} */
  fromAssignment(record, now = Date.now()) {
    return {
      id: record.id,
      taskId: record.taskId,
      itemId: record.itemId,
      workerId: record.workerId,
      ownedPaths: record.ownedPaths ?? [],
      state: record.state,
      effectiveState: effectiveClaimState(record.state, record.leaseExpiresAt, now),
      leaseExpiresAt: record.leaseExpiresAt ?? null,
      attempt: record.attempt ?? null,
      commit: record.commit ?? null,
      updatedAt: record.updatedAt ?? null,
      epoch: null,
      source: CLAIM_SOURCE.LOCAL,
    };
  },
  /** Normalise a fleet job. @returns {Claim} */
  fromJob(job, now = Date.now()) {
    return {
      id: job.id,
      taskId: job.taskId,
      itemId: job.itemId,
      workerId: job.workerId,
      ownedPaths: job.ownedPaths ?? [],
      state: job.state,
      effectiveState: effectiveClaimState(job.state, job.expiresAt, now, true),
      leaseExpiresAt: job.expiresAt ?? null,
      attempt: job.attempt ?? null,
      commit: job.commitSha ?? null,
      updatedAt: job.updatedAt ?? null,
      epoch: job.epoch ?? null,
      source: CLAIM_SOURCE.FLEET,
    };
  },
});

/** English wording of a lease length, e.g. 300000 -> "5 minutes". */
export function formatLeaseDuration(ms) {
  if (ms >= 60000 && ms % 60000 === 0) return `${ms / 60000} minute${ms === 60000 ? "" : "s"}`;
  const seconds = Math.round(ms / 1000);
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}
