/**
 * Canonical lifecycle state use cases written once over the StateTx port: read, event feed and the fenced apply script.
 */
import { ValidationError } from "../errors.mjs";
import { resolve } from "node:path";
import { STATE_OPERATION, TASK_STATUS } from "../constants/index.mjs";
import {
  RevisionConflict,
  applyStateCommand,
  assertApplyPreconditions,
  assertLeadTransitions,
  rejectLeadApprovals,
  stateMutationResponse,
} from "../domain/state-rules.mjs";
import { taskDigest, verifyFence } from "../domain/gates.mjs";
import { CHECKPOINT_CHANGED_MESSAGE, ensureWorkspace, findStateReplay, recordMutation, requestBinding, toCurrent } from "./state-common.mjs";

const PENDING_GIT_OPERATION_MESSAGE = "pending Git operation requires reconciliation";

/** Current snapshot of a workspace (workspace, revision, state, index, updatedAt), the same on every backend. */
export const getState = async (tx, { workspace }) => {
  await ensureWorkspace(tx, workspace);
  return toCurrent(await tx.readWorkspace(workspace));
};

/** Revision of a workspace without loading its document: 0 for a workspace that does not exist (the same as `getState`). */
export const stateRevision = (tx, { workspace }) => tx.readRevision(workspace);

/** Events after a cursor (at most 100). */
export const stateEventsSince = async (tx, { workspace, cursor }) => {
  await ensureWorkspace(tx, workspace);
  const events = await tx.listEvents(workspace, cursor);
  return events.map((row) => ({ cursor: row.id, revision: row.revision, command: row.command, recordedAt: row.recordedAt }));
};

/** Gate snapshots that still match a task waiting on the user. */
export const gateInbox = async (tx, { workspace }) => {
  await ensureWorkspace(tx, workspace);
  const current = toCurrent(await tx.readWorkspace(workspace));
  const items = await tx.listGateSnapshots(workspace);
  return items
    .filter((item) => {
      const task = current.state.tasks[item.taskId];
      return task?.status === TASK_STATUS.BLOCKED_ON_USER && item.taskDigest === taskDigest(task);
    })
    .map((item) => ({ ...item, currentRevision: current.revision }));
};

/** Public view of the gate checkpoint of a task, or null. */
export const gateCheckpoint = (tx, { workspace, taskId }) => tx.readGateCheckpoint(workspace, taskId);

/** Compare-and-swap one state command with idempotent replay, lead fencing and checkpoint consumption. */
export const applyState = async (tx, input) => {
  const { workspace, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, principal, audit } = input;
  assertApplyPreconditions(expectedRevision, idempotencyKey, clientProjectRoot);
  const actionRoot = resolve(clientProjectRoot);
  const fenced = leadEpoch !== undefined;
  if (fenced) {
    const fleet = await tx.lockFleet(workspace);
    verifyFence(fleet, command.taskId, leadEpoch, leadOwnerToken, await tx.now());
    if (await tx.hasPendingGitOperation(workspace, command.taskId)) throw new ValidationError(PENDING_GIT_OPERATION_MESSAGE);
  }
  await ensureWorkspace(tx, workspace);
  const row = await tx.lockWorkspace(workspace);
  const operationPayload = { expectedRevision, command, clientProjectRoot, leadEpoch, leadOwnerToken };
  const binding = requestBinding(principal, STATE_OPERATION.APPLY, operationPayload);
  const stored = await findStateReplay(tx, workspace, idempotencyKey, binding);
  if (stored) return stored.response;
  const current = toCurrent(row);
  if (current.revision !== expectedRevision) throw new RevisionConflict(current);
  const next = applyStateCommand(current, command);
  if (fenced) {
    rejectLeadApprovals(current.state, next.state);
    assertLeadTransitions(current.state, next.state);
  }
  const mutation = stateMutationResponse(workspace, current, next, actionRoot);
  const afterSave = async () => {
    if (!fenced) return;
    const checkpointId = (await tx.readFleet(workspace))?.leads?.[command.taskId]?.checkpointSnapshotId;
    if (checkpointId) await tx.consumeCheckpoint(workspace, command.taskId, checkpointId, CHECKPOINT_CHANGED_MESSAGE);
  };
  return recordMutation(tx, { workspace, idempotencyKey, next, mutation, event: command, afterSave, audit, binding });
};
