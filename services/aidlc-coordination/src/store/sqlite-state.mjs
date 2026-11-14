/**
 * SQLite persistence adapter for the canonical lifecycle state: SQL and transaction scripts only.
 * Decisions (integrity, lead policy, gate rules) come from the pure domain modules.
 */
import { resolve } from "node:path";
import { emptyState } from "../lifecycle-core.mjs";
import { GATE_CHECKPOINT_STATUS, STATE_COMMAND, STATE_OPERATION, TASK_STATUS } from "../constants/index.mjs";
import {
  FINGERPRINT_STATUS,
  RevisionConflict,
  applyStateCommand,
  assertApplyPreconditions,
  assertGateDecisionPreconditions,
  assertLeadTransitions,
  assertNotLegacyKey,
  assertSnapshotPreconditions,
  classifyFingerprint,
  emptyIndex,
  rejectLeadApprovals,
  requestHash,
  stateMutationResponse,
  upgradeStoredState,
} from "../domain/state-rules.mjs";
import {
  GATE_DECISION,
  approveSnapshot,
  buildSnapshotItem,
  assertCheckpointAllowsDecision,
  rejectSnapshot,
  reviewWithCommit,
  taskDigest,
  validateGateSnapshot,
  verifyFence,
} from "../domain/gates.mjs";
import { STATE_SQLITE_COLUMN_MIGRATIONS, STATE_SQLITE_DDL } from "./schema.mjs";
import { applySqliteSchema, defaultSqlitePath, encode, ensureSqliteColumns, openSqliteDatabase, parse, sqliteRollback } from "./db-helpers.mjs";
import { sqliteGateCheckpointRow, sqliteGateSnapshotRow, sqliteConsumeCheckpoint } from "./state-tables.mjs";
import { sqliteHasPendingGitOperationIfPresent, sqliteReadFleet, sqliteReadFleetIfPresent } from "./fleet-tables.mjs";

const SELECT_WORKSPACE = "SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = ?";
const GATE_INBOX_SQL =
  "SELECT id,task_id AS taskId,gate,state_revision AS stateRevision,task_digest AS taskDigest,integration_commit AS integrationCommit," +
  "review_text AS reviewText,created_at AS createdAt FROM state_gate_snapshots WHERE workspace=? ORDER BY created_at DESC,id DESC LIMIT 100";
const CHECKPOINT_CHANGED_MESSAGE = "checkpoint changed before fenced side effect";

const snapshot = (row) => ({
  workspace: row.workspace,
  revision: Number(row.revision),
  state: upgradeStoredState(parse(row.state)),
  index: parse(row.task_index),
  updatedAt: row.updated_at,
});

const checkRequestFingerprint = (db, workspace, key, principal, operation, payload) => {
  if (!principal) return;
  const digest = requestHash(principal, operation, payload);
  const row = db.prepare("SELECT digest FROM state_request_fingerprints WHERE workspace=? AND idempotency_key=?").get(workspace, key);
  if (classifyFingerprint(row ? row.digest : undefined, digest) === FINGERPRINT_STATUS.MATCH) return;
  assertNotLegacyKey(db.prepare("SELECT 1 FROM state_idempotency WHERE workspace=? AND idempotency_key=?").get(workspace, key));
  db.prepare("INSERT INTO state_request_fingerprints VALUES (?,?,?)").run(workspace, key, digest);
};

/** Canonical lifecycle state repository backed by SQLite. */
export class SqliteStateRepository {
  constructor(filename = defaultSqlitePath()) {
    this.db = openSqliteDatabase(filename);
    applySqliteSchema(this.db, STATE_SQLITE_DDL);
    ensureSqliteColumns(this.db, STATE_SQLITE_COLUMN_MIGRATIONS);
  }

  #ensure(workspace) {
    const now = new Date().toISOString();
    this.db
      .prepare("INSERT OR IGNORE INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES (?, 0, ?, ?, ?)")
      .run(workspace, encode(emptyState()), encode(emptyIndex(0)), now);
  }

  #cachedResponse(workspace, idempotencyKey) {
    const cached = this.db.prepare("SELECT response FROM state_idempotency WHERE workspace=? AND idempotency_key=?").get(workspace, idempotencyKey);
    return cached ? parse(cached.response) : undefined;
  }

  async get(workspace) {
    this.#ensure(workspace);
    return snapshot(this.db.prepare(SELECT_WORKSPACE).get(workspace));
  }

  async eventsSince(workspace, cursor = 0) {
    this.#ensure(workspace);
    return this.db
      .prepare("SELECT id, revision, command, recorded_at FROM state_events WHERE workspace = ? AND id > ? ORDER BY id ASC LIMIT 100")
      .all(workspace, cursor)
      .map((row) => ({ cursor: row.id, revision: row.revision, command: parse(row.command), recordedAt: row.recorded_at }));
  }

  async apply(workspace, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, principal) {
    assertApplyPreconditions(expectedRevision, idempotencyKey, clientProjectRoot);
    const actionRoot = resolve(clientProjectRoot);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#ensure(workspace);
      if (leadEpoch !== undefined) {
        verifyFence(sqliteReadFleet(this.db, workspace), command.taskId, leadEpoch, leadOwnerToken);
        if (sqliteHasPendingGitOperationIfPresent(this.db, workspace, command.taskId)) throw new Error("pending Git operation requires reconciliation");
      }
      const operationPayload = { expectedRevision, command, clientProjectRoot, leadEpoch, leadOwnerToken };
      checkRequestFingerprint(this.db, workspace, idempotencyKey, principal, STATE_OPERATION.APPLY, operationPayload);
      const stored = this.#cachedResponse(workspace, idempotencyKey);
      if (stored) {
        this.db.exec("COMMIT");
        return stored;
      }
      const current = snapshot(this.db.prepare(SELECT_WORKSPACE).get(workspace));
      if (current.revision !== expectedRevision) throw new RevisionConflict(current);
      const next = applyStateCommand(current, command);
      if (leadEpoch !== undefined) {
        rejectLeadApprovals(current.state, next.state);
        assertLeadTransitions(current.state, next.state);
      }
      const { revision, updatedAt, response } = stateMutationResponse(workspace, current, next, actionRoot);
      this.db
        .prepare("UPDATE state_workspaces SET revision = ?, state = ?, task_index = ?, updated_at = ? WHERE workspace = ?")
        .run(revision, encode(next.state), encode(next.index), updatedAt, workspace);
      if (leadEpoch !== undefined) {
        const checkpointId = sqliteReadFleet(this.db, workspace).leads?.[command.taskId]?.checkpointSnapshotId;
        if (checkpointId) sqliteConsumeCheckpoint(this.db, workspace, command.taskId, checkpointId, CHECKPOINT_CHANGED_MESSAGE);
      }
      this.db
        .prepare("INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at) VALUES (?, ?, ?, ?, ?)")
        .run(workspace, revision, idempotencyKey, encode(command), updatedAt);
      this.db.prepare("INSERT INTO state_idempotency (workspace, idempotency_key, response) VALUES (?, ?, ?)").run(workspace, idempotencyKey, encode(response));
      this.db.exec("COMMIT");
      return response;
    } catch (error) {
      sqliteRollback(this.db);
      throw error;
    }
  }

  async gateInbox(workspace) {
    const current = await this.get(workspace);
    return this.db
      .prepare(GATE_INBOX_SQL)
      .all(workspace)
      .filter(
        (item) => current.state.tasks[item.taskId]?.status === TASK_STATUS.BLOCKED_ON_USER && item.taskDigest === taskDigest(current.state.tasks[item.taskId]),
      )
      .map((item) => ({ ...item, currentRevision: current.revision }));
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
    assertSnapshotPreconditions(idempotencyKey);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#ensure(workspace);
      if (leadEpoch !== undefined) verifyFence(sqliteReadFleet(this.db, workspace), taskId, leadEpoch, leadOwnerToken);
      const operationPayload = { expectedRevision, taskId, gate, reviewText, leadEpoch, integrationCommit, leadOwnerToken, checkpoint };
      checkRequestFingerprint(this.db, workspace, idempotencyKey, principal, STATE_OPERATION.GATE_SNAPSHOT_PUT, operationPayload);
      const cached = this.#cachedResponse(workspace, idempotencyKey);
      if (cached) {
        this.db.exec("COMMIT");
        return cached;
      }
      const current = snapshot(this.db.prepare("SELECT * FROM state_workspaces WHERE workspace=?").get(workspace));
      if (current.revision !== expectedRevision) throw new RevisionConflict(current);
      if (checkpoint) {
        const prior = this.db.prepare("SELECT status FROM state_gate_checkpoints WHERE workspace=? AND task_id=?").get(workspace, taskId);
        if (prior?.status === GATE_CHECKPOINT_STATUS.APPROVED) throw new Error("approved checkpoint must be reconciled before replacement");
      }
      const boundReviewText = reviewWithCommit(gate, reviewText, integrationCommit);
      validateGateSnapshot(current, taskId, gate, boundReviewText, integrationCommit);
      const item = buildSnapshotItem(workspace, taskId, gate, current, boundReviewText, integrationCommit);
      this.db
        .prepare("INSERT OR IGNORE INTO state_gate_snapshots VALUES (?,?,?,?,?,?,?,?,?)")
        .run(item.id, workspace, taskId, gate, current.revision, item.taskDigest, item.integrationCommit, boundReviewText, item.createdAt);
      item.createdAt = this.db.prepare("SELECT created_at FROM state_gate_snapshots WHERE id=?").get(item.id).created_at;
      if (checkpoint) {
        this.db
          .prepare(
            "INSERT INTO state_gate_checkpoints " +
              "(workspace,task_id,snapshot_id,gate,task_digest,state_revision,integration_commit,status,approval_revision,phase) " +
              "VALUES (?,?,?,?,?,?,?,'pending',NULL,?) ON CONFLICT(workspace,task_id) DO UPDATE SET " +
              "snapshot_id=excluded.snapshot_id,gate=excluded.gate,task_digest=excluded.task_digest," +
              "state_revision=excluded.state_revision,integration_commit=excluded.integration_commit,status='pending'," +
              "approval_revision=NULL,phase=excluded.phase",
          )
          .run(workspace, taskId, item.id, gate, item.taskDigest, current.revision, item.integrationCommit, current.state.tasks[taskId].phase);
      }
      this.db.prepare("INSERT INTO state_idempotency VALUES (?,?,?)").run(workspace, idempotencyKey, encode(item));
      this.db.exec("COMMIT");
      return item;
    } catch (error) {
      sqliteRollback(this.db);
      throw error;
    }
  }

  async gateCheckpoint(workspace, taskId) {
    return (
      this.db
        .prepare(
          "SELECT snapshot_id AS snapshotId, gate, phase, task_digest AS taskDigest, state_revision AS stateRevision, " +
            "integration_commit AS integrationCommit, status, approval_revision AS approvalRevision FROM state_gate_checkpoints " +
            "WHERE workspace=? AND task_id=?",
        )
        .get(workspace, taskId) ?? null
    );
  }

  /** Shared transaction script of approveGate and rejectGate; `decide` produces the mutation and `finish` records the checkpoint outcome. */
  #decideGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, clientProjectRoot, principal, spec) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#ensure(workspace);
      checkRequestFingerprint(this.db, workspace, idempotencyKey, principal, spec.operation, spec.payload);
      const cached = this.#cachedResponse(workspace, idempotencyKey);
      if (cached) {
        this.db.exec("COMMIT");
        return cached;
      }
      const current = snapshot(this.db.prepare("SELECT * FROM state_workspaces WHERE workspace=?").get(workspace));
      if (current.revision !== expectedRevision) throw new RevisionConflict(current);
      const gateSnapshot = sqliteGateSnapshotRow(this.db, workspace, gateSnapshotId);
      const checkpointRow = sqliteGateCheckpointRow(this.db, workspace, taskId);
      const managed = sqliteReadFleetIfPresent(this.db, workspace)?.supervisors?.[taskId];
      assertCheckpointAllowsDecision(managed, checkpointRow, gateSnapshotId, spec.decision);
      const next = spec.decide(current, gateSnapshot);
      const { revision, updatedAt, response } = stateMutationResponse(workspace, current, next, resolve(clientProjectRoot));
      this.db
        .prepare("UPDATE state_workspaces SET revision=?,state=?,task_index=?,updated_at=? WHERE workspace=?")
        .run(revision, encode(next.state), encode(next.index), updatedAt, workspace);
      spec.finish(revision);
      this.db
        .prepare("INSERT INTO state_events (workspace,revision,idempotency_key,command,recorded_at) VALUES (?,?,?,?,?)")
        .run(workspace, revision, idempotencyKey, encode(spec.event), updatedAt);
      this.db.prepare("INSERT INTO state_idempotency VALUES (?,?,?)").run(workspace, idempotencyKey, encode(response));
      this.db.exec("COMMIT");
      return response;
    } catch (error) {
      sqliteRollback(this.db);
      throw error;
    }
  }

  async approveGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, source, clientProjectRoot, integrationCommit, principal) {
    assertGateDecisionPreconditions(idempotencyKey, clientProjectRoot, GATE_DECISION.APPROVE);
    return this.#decideGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, clientProjectRoot, principal, {
      operation: STATE_OPERATION.GATE_APPROVE,
      payload: { expectedRevision, taskId, gateSnapshotId, source, clientProjectRoot, integrationCommit },
      decision: GATE_DECISION.APPROVE,
      decide: (current, gateSnapshot) => approveSnapshot(current, gateSnapshot, taskId, source, integrationCommit),
      finish: (revision) =>
        this.db
          .prepare(
            "UPDATE state_gate_checkpoints SET status='approved',approval_revision=? WHERE workspace=? AND task_id=? AND snapshot_id=? AND status='pending'",
          )
          .run(revision, workspace, taskId, gateSnapshotId),
      event: { type: STATE_COMMAND.GATE_APPROVE, taskId, snapshotId: gateSnapshotId, integrationCommit: integrationCommit ?? null },
    });
  }

  async rejectGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, feedback, clientProjectRoot, principal) {
    assertGateDecisionPreconditions(idempotencyKey, clientProjectRoot, GATE_DECISION.REJECT);
    return this.#decideGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, clientProjectRoot, principal, {
      operation: STATE_OPERATION.GATE_REJECT,
      payload: { expectedRevision, taskId, gateSnapshotId, feedback, clientProjectRoot },
      decision: GATE_DECISION.REJECT,
      decide: (current, gateSnapshot) => rejectSnapshot(current, gateSnapshot, taskId, feedback, gateSnapshotId),
      finish: (revision) =>
        this.db
          .prepare("UPDATE state_gate_checkpoints SET status='rejected' WHERE workspace=? AND task_id=? AND snapshot_id=? AND status='pending'")
          .run(workspace, taskId, gateSnapshotId),
      event: { type: STATE_COMMAND.GATE_REJECT, taskId, snapshotId: gateSnapshotId },
    });
  }

  close() {
    this.db.close();
  }
}
