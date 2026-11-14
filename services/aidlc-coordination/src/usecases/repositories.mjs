/**
 * Backend-independent repository facades: positional method signatures that run one use case per call in one transaction.
 * A SQLite or PostgreSQL repository extends one of these with its connection handling and its withTransaction.
 */
import { applyState, gateCheckpoint, gateInbox, getState, stateEventsSince } from "./state.mjs";
import { approveGate, putGateSnapshot, rejectGate } from "./state-gates.mjs";
import { applyFleet, getFleet, getGitOperation, prepareGitOperation, withGitFence } from "./fleet.mjs";
import { applyBoard, boardEventsSince, getBoard, getThread } from "./board.mjs";
import { PAGE_LIMIT } from "../constants/index.mjs";

/** Canonical lifecycle state repository over any WithTransaction (see store/tx.mjs). */
export class StateRepository {
  constructor(withTransaction) {
    this.withTransaction = withTransaction;
  }

  async get(workspace) {
    return this.withTransaction((tx) => getState(tx, { workspace }));
  }

  async eventsSince(workspace, cursor = 0) {
    return this.withTransaction((tx) => stateEventsSince(tx, { workspace, cursor }));
  }

  async apply(workspace, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, principal) {
    const input = { workspace, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, principal };
    return this.withTransaction((tx) => applyState(tx, input));
  }

  async gateInbox(workspace) {
    return this.withTransaction((tx) => gateInbox(tx, { workspace }));
  }

  async putGateSnapshot(
    workspace,
    expectedRevision,
    idempotencyKey,
    taskId,
    gate,
    reviewText,
    leadEpoch,
    integrationCommit,
    leadOwnerToken,
    checkpoint = false,
    principal,
  ) {
    const input = {
      workspace,
      expectedRevision,
      idempotencyKey,
      taskId,
      gate,
      reviewText,
      leadEpoch,
      integrationCommit,
      leadOwnerToken,
      checkpoint,
      principal,
    };
    return this.withTransaction((tx) => putGateSnapshot(tx, input));
  }

  async gateCheckpoint(workspace, taskId) {
    return this.withTransaction((tx) => gateCheckpoint(tx, { workspace, taskId }));
  }

  async approveGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, source, clientProjectRoot, integrationCommit, principal) {
    const input = { workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, source, clientProjectRoot, integrationCommit, principal };
    return this.withTransaction((tx) => approveGate(tx, input));
  }

  async rejectGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, feedback, clientProjectRoot, principal) {
    const input = { workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, feedback, clientProjectRoot, principal };
    return this.withTransaction((tx) => rejectGate(tx, input));
  }
}

/** Fleet repository over any WithTransaction. */
export class FleetRepository {
  constructor(withTransaction) {
    this.withTransaction = withTransaction;
  }

  async get(workspace) {
    return this.withTransaction((tx) => getFleet(tx, { workspace }));
  }

  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command) {
    const input = { workspace, expectedRevision, idempotencyKey, actor, role, command };
    return this.withTransaction((tx) => applyFleet(tx, input));
  }

  async prepareGitOperation(input) {
    return this.withTransaction((tx) => prepareGitOperation(tx, input));
  }

  async getGitOperation(input) {
    return this.withTransaction((tx) => getGitOperation(tx, input));
  }

  async withGitFence(input, callback) {
    return this.withTransaction((tx) => withGitFence(tx, input, callback));
  }
}

/** Coordination board repository over any WithTransaction. */
export class CoordinationRepository {
  constructor(withTransaction) {
    this.withTransaction = withTransaction;
  }

  async get(workspace, filters = {}) {
    return this.withTransaction((tx) => getBoard(tx, { workspace, filters }));
  }

  async thread(workspace, taskId, cursor = 0, limit = PAGE_LIMIT.DEFAULT) {
    return this.withTransaction((tx) => getThread(tx, { workspace, taskId, cursor, limit }));
  }

  async eventsSince(workspace, cursor = 0, filters = {}) {
    return this.withTransaction((tx) => boardEventsSince(tx, { workspace, cursor, filters }));
  }

  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command) {
    const input = { workspace, expectedRevision, idempotencyKey, actor, role, command };
    return this.withTransaction((tx) => applyBoard(tx, input));
  }
}
