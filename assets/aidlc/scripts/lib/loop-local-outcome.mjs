/** Pure decisions about a local worker batch: failure text, held versus releasable claims, turn-end verdicts, and result summaries. */

const HELD_REPORTED = "reported, not integrated";
const HELD_CLEANUP_UNCERTAIN = "container cleanup uncertain";
const HELD_RELEASE_FAILED = "release failed: ";

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Failure text plus the underlying command output when present (execFileSync attaches git's stderr, e.g. the
 * `could not apply <commit>` conflict detail), flattened to one line so event and batch-error messages stay deterministic.
 * execFileSync already embeds short stderr into the Error message, so the captured stderr is appended only when the
 * message does not already contain it.
 */
export function reasonOf(error) {
  const message = messageOf(error).replace(/\s+/g, " ").trim();
  const output = error instanceof Error && typeof error.stderr === "string" ? error.stderr.trim().replace(/\s+/g, " ") : "";
  return output && !message.includes(output) ? `${message}: ${output}` : message;
}

/**
 * Why a job's claim must stay held, or null when it can be released. A claim is held when the job reported
 * (successful but unintegrated) or its container cleanup is uncertain. `settled` is the job's `Promise.allSettled` entry.
 */
export function holdReason({ reported, settled }) {
  if (settled.status === "fulfilled" || reported) return HELD_REPORTED;
  if (settled.reason?.cleanupUncertain) return HELD_CLEANUP_UNCERTAIN;
  return null;
}

/** The held entry for a claim whose release call failed. */
export function releaseFailureHold(itemId, error) {
  return { itemId, reason: `${HELD_RELEASE_FAILED}${messageOf(error)}` };
}

/** The failure causes of a batch: every rejected job, then every blocked integration. */
export function batchCauses(rejected, blocked) {
  return [
    ...rejected.map((result) => reasonOf(result.reason)),
    ...blocked.map(({ itemId, message }) => `integration blocked for ${itemId}: ${message}`),
  ];
}

/** The error message of a batch that integrated nothing; `held` entries are `{ itemId, reason }`. */
export function batchFailureMessage({ causes, released, held }) {
  if (!held.length) return `Local worker batch failed: ${causes.join("; ")}; released assignment(s) for retry: ${released.join(", ")}`;
  const heldText = held.map(({ itemId, reason }) => `${itemId} (${reason})`).join(", ");
  return `Local worker batch requires reconciliation: ${causes.join("; ")}; released: ${released.join(", ") || "none"}; still held: ${heldText}`;
}

/** The summary message of a batch that integrated only some of its jobs. */
export function partialSummaryMessage({ integratedCount, totalCount, prepared, results, blocked }) {
  const failed = [
    ...results.map((result, index) => (result.status === "rejected" ? `${prepared[index].job.itemId} (${reasonOf(result.reason)})` : null)).filter(Boolean),
    ...blocked.map(({ itemId, message }) => `${itemId} (${message})`),
  ];
  return `Local worker batch partially integrated: ${integratedCount} of ${totalCount} job(s) integrated; not integrated: ${failed.join("; ")}`;
}

/** Next consecutive-stall count: it grows while the snapshot fingerprint repeats and resets when it changes. */
export function nextStallCount({ fingerprint, previousFingerprint, stalls }) {
  return fingerprint === previousFingerprint ? stalls + 1 : 0;
}

/** After an unfinished turn: the error message when the worker stalled or ran out of turns, else null. */
export function turnLimitFailure({ workerId, stalls, maxStallTurns, turn, maxTurns }) {
  if (stalls >= maxStallTurns) return `Worker ${workerId} stalled`;
  if (turn === maxTurns - 1) return `Worker ${workerId} exceeded turn limit`;
  return null;
}
