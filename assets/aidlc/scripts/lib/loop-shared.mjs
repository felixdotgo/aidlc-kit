/**
 * Barrel for the pieces shared by the local loop and the fleet loop. Each piece lives in its own module:
 * loop-feedback (pending reviewer feedback), loop-limits (limit sets), loop-heartbeat (lease renewal),
 * loop-worker-prompt (worker footer and completion marker), loop-snapshot (fingerprint, apply, worker commit).
 */
export { pendingFeedback } from "./loop-feedback.mjs";
export { assertLimitSet, boundedInteger, resolveLimitSet } from "./loop-limits.mjs";
export { runWithHeartbeat, startHeartbeat } from "./loop-heartbeat.mjs";
export { hasCompletionMarker, workerInstructionFooter } from "./loop-worker-prompt.mjs";
export { applySnapshotChanges, commitWorkerPaths, snapshotFingerprint } from "./loop-snapshot.mjs";
