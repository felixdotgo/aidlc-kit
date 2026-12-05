/**
 * Backend-independent repository facades: method signatures that run one use case per call in one transaction (positional, except
 * the gate snapshot and approval, which take one input object).
 * A SQLite or PostgreSQL repository extends one of these with its connection handling and its withTransaction.
 * The state and fleet facades report each committed write to `onCommit(workspace)` when the app has set it
 * (the workspace_wait notifier); a failed or rolled-back transaction reports nothing.
 */
import { applyState, gateCheckpoint, gateInbox, getState, stateEventsSince, stateRevision } from "./state.mjs";
import { approveGate, putGateSnapshot, rejectGate } from "./state-gates.mjs";
import { applyFleet, fleetRevision, getFleet, getGitOperation, prepareGitOperation, withGitFence } from "./fleet.mjs";
import { applyFeature, readFeatureReady, reconcileJob } from "./fleet-features.mjs";
import { applyBoard, boardEventsSince, getBoard, getThread } from "./board.mjs";
import { runRead } from "./read-transaction.mjs";
import { withIdempotencyRetention } from "./idempotency.mjs";
import { PAGE_LIMIT } from "../constants/index.mjs";

/** Repository options: `idempotencyTtlDays` (0 disables the cleanup), `now` (its clock) and `log` (where a failed purge goes); optional. */
const retentionOptions = (options = {}) => ({ ttlDays: options.idempotencyTtlDays, now: options.now, log: options.log });

/**
 * What the three facades share: the write runner with the idempotency cleanup, the read runner, `purgeSettled()` (resolves once no
 * cleanup is running or scheduled; for tests and shutdown) and `closeAfterPurge(close)`, which starts no further cleanup and runs
 * `close` once the one in flight is done (at once, synchronously, when none is).
 */
class RetainingRepository {
  constructor(withTransaction, options) {
    this.withTransaction = withIdempotencyRetention(withTransaction, retentionOptions(options));
    this.withReadTransaction = this.withTransaction.read;
  }

  purgeSettled() {
    return this.withTransaction.purgeSettled?.() ?? Promise.resolve();
  }

  closeAfterPurge(close) {
    const draining = this.withTransaction.stopPurging?.();
    return draining ? draining.then(close) : close();
  }
}

/** Run one write use case in a transaction and, only once it has committed, report the workspace to `facade.onCommit`. */
const committedWrite = async (facade, workspace, useCase) => {
  const outcome = await facade.withTransaction(useCase);
  facade.onCommit?.(workspace);
  return outcome;
};

/** Canonical lifecycle state repository over any WithTransaction (see store/tx.mjs). */
export class StateRepository extends RetainingRepository {
  constructor(withTransaction, options) {
    super(withTransaction, options);
    /** Called with the workspace after each committed write; set by the app, null when nobody listens. */
    this.onCommit = null;
  }

  read(useCase) {
    return runRead(this.withReadTransaction, useCase);
  }

  async get(workspace) {
    return this.read((tx) => getState(tx, { workspace }));
  }

  /** Revision of a workspace alone (a single-column read, no document); 0 when it does not exist, and it never creates the row. */
  async revision(workspace) {
    return this.withReadTransaction((tx) => stateRevision(tx, { workspace }));
  }

  async eventsSince(workspace, cursor = 0) {
    return this.read((tx) => stateEventsSince(tx, { workspace, cursor }));
  }

  async apply(workspace, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, principal, audit) {
    const input = { workspace, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, principal, audit };
    return committedWrite(this, workspace, (tx) => applyState(tx, input));
  }

  async gateInbox(workspace) {
    return this.read((tx) => gateInbox(tx, { workspace }));
  }

  /**
   * `input` is { workspace, expectedRevision, idempotencyKey, taskId, gate, reviewText, leadEpoch, integrationCommit, leadOwnerToken,
   * checkpoint, principal }.
   */
  async putGateSnapshot(input) {
    return committedWrite(this, input.workspace, (tx) => putGateSnapshot(tx, input));
  }

  async gateCheckpoint(workspace, taskId) {
    return this.read((tx) => gateCheckpoint(tx, { workspace, taskId }));
  }

  /**
   * `input` is { workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, source, clientProjectRoot, integrationCommit,
   * principal, audit }.
   */
  async approveGate(input) {
    return committedWrite(this, input.workspace, (tx) => approveGate(tx, input));
  }

  async rejectGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, feedback, clientProjectRoot, principal, audit) {
    const input = { workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, feedback, clientProjectRoot, principal, audit };
    return committedWrite(this, workspace, (tx) => rejectGate(tx, input));
  }
}

/** Fleet repository over any WithTransaction. */
export class FleetRepository extends RetainingRepository {
  constructor(withTransaction, options) {
    super(withTransaction, options);
    /** Called with the workspace after each committed fleet write; set by the app, null when nobody listens. */
    this.onCommit = null;
  }

  read(useCase) {
    return runRead(this.withReadTransaction, useCase);
  }

  async get(workspace) {
    return this.read((tx) => getFleet(tx, { workspace }));
  }

  /** Revision of a fleet workspace alone (a single-column read, no document); 0 when it does not exist, and it never creates the row. */
  async revision(workspace) {
    return this.withReadTransaction((tx) => fleetRevision(tx, { workspace }));
  }

  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command, audit) {
    const input = { workspace, expectedRevision, idempotencyKey, actor, role, command, audit };
    return committedWrite(this, workspace, (tx) => applyFleet(tx, input));
  }

  /** Validate a feature DAG against the canonical tasks and apply it, in one transaction. */
  async applyFeature(workspace, expectedRevision, idempotencyKey, actor, feature, audit) {
    const input = { workspace, expectedRevision, idempotencyKey, actor, feature, audit };
    return committedWrite(this, workspace, (tx) => applyFeature(tx, input));
  }

  /** Dependency-ready items of a feature from the canonical completion state, read in one transaction. */
  async featureReady(workspace, featureId) {
    return this.read((tx) => readFeatureReady(tx, { workspace, featureId }));
  }

  /** Lead-only job reconciliation: the canonical item check and the fleet write share one transaction. */
  async reconcileJob(workspace, expectedRevision, idempotencyKey, actor, jobId, leadEpoch, ownerToken, state, audit) {
    const input = { workspace, expectedRevision, idempotencyKey, actor, jobId, leadEpoch, ownerToken, state, audit };
    return committedWrite(this, workspace, (tx) => reconcileJob(tx, input));
  }

  async prepareGitOperation(input) {
    return this.withTransaction((tx) => prepareGitOperation(tx, input));
  }

  async getGitOperation(input) {
    return this.read((tx) => getGitOperation(tx, input));
  }

  async withGitFence(input, callback) {
    return this.withTransaction((tx) => withGitFence(tx, input, callback));
  }
}

/** Coordination board repository over any WithTransaction. */
export class CoordinationRepository extends RetainingRepository {
  read(useCase) {
    return runRead(this.withReadTransaction, useCase);
  }

  async get(workspace, filters = {}) {
    return this.read((tx) => getBoard(tx, { workspace, filters }));
  }

  async thread(workspace, taskId, cursor = 0, limit = PAGE_LIMIT.DEFAULT) {
    return this.read((tx) => getThread(tx, { workspace, taskId, cursor, limit }));
  }

  async eventsSince(workspace, cursor = 0, filters = {}) {
    return this.read((tx) => boardEventsSince(tx, { workspace, cursor, filters }));
  }

  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command) {
    const input = { workspace, expectedRevision, idempotencyKey, actor, role, command };
    return this.withTransaction((tx) => applyBoard(tx, input));
  }
}
