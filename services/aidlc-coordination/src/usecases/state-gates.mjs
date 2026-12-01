/**
 * Gate use cases written once over the StateTx port: review snapshot put, approve and reject.
 */
import { ValidationError } from "../errors.mjs";
import { resolve } from "node:path";
import { GATE_CHECKPOINT_STATUS, STATE_COMMAND, STATE_OPERATION } from "../constants/index.mjs";
import {
  RevisionConflict,
  assertGateDecisionPreconditions,
  assertSnapshotPreconditions,
  stateMutationResponse,
} from "../domain/state-rules.mjs";
import {
  GATE_DECISION,
  approveSnapshot,
  assertCheckpointAllowsDecision,
  buildSnapshotItem,
  rejectSnapshot,
  reviewWithCommit,
  validateGateSnapshot,
  verifyFence,
} from "../domain/gates.mjs";
import { ensureWorkspace, findStateReplay, recordMutation, requestBinding, toCurrent } from "./state-common.mjs";
import { recordResult } from "./idempotency.mjs";

const APPROVED_CHECKPOINT_MESSAGE = "approved checkpoint must be reconciled before replacement";

/** Store a review snapshot of a task at the current revision, optionally as the pending checkpoint of a lead. */
export const putGateSnapshot = async (tx, input) => {
  const { workspace, expectedRevision, idempotencyKey, taskId, gate, reviewText, leadEpoch, integrationCommit, leadOwnerToken, principal } = input;
  const checkpoint = input.checkpoint ?? false;
  assertSnapshotPreconditions(idempotencyKey);
  if (leadEpoch !== undefined) verifyFence(await tx.lockFleet(workspace), taskId, leadEpoch, leadOwnerToken, await tx.now());
  await ensureWorkspace(tx, workspace);
  const row = await tx.lockWorkspace(workspace);
  const operationPayload = { expectedRevision, taskId, gate, reviewText, leadEpoch, integrationCommit, leadOwnerToken, checkpoint };
  const binding = requestBinding(principal, STATE_OPERATION.GATE_SNAPSHOT_PUT, operationPayload);
  const cached = await findStateReplay(tx, workspace, idempotencyKey, binding);
  if (cached) return cached.response;
  const current = toCurrent(row);
  if (current.revision !== expectedRevision) throw new RevisionConflict(current);
  if (checkpoint) {
    const prior = await tx.lockGateCheckpoint(workspace, taskId);
    if (prior?.status === GATE_CHECKPOINT_STATUS.APPROVED) throw new ValidationError(APPROVED_CHECKPOINT_MESSAGE);
  }
  const boundReviewText = reviewWithCommit(gate, reviewText, integrationCommit);
  validateGateSnapshot(current, taskId, gate, boundReviewText, integrationCommit);
  const item = buildSnapshotItem(workspace, taskId, gate, current, boundReviewText, integrationCommit);
  await tx.insertGateSnapshot(workspace, item);
  item.createdAt = await tx.readGateSnapshotCreatedAt(item.id);
  if (checkpoint) await tx.upsertPendingCheckpoint(workspace, taskId, item, current);
  await recordResult(tx, { workspace, key: idempotencyKey, ...binding, response: item });
  return item;
};

/** Shared script of approve and reject; `spec.decide` produces the mutation and `spec.finish` records the checkpoint outcome. */
const decideGate = async (tx, input, spec) => {
  const { workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, clientProjectRoot, principal, audit } = input;
  const fleet = await tx.lockFleetIfPresent(workspace);
  await ensureWorkspace(tx, workspace);
  const row = await tx.lockWorkspace(workspace);
  const binding = requestBinding(principal, spec.operation, spec.payload);
  const cached = await findStateReplay(tx, workspace, idempotencyKey, binding);
  if (cached) return cached.response;
  const current = toCurrent(row);
  if (current.revision !== expectedRevision) throw new RevisionConflict(current);
  const gateSnapshot = await tx.readGateSnapshot(workspace, gateSnapshotId);
  const checkpointRow = await tx.lockGateCheckpoint(workspace, taskId);
  assertCheckpointAllowsDecision(fleet?.supervisors?.[taskId], checkpointRow, gateSnapshotId, spec.decision);
  const next = spec.decide(current, gateSnapshot);
  const mutation = stateMutationResponse(workspace, current, next, resolve(clientProjectRoot));
  return recordMutation(tx, { workspace, idempotencyKey, next, mutation, event: spec.event, afterSave: spec.finish, audit, binding });
};

/** Approve a review snapshot and mark its checkpoint approved. */
export const approveGate = (tx, input) => {
  const { workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, source, clientProjectRoot, integrationCommit } = input;
  assertGateDecisionPreconditions(idempotencyKey, clientProjectRoot, GATE_DECISION.APPROVE);
  return decideGate(tx, input, {
    operation: STATE_OPERATION.GATE_APPROVE,
    payload: { expectedRevision, taskId, gateSnapshotId, source, clientProjectRoot, integrationCommit },
    decision: GATE_DECISION.APPROVE,
    decide: (current, gateSnapshot) => approveSnapshot(current, gateSnapshot, taskId, source, integrationCommit, undefined, input.principal),
    finish: (revision) => tx.markCheckpointApproved(workspace, taskId, gateSnapshotId, revision),
    event: { type: STATE_COMMAND.GATE_APPROVE, taskId, snapshotId: gateSnapshotId, integrationCommit: integrationCommit ?? null },
  });
};

/** Reject a review snapshot with feedback and mark its checkpoint rejected. */
export const rejectGate = (tx, input) => {
  const { workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, feedback, clientProjectRoot } = input;
  assertGateDecisionPreconditions(idempotencyKey, clientProjectRoot, GATE_DECISION.REJECT);
  return decideGate(tx, input, {
    operation: STATE_OPERATION.GATE_REJECT,
    payload: { expectedRevision, taskId, gateSnapshotId, feedback, clientProjectRoot },
    decision: GATE_DECISION.REJECT,
    decide: (current, gateSnapshot) => rejectSnapshot(current, gateSnapshot, taskId, feedback, gateSnapshotId),
    finish: () => tx.markCheckpointRejected(workspace, taskId, gateSnapshotId),
    event: { type: STATE_COMMAND.GATE_REJECT, taskId, snapshotId: gateSnapshotId },
  });
};
