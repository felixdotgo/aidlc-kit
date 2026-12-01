/**
 * PostgreSQL implementation of the FleetTx port (see tx.mjs): the SQL of the fleet tables, nothing else.
 * Lease time comes from the database clock; rows that a script updates are locked with FOR UPDATE.
 */
import { postgresNowMs } from "./db-helpers.mjs";
import { fleetEventValues, fleetView, gitOperationFromRow, postgresHasPendingGitOperation, storedFleetIdempotency } from "./fleet-tables.mjs";
import {
  postgresConsumeCheckpoint,
  postgresGateCheckpointRowForUpdate,
  postgresGateSnapshotRow,
  postgresLockStateWorkspace,
  postgresStateRevisionRow,
  postgresStateRevisionRowForUpdate,
} from "./state-tables.mjs";

const APPEND_FLEET_EVENT_SQL =
  "INSERT INTO fleet_events (workspace, tool, operation, principal, request_id, task_id, job_id, revision, recorded_at) " +
  "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)";
const SELECT_IDEMPOTENT_SQL = "SELECT response, principal, payload_digest FROM fleet_idempotency WHERE workspace=$1 AND idempotency_key=$2";
const INSERT_IDEMPOTENT_SQL =
  "INSERT INTO fleet_idempotency (workspace, idempotency_key, response, principal, payload_digest, created_at) VALUES ($1,$2,$3,$4,$5,$6)";
// The batch is materialized: a plain IN subquery with LIMIT and SKIP LOCKED may be evaluated again per row and delete more than the limit.
const PURGE_IDEMPOTENT_SQL =
  "WITH batch AS MATERIALIZED (SELECT workspace, idempotency_key FROM fleet_idempotency " +
  "WHERE created_at < $1 ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED) " +
  "DELETE FROM fleet_idempotency d USING batch b WHERE d.workspace = b.workspace AND d.idempotency_key = b.idempotency_key";
const SELECT_REVISION_SQL = "SELECT revision FROM fleet_workspaces WHERE workspace=$1";
/** Revision of a workspace that has no row yet. */
const EMPTY_REVISION = 0;
const SELECT_GIT_OPERATION_SQL = "SELECT * FROM fleet_git_operations WHERE workspace=$1 AND operation_id=$2";
const GIT_OPERATION_COMPLETE_SQL = "UPDATE fleet_git_operations SET status='complete' WHERE workspace=$1 AND operation_id=$2 AND status='pending'";

/** Build the FleetTx port over a PostgreSQL client that is inside a transaction. */
export const createPostgresFleetTx = (client) => {
  const readGitOperation = async (workspace, operationId, suffix = "") =>
    gitOperationFromRow((await client.query(SELECT_GIT_OPERATION_SQL + suffix, [workspace, operationId])).rows[0]);
  const viewOf = async (workspace, suffix = "") => {
    const row = (await client.query(`SELECT * FROM fleet_workspaces WHERE workspace=$1${suffix}`, [workspace])).rows[0];
    return row && fleetView(row);
  };
  return {
    now: () => postgresNowMs(client),
    ensureFleet: async (workspace, initial) => {
      await client.query("INSERT INTO fleet_workspaces VALUES ($1,0,$2,$3) ON CONFLICT DO NOTHING", [workspace, initial.fleet, initial.updatedAt]);
    },
    hasFleet: async (workspace) => (await client.query("SELECT 1 FROM fleet_workspaces WHERE workspace=$1", [workspace])).rows.length > 0,
    readFleetView: (workspace) => viewOf(workspace),
    readRevision: async (workspace) => Number((await client.query(SELECT_REVISION_SQL, [workspace])).rows[0]?.revision ?? EMPTY_REVISION),
    lockFleetView: (workspace) => viewOf(workspace, " FOR UPDATE"),
    getIdempotent: async (workspace, key) => {
      const row = (await client.query(SELECT_IDEMPOTENT_SQL, [workspace, key])).rows[0];
      return row && storedFleetIdempotency(row, row.response);
    },
    putIdempotent: async (workspace, key, entry) => {
      await client.query(INSERT_IDEMPOTENT_SQL, [workspace, key, entry.response, entry.principal, entry.digest, entry.createdAt]);
    },
    purgeIdempotent: async (cutoff, limit) => (await client.query(PURGE_IDEMPOTENT_SQL, [cutoff, limit])).rowCount,
    appendFleetEvent: async (event) => {
      await client.query(APPEND_FLEET_EVENT_SQL, fleetEventValues(event));
    },
    hasPendingGitOperation: (workspace, taskId) => postgresHasPendingGitOperation(client, workspace, taskId),
    readCanonicalState: async (workspace) => {
      const row = await postgresStateRevisionRow(client, workspace);
      return row && { revision: Number(row.revision), state: row.state };
    },
    readResumeContext: async (workspace, taskId) => {
      const stateRow = await postgresStateRevisionRowForUpdate(client, workspace);
      const checkpoint = await postgresGateCheckpointRowForUpdate(client, workspace, taskId);
      const review = checkpoint ? await postgresGateSnapshotRow(client, workspace, checkpoint.snapshot_id) : null;
      return { stateRow, checkpoint, review };
    },
    consumeDispatchCheckpoint: async (workspace, taskId, checkpointId, failureMessage) => {
      await postgresLockStateWorkspace(client, workspace);
      await postgresConsumeCheckpoint(client, workspace, taskId, checkpointId, failureMessage);
    },
    saveFleet: async (workspace, next) => {
      await client.query("UPDATE fleet_workspaces SET revision=$1,fleet=$2,updated_at=$3 WHERE workspace=$4", [
        next.revision,
        next.fleet,
        next.updatedAt,
        workspace,
      ]);
    },
    readGitOperation: (workspace, operationId) => readGitOperation(workspace, operationId),
    lockGitOperation: (workspace, operationId) => readGitOperation(workspace, operationId, " FOR UPDATE"),
    insertGitOperation: async (intent) => {
      await client.query("INSERT INTO fleet_git_operations VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')", [
        intent.workspace,
        intent.operationId,
        intent.taskId,
        intent.epoch,
        intent.ref,
        intent.oldOid,
        intent.newOid,
      ]);
    },
    completeGitOperation: async (workspace, operationId) => {
      await client.query(GIT_OPERATION_COMPLETE_SQL, [workspace, operationId]);
    },
  };
};
