/**
 * PostgreSQL implementation of the StateTx port (see tx.mjs): the SQL of the canonical lifecycle state tables, nothing else.
 * Fence time comes from the database clock; rows that a script updates are locked with FOR UPDATE.
 */
import { postgresNowMs } from "./db-helpers.mjs";
import { postgresConsumeCheckpoint, postgresGateCheckpointRowForUpdate, postgresGateSnapshotRow } from "./state-tables.mjs";
import {
  postgresHasPendingGitOperationIfPresent,
  postgresReadFleet,
  postgresReadFleetForUpdate,
  postgresReadFleetForUpdateIfPresent,
} from "./fleet-tables.mjs";

const SELECT_WORKSPACE = "SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = $1";
const GATE_INBOX_SQL =
  'SELECT id,task_id AS "taskId",gate,state_revision AS "stateRevision",task_digest AS "taskDigest",integration_commit AS "integrationCommit",' +
  'review_text AS "reviewText",created_at AS "createdAt" FROM state_gate_snapshots WHERE workspace=$1 ORDER BY created_at DESC,id DESC LIMIT 100';
const GATE_CHECKPOINT_SQL =
  'SELECT snapshot_id AS "snapshotId",gate,phase,task_digest AS "taskDigest",state_revision AS "stateRevision",integration_commit AS "integrationCommit",' +
  'status,approval_revision AS "approvalRevision" FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2';
const UPSERT_PENDING_CHECKPOINT_SQL =
  "INSERT INTO state_gate_checkpoints " +
  "(workspace,task_id,snapshot_id,gate,task_digest,state_revision,integration_commit,status,approval_revision,phase) " +
  "VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',NULL,$8) ON CONFLICT(workspace,task_id) DO UPDATE SET " +
  "snapshot_id=excluded.snapshot_id,gate=excluded.gate,task_digest=excluded.task_digest," +
  "state_revision=excluded.state_revision,integration_commit=excluded.integration_commit,status='pending'," +
  "approval_revision=NULL,phase=excluded.phase";
const MARK_APPROVED_SQL =
  "UPDATE state_gate_checkpoints SET status='approved',approval_revision=$1 WHERE workspace=$2 AND task_id=$3 AND snapshot_id=$4 AND status='pending'";
const MARK_REJECTED_SQL = "UPDATE state_gate_checkpoints SET status='rejected' WHERE workspace=$1 AND task_id=$2 AND snapshot_id=$3 AND status='pending'";

const workspaceRow = (row) => ({
  workspace: row.workspace,
  revision: Number(row.revision),
  state: row.state,
  index: row.task_index,
  updatedAt: row.updated_at,
});

/**
 * Public shape of get() on PostgreSQL: the raw column names task_index and updated_at next to index, and no updatedAt.
 * Kept from before the transaction scripts were shared; SQLite returns the snapshot as is.
 */
const legacyWorkspaceView = (current) => ({
  workspace: current.workspace,
  revision: current.revision,
  state: current.state,
  task_index: current.index,
  updated_at: current.updatedAt,
  index: current.index,
});

/** Build the StateTx port over a PostgreSQL client that is inside a transaction. */
export const createPostgresStateTx = (client) => ({
  now: () => postgresNowMs(client),
  lockFleet: (workspace) => postgresReadFleetForUpdate(client, workspace),
  lockFleetIfPresent: (workspace) => postgresReadFleetForUpdateIfPresent(client, workspace),
  readFleet: (workspace) => postgresReadFleet(client, workspace),
  hasPendingGitOperation: (workspace, taskId) => postgresHasPendingGitOperationIfPresent(client, workspace, taskId),
  ensureWorkspace: async (workspace, initial) => {
    await client.query(
      "INSERT INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES ($1, 0, $2, $3, $4) ON CONFLICT DO NOTHING",
      [workspace, initial.state, initial.index, initial.updatedAt],
    );
  },
  hasWorkspace: async (workspace) => (await client.query("SELECT 1 FROM state_workspaces WHERE workspace = $1", [workspace])).rows.length > 0,
  readWorkspace: async (workspace) => workspaceRow((await client.query(SELECT_WORKSPACE, [workspace])).rows[0]),
  lockWorkspace: async (workspace) => workspaceRow((await client.query(`${SELECT_WORKSPACE} FOR UPDATE`, [workspace])).rows[0]),
  workspaceView: legacyWorkspaceView,
  findFingerprint: async (workspace, key) =>
    (await client.query("SELECT digest FROM state_request_fingerprints WHERE workspace=$1 AND idempotency_key=$2", [workspace, key])).rows[0]?.digest,
  hasIdempotencyKey: async (workspace, key) =>
    Boolean((await client.query("SELECT 1 FROM state_idempotency WHERE workspace=$1 AND idempotency_key=$2", [workspace, key])).rowCount),
  putFingerprint: async (workspace, key, digest) => {
    await client.query("INSERT INTO state_request_fingerprints VALUES ($1,$2,$3)", [workspace, key, digest]);
  },
  getIdempotent: async (workspace, key) =>
    (await client.query("SELECT response FROM state_idempotency WHERE workspace=$1 AND idempotency_key=$2", [workspace, key])).rows[0]?.response,
  putIdempotent: async (workspace, key, response) => {
    await client.query("INSERT INTO state_idempotency (workspace, idempotency_key, response) VALUES ($1, $2, $3)", [workspace, key, response]);
  },
  saveWorkspace: async (workspace, next) => {
    await client.query("UPDATE state_workspaces SET revision = $1, state = $2, task_index = $3, updated_at = $4 WHERE workspace = $5", [
      next.revision,
      next.state,
      next.index,
      next.updatedAt,
      workspace,
    ]);
  },
  appendEvent: async (workspace, revision, key, command, recordedAt) => {
    await client.query("INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at) VALUES ($1, $2, $3, $4, $5)", [
      workspace,
      revision,
      key,
      command,
      recordedAt,
    ]);
  },
  listEvents: async (workspace, cursor) =>
    (
      await client.query("SELECT id, revision, command, recorded_at FROM state_events WHERE workspace = $1 AND id > $2 ORDER BY id ASC LIMIT 100", [
        workspace,
        cursor,
      ])
    ).rows.map((row) => ({ id: Number(row.id), revision: Number(row.revision), command: row.command, recordedAt: row.recorded_at })),
  lockGateCheckpoint: (workspace, taskId) => postgresGateCheckpointRowForUpdate(client, workspace, taskId),
  readGateCheckpoint: async (workspace, taskId) => {
    const row = (await client.query(GATE_CHECKPOINT_SQL, [workspace, taskId])).rows[0];
    return row
      ? { ...row, stateRevision: Number(row.stateRevision), approvalRevision: row.approvalRevision === null ? null : Number(row.approvalRevision) }
      : null;
  },
  readGateSnapshot: (workspace, snapshotId) => postgresGateSnapshotRow(client, workspace, snapshotId),
  listGateSnapshots: async (workspace) => (await client.query(GATE_INBOX_SQL, [workspace])).rows,
  insertGateSnapshot: async (workspace, item) => {
    await client.query("INSERT INTO state_gate_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING", [
      item.id,
      workspace,
      item.taskId,
      item.gate,
      item.stateRevision,
      item.taskDigest,
      item.integrationCommit,
      item.reviewText,
      item.createdAt,
    ]);
  },
  readGateSnapshotCreatedAt: async (snapshotId) =>
    (await client.query("SELECT created_at FROM state_gate_snapshots WHERE id=$1", [snapshotId])).rows[0].created_at,
  upsertPendingCheckpoint: async (workspace, taskId, item, current) => {
    await client.query(UPSERT_PENDING_CHECKPOINT_SQL, [
      workspace,
      taskId,
      item.id,
      item.gate,
      item.taskDigest,
      current.revision,
      item.integrationCommit,
      current.state.tasks[taskId].phase,
    ]);
  },
  consumeCheckpoint: (workspace, taskId, checkpointId, failureMessage) =>
    postgresConsumeCheckpoint(client, workspace, taskId, checkpointId, failureMessage),
  markCheckpointApproved: async (workspace, taskId, snapshotId, revision) => {
    await client.query(MARK_APPROVED_SQL, [revision, workspace, taskId, snapshotId]);
  },
  markCheckpointRejected: async (workspace, taskId, snapshotId) => {
    await client.query(MARK_REJECTED_SQL, [workspace, taskId, snapshotId]);
  },
});
