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

// A key stored before the digest column existed keeps its digest in state_request_fingerprints; both are removed together.
const SELECT_IDEMPOTENT_SQL =
  "SELECT i.response, i.principal, i.payload_digest, f.digest AS fingerprint FROM state_idempotency i " +
  "LEFT JOIN state_request_fingerprints f ON f.workspace=i.workspace AND f.idempotency_key=i.idempotency_key " +
  "WHERE i.workspace=$1 AND i.idempotency_key=$2";
const INSERT_IDEMPOTENT_SQL =
  "INSERT INTO state_idempotency (workspace, idempotency_key, response, principal, payload_digest, created_at) VALUES ($1, $2, $3, $4, $5, $6)";
// One statement: the oldest expired rows by created_at (indexed; a row without created_at is never expired) are deleted, rows another
// purge holds are skipped, and the legacy fingerprints of exactly the keys deleted go with them. The data-modifying CTEs always run.
// The batch is materialized: a plain IN subquery with LIMIT and SKIP LOCKED may be evaluated again per row and delete more than the limit.
const PURGE_IDEMPOTENT_SQL =
  "WITH batch AS MATERIALIZED (SELECT workspace, idempotency_key FROM state_idempotency " +
  "WHERE created_at < $1 ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED), " +
  "removed AS (DELETE FROM state_idempotency d USING batch b WHERE d.workspace = b.workspace AND d.idempotency_key = b.idempotency_key " +
  "RETURNING d.workspace, d.idempotency_key), " +
  "fingerprints AS (DELETE FROM state_request_fingerprints f USING removed r WHERE f.workspace = r.workspace AND f.idempotency_key = r.idempotency_key) " +
  "SELECT count(*)::int AS n FROM removed";

const APPEND_EVENT_SQL =
  "INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at, principal, request_id) VALUES ($1, $2, $3, $4, $5, $6, $7)";
const SELECT_WORKSPACE = "SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = $1";
const SELECT_REVISION = "SELECT revision FROM state_workspaces WHERE workspace = $1";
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

/** Revision of a workspace that has no row yet. */
const EMPTY_REVISION = 0;

const workspaceRow = (row) => ({
  workspace: row.workspace,
  revision: Number(row.revision),
  state: row.state,
  index: row.task_index,
  updatedAt: row.updated_at,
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
  readRevision: async (workspace) => Number((await client.query(SELECT_REVISION, [workspace])).rows[0]?.revision ?? EMPTY_REVISION),
  readWorkspace: async (workspace) => workspaceRow((await client.query(SELECT_WORKSPACE, [workspace])).rows[0]),
  lockWorkspace: async (workspace) => workspaceRow((await client.query(`${SELECT_WORKSPACE} FOR UPDATE`, [workspace])).rows[0]),
  getIdempotent: async (workspace, key) => {
    const row = (await client.query(SELECT_IDEMPOTENT_SQL, [workspace, key])).rows[0];
    return row && { response: row.response, principal: row.principal, digest: row.payload_digest ?? row.fingerprint };
  },
  putIdempotent: async (workspace, key, entry) => {
    await client.query(INSERT_IDEMPOTENT_SQL, [workspace, key, entry.response, entry.principal, entry.digest, entry.createdAt]);
  },
  purgeIdempotent: async (cutoff, limit) => {
    return (await client.query(PURGE_IDEMPOTENT_SQL, [cutoff, limit])).rows[0].n;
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
  appendEvent: async (workspace, revision, key, command, recordedAt, audit) => {
    await client.query(APPEND_EVENT_SQL, [workspace, revision, key, command, recordedAt, audit?.principal ?? null, audit?.requestId ?? null]);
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
  listGateSnapshots: async (workspace) =>
    (await client.query(GATE_INBOX_SQL, [workspace])).rows.map((row) => ({ ...row, stateRevision: Number(row.stateRevision) })),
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
