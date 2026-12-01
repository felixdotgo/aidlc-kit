/**
 * Building blocks shared by the canonical-state use cases: workspace bootstrap, snapshot upgrade, request fingerprints.
 */
import { emptyState } from "../lifecycle-core.mjs";
import {
  FINGERPRINT_STATUS,
  assertNotLegacyKey,
  classifyFingerprint,
  emptyIndex,
  requestHash,
  upgradeStoredState,
} from "../domain/state-rules.mjs";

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

/** Reject reuse of an idempotency key by another principal or payload; record the fingerprint of a first use. */
export const checkRequestFingerprint = async (tx, workspace, key, principal, operation, payload) => {
  if (!principal) return;
  const digest = requestHash(principal, operation, payload);
  const stored = await tx.findFingerprint(workspace, key);
  if (classifyFingerprint(stored, digest) === FINGERPRINT_STATUS.MATCH) return;
  assertNotLegacyKey(await tx.hasIdempotencyKey(workspace, key));
  await tx.putFingerprint(workspace, key, digest);
};

/**
 * Persist a committed mutation: new workspace value, optional checkpoint outcome, event and idempotent response.
 * `afterSave` runs between the workspace write and the event append. `audit` ({ principal, requestId }) is stored with the event.
 */
export const recordMutation = async (tx, { workspace, idempotencyKey, next, mutation, event, afterSave, audit }) => {
  const { revision, updatedAt, response } = mutation;
  await tx.saveWorkspace(workspace, { revision, state: next.state, index: next.index, updatedAt });
  if (afterSave) await afterSave(revision);
  await tx.appendEvent(workspace, revision, idempotencyKey, event, updatedAt, audit);
  await tx.putIdempotent(workspace, idempotencyKey, response);
  return response;
};
