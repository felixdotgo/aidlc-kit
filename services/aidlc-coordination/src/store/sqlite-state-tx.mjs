/**
 * SQLite implementation of the StateTx port (see tx.mjs): the SQL of the canonical lifecycle state tables, nothing else.
 */
import { encode, parse, sqliteNowMs } from "./db-helpers.mjs";
import { sqliteConsumeCheckpoint, sqliteGateCheckpointRow, sqliteGateSnapshotRow } from "./state-tables.mjs";
import { sqliteHasPendingGitOperationIfPresent, sqliteReadFleet, sqliteReadFleetIfPresent } from "./fleet-tables.mjs";

const SELECT_WORKSPACE = "SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = ?";
const SELECT_REVISION = "SELECT revision FROM state_workspaces WHERE workspace = ?";
const GATE_INBOX_SQL =
  "SELECT id,task_id AS taskId,gate,state_revision AS stateRevision,task_digest AS taskDigest,integration_commit AS integrationCommit," +
  "review_text AS reviewText,created_at AS createdAt FROM state_gate_snapshots WHERE workspace=? ORDER BY created_at DESC,id DESC LIMIT 100";
const GATE_CHECKPOINT_SQL =
  "SELECT snapshot_id AS snapshotId, gate, phase, task_digest AS taskDigest, state_revision AS stateRevision, " +
  "integration_commit AS integrationCommit, status, approval_revision AS approvalRevision FROM state_gate_checkpoints " +
  "WHERE workspace=? AND task_id=?";
const UPSERT_PENDING_CHECKPOINT_SQL =
  "INSERT INTO state_gate_checkpoints " +
  "(workspace,task_id,snapshot_id,gate,task_digest,state_revision,integration_commit,status,approval_revision,phase) " +
  "VALUES (?,?,?,?,?,?,?,'pending',NULL,?) ON CONFLICT(workspace,task_id) DO UPDATE SET " +
  "snapshot_id=excluded.snapshot_id,gate=excluded.gate,task_digest=excluded.task_digest," +
  "state_revision=excluded.state_revision,integration_commit=excluded.integration_commit,status='pending'," +
  "approval_revision=NULL,phase=excluded.phase";
const MARK_APPROVED_SQL =
  "UPDATE state_gate_checkpoints SET status='approved',approval_revision=? WHERE workspace=? AND task_id=? AND snapshot_id=? AND status='pending'";
const MARK_REJECTED_SQL = "UPDATE state_gate_checkpoints SET status='rejected' WHERE workspace=? AND task_id=? AND snapshot_id=? AND status='pending'";

// A key stored before the digest column existed keeps its digest in state_request_fingerprints; both are removed together.
const SELECT_IDEMPOTENT_SQL =
  "SELECT i.response, i.principal, i.payload_digest, f.digest AS fingerprint FROM state_idempotency i " +
  "LEFT JOIN state_request_fingerprints f ON f.workspace=i.workspace AND f.idempotency_key=i.idempotency_key " +
  "WHERE i.workspace=? AND i.idempotency_key=?";
const INSERT_IDEMPOTENT_SQL =
  "INSERT INTO state_idempotency (workspace, idempotency_key, response, principal, payload_digest, created_at) VALUES (?, ?, ?, ?, ?, ?)";
// Oldest first by created_at (indexed); a row without created_at is never expired. The keys actually deleted come back, so that the
// legacy fingerprints of exactly those keys are removed with them.
const PURGE_IDEMPOTENT_SQL =
  "DELETE FROM state_idempotency WHERE (workspace, idempotency_key) IN " +
  "(SELECT workspace, idempotency_key FROM state_idempotency WHERE created_at < ? ORDER BY created_at LIMIT ?) RETURNING workspace, idempotency_key";
const PURGE_FINGERPRINT_SQL = "DELETE FROM state_request_fingerprints WHERE workspace = ? AND idempotency_key = ?";

const APPEND_EVENT_SQL =
  "INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at, principal, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)";

/** Revision of a workspace that has no row yet. */
const EMPTY_REVISION = 0;

const workspaceRow = (row) => ({
  workspace: row.workspace,
  revision: Number(row.revision),
  state: parse(row.state),
  index: parse(row.task_index),
  updatedAt: row.updated_at,
});

/** Build the StateTx port over an open SQLite connection (inside a transaction opened by the runner). */
export const createSqliteStateTx = (db) => {
  const readWorkspace = async (workspace) => workspaceRow(db.prepare(SELECT_WORKSPACE).get(workspace));
  return {
    now: async () => sqliteNowMs(db),
    lockFleet: async (workspace) => sqliteReadFleet(db, workspace),
    lockFleetIfPresent: async (workspace) => sqliteReadFleetIfPresent(db, workspace),
    readFleet: async (workspace) => sqliteReadFleet(db, workspace),
    hasPendingGitOperation: async (workspace, taskId) => sqliteHasPendingGitOperationIfPresent(db, workspace, taskId),
    ensureWorkspace: async (workspace, initial) => {
      db.prepare("INSERT OR IGNORE INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES (?, 0, ?, ?, ?)").run(
        workspace,
        encode(initial.state),
        encode(initial.index),
        initial.updatedAt,
      );
    },
    hasWorkspace: async (workspace) => db.prepare("SELECT 1 FROM state_workspaces WHERE workspace = ?").get(workspace) !== undefined,
    readWorkspace,
    readRevision: async (workspace) => Number(db.prepare(SELECT_REVISION).get(workspace)?.revision ?? EMPTY_REVISION),
    lockWorkspace: readWorkspace,
    getIdempotent: async (workspace, key) => {
      const row = db.prepare(SELECT_IDEMPOTENT_SQL).get(workspace, key);
      return row && { response: parse(row.response), principal: row.principal, digest: row.payload_digest ?? row.fingerprint };
    },
    putIdempotent: async (workspace, key, entry) => {
      db.prepare(INSERT_IDEMPOTENT_SQL).run(workspace, key, encode(entry.response), entry.principal, entry.digest, entry.createdAt);
    },
    purgeIdempotent: async (cutoff, limit) => {
      const removed = db.prepare(PURGE_IDEMPOTENT_SQL).all(cutoff, limit);
      const dropFingerprint = db.prepare(PURGE_FINGERPRINT_SQL);
      for (const row of removed) dropFingerprint.run(row.workspace, row.idempotency_key);
      return removed.length;
    },
    saveWorkspace: async (workspace, next) => {
      db.prepare("UPDATE state_workspaces SET revision = ?, state = ?, task_index = ?, updated_at = ? WHERE workspace = ?").run(
        next.revision,
        encode(next.state),
        encode(next.index),
        next.updatedAt,
        workspace,
      );
    },
    appendEvent: async (workspace, revision, key, command, recordedAt, audit) => {
      db.prepare(APPEND_EVENT_SQL).run(workspace, revision, key, encode(command), recordedAt, audit?.principal ?? null, audit?.requestId ?? null);
    },
    listEvents: async (workspace, cursor) =>
      db
        .prepare("SELECT id, revision, command, recorded_at FROM state_events WHERE workspace = ? AND id > ? ORDER BY id ASC LIMIT 100")
        .all(workspace, cursor)
        .map((row) => ({ id: row.id, revision: row.revision, command: parse(row.command), recordedAt: row.recorded_at })),
    lockGateCheckpoint: async (workspace, taskId) => sqliteGateCheckpointRow(db, workspace, taskId),
    readGateCheckpoint: async (workspace, taskId) => db.prepare(GATE_CHECKPOINT_SQL).get(workspace, taskId) ?? null,
    readGateSnapshot: async (workspace, snapshotId) => sqliteGateSnapshotRow(db, workspace, snapshotId),
    listGateSnapshots: async (workspace) => db.prepare(GATE_INBOX_SQL).all(workspace),
    insertGateSnapshot: async (workspace, item) => {
      db.prepare("INSERT OR IGNORE INTO state_gate_snapshots VALUES (?,?,?,?,?,?,?,?,?)").run(
        item.id,
        workspace,
        item.taskId,
        item.gate,
        item.stateRevision,
        item.taskDigest,
        item.integrationCommit,
        item.reviewText,
        item.createdAt,
      );
    },
    readGateSnapshotCreatedAt: async (snapshotId) => db.prepare("SELECT created_at FROM state_gate_snapshots WHERE id=?").get(snapshotId).created_at,
    upsertPendingCheckpoint: async (workspace, taskId, item, current) => {
      db.prepare(UPSERT_PENDING_CHECKPOINT_SQL).run(
        workspace,
        taskId,
        item.id,
        item.gate,
        item.taskDigest,
        current.revision,
        item.integrationCommit,
        current.state.tasks[taskId].phase,
      );
    },
    consumeCheckpoint: async (workspace, taskId, checkpointId, failureMessage) => {
      sqliteConsumeCheckpoint(db, workspace, taskId, checkpointId, failureMessage);
    },
    markCheckpointApproved: async (workspace, taskId, snapshotId, revision) => {
      db.prepare(MARK_APPROVED_SQL).run(revision, workspace, taskId, snapshotId);
    },
    markCheckpointRejected: async (workspace, taskId, snapshotId) => {
      db.prepare(MARK_REJECTED_SQL).run(workspace, taskId, snapshotId);
    },
  };
};
