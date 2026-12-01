/**
 * Building blocks shared by the canonical-state use cases: workspace bootstrap, snapshot upgrade, request fingerprints.
 */
import { emptyState } from "../lifecycle-core.mjs";
import { emptyIndex, fingerprintMismatchError, legacyKeyError, requestHash, upgradeStoredState } from "../domain/state-rules.mjs";
import { findReplay, recordResult } from "./idempotency.mjs";

export const CHECKPOINT_CHANGED_MESSAGE = "checkpoint changed before fenced side effect";

/** Create the workspace row with an empty state when it does not exist yet. */
export const ensureWorkspace = (tx, workspace) =>
  tx.ensureWorkspace(workspace, { state: emptyState(), index: emptyIndex(0), updatedAt: new Date().toISOString() });

/** Turn a stored workspace row into the current snapshot (stored state upgraded to the current schema). */
export const toCurrent = (row) => ({
  workspace: row.workspace,
  revision: row.revision,
  state: upgradeStoredState(row.state),
  index: row.index,
  updatedAt: row.updatedAt,
});

/** The principal and request digest a state mutation stores with its key; an unauthenticated call has none and is never compared. */
export const requestBinding = (principal, operation, payload) =>
  principal ? { principal, digest: requestHash(principal, operation, payload) } : { principal: undefined, digest: undefined };

/** The stored row of a key under the write lock, or undefined; refuses a key another principal or payload used. */
export const findStateReplay = (tx, workspace, key, binding) =>
  findReplay(tx, { workspace, key, ...binding, mismatchError: fingerprintMismatchError, unboundError: legacyKeyError });

/**
 * Persist a committed mutation: new workspace value, optional checkpoint outcome, event and idempotent response.
 * `afterSave` runs between the workspace write and the event append. `audit` ({ principal, requestId }) is stored with the event.
 */
export const recordMutation = async (tx, { workspace, idempotencyKey, next, mutation, event, afterSave, audit, binding }) => {
  const { revision, updatedAt, response } = mutation;
  await tx.saveWorkspace(workspace, { revision, state: next.state, index: next.index, updatedAt });
  if (afterSave) await afterSave(revision);
  await tx.appendEvent(workspace, revision, idempotencyKey, event, updatedAt, audit);
  await recordResult(tx, { workspace, key: idempotencyKey, ...binding, response });
  return response;
};
