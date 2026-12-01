/**
 * Responsibility: the lifecycle error type. A `LifecycleError` is an expected failure (reported like a plain `Error`,
 * exit code 1) that also carries a stable machine-readable `code` and an optional `hint`. The message stays the
 * human- and agent-readable text; callers that branch on a failure read `code` instead of matching the message.
 */

/** Codes of lifecycle failures that carry one. Add a code here before throwing it. */
export const LIFECYCLE_ERROR_CODE = Object.freeze(/** @type {const} */ ({
  GATE_NOT_READY: "GATE_NOT_READY",
  UNKNOWN_TASK: "UNKNOWN_TASK",
  STDIN_OPTION_CONFLICT: "STDIN_OPTION_CONFLICT",
}));

export class LifecycleError extends Error {
  /**
   * @param {string} code One of `LIFECYCLE_ERROR_CODE`.
   * @param {string} message Text shown to the caller.
   * @param {{ hint?: string, cause?: unknown }} [options]
   */
  constructor(code, message, { hint, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
    if (hint !== undefined) this.hint = hint;
  }
}
