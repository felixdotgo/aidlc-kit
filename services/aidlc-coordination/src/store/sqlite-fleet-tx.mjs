/**
 * SQLite implementation of the FleetTx port (see tx.mjs): the SQL of the fleet tables, nothing else.
 */
import { encode, parse, sqliteNowMs } from "./db-helpers.mjs";
import { fleetEventValues, fleetView, gitOperationFromRow, sqliteHasPendingGitOperation, storedFleetIdempotency } from "./fleet-tables.mjs";
import { sqliteConsumeCheckpoint, sqliteGateCheckpointRow, sqliteGateSnapshotRow, sqliteStateRevisionRow } from "./state-tables.mjs";

const GIT_OPERATION_COMPLETE_SQL = "UPDATE fleet_git_operations SET status='complete' WHERE workspace=? AND operation_id=? AND status='pending'";
const APPEND_FLEET_EVENT_SQL =
  "INSERT INTO fleet_events (workspace, tool, operation, principal, request_id, task_id, job_id, revision, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)";
const SELECT_IDEMPOTENT_SQL = "SELECT response, principal, payload_digest FROM fleet_idempotency WHERE workspace=? AND idempotency_key=?";
const INSERT_IDEMPOTENT_SQL =
  "INSERT INTO fleet_idempotency (workspace, idempotency_key, response, principal, payload_digest, created_at) VALUES (?,?,?,?,?,?)";
const PURGE_IDEMPOTENT_SQL =
  "DELETE FROM fleet_idempotency WHERE (workspace, idempotency_key) IN " +
  "(SELECT workspace, idempotency_key FROM fleet_idempotency WHERE created_at < ? ORDER BY created_at, workspace, idempotency_key LIMIT ?)";
const SELECT_REVISION_SQL = "SELECT revision FROM fleet_workspaces WHERE workspace=?";
/** Revision of a workspace that has no row yet. */
const EMPTY_REVISION = 0;
const SELECT_GIT_OPERATION_SQL = "SELECT * FROM fleet_git_operations WHERE workspace=? AND operation_id=?";

const readGitOperation = async (db, workspace, operationId) => gitOperationFromRow(db.prepare(SELECT_GIT_OPERATION_SQL).get(workspace, operationId));

/** Build the FleetTx port over an open SQLite connection (inside a transaction opened by the runner). */
export const createSqliteFleetTx = (db) => {
  const readFleetView = async (workspace) => {
    const row = db.prepare("SELECT * FROM fleet_workspaces WHERE workspace=?").get(workspace);
    return row && fleetView(row);
  };
  return {
    now: async () => sqliteNowMs(db),
    ensureFleet: async (workspace, initial) => {
      db.prepare("INSERT OR IGNORE INTO fleet_workspaces VALUES (?,0,?,?)").run(workspace, encode(initial.fleet), initial.updatedAt);
    },
    hasFleet: async (workspace) => db.prepare("SELECT 1 FROM fleet_workspaces WHERE workspace=?").get(workspace) !== undefined,
    readFleetView,
    readRevision: async (workspace) => Number(db.prepare(SELECT_REVISION_SQL).get(workspace)?.revision ?? EMPTY_REVISION),
    lockFleetView: readFleetView,
    getIdempotent: async (workspace, key) => {
      const row = db.prepare(SELECT_IDEMPOTENT_SQL).get(workspace, key);
      return row && storedFleetIdempotency(row, parse(row.response));
    },
    putIdempotent: async (workspace, key, entry) => {
      db.prepare(INSERT_IDEMPOTENT_SQL).run(workspace, key, encode(entry.response), entry.principal, entry.digest, entry.createdAt);
    },
    purgeIdempotent: async (cutoff, limit) => db.prepare(PURGE_IDEMPOTENT_SQL).run(cutoff, limit).changes,
    appendFleetEvent: async (event) => {
      db.prepare(APPEND_FLEET_EVENT_SQL).run(...fleetEventValues(event));
    },
    hasPendingGitOperation: async (workspace, taskId) => sqliteHasPendingGitOperation(db, workspace, taskId),
    readCanonicalState: async (workspace) => {
      const row = sqliteStateRevisionRow(db, workspace);
      return row && { revision: Number(row.revision), state: parse(row.state) };
    },
    readResumeContext: async (workspace, taskId) => {
      const stateRow = sqliteStateRevisionRow(db, workspace);
      const checkpoint = sqliteGateCheckpointRow(db, workspace, taskId);
      const review = checkpoint ? sqliteGateSnapshotRow(db, workspace, checkpoint.snapshot_id) : null;
      return { stateRow, checkpoint, review };
    },
    consumeDispatchCheckpoint: async (workspace, taskId, checkpointId, failureMessage) => {
      sqliteConsumeCheckpoint(db, workspace, taskId, checkpointId, failureMessage);
    },
    saveFleet: async (workspace, next) => {
      db.prepare("UPDATE fleet_workspaces SET revision=?,fleet=?,updated_at=? WHERE workspace=?").run(
        next.revision,
        encode(next.fleet),
        next.updatedAt,
        workspace,
      );
    },
    readGitOperation: (workspace, operationId) => readGitOperation(db, workspace, operationId),
    lockGitOperation: (workspace, operationId) => readGitOperation(db, workspace, operationId),
    insertGitOperation: async (intent) => {
      db.prepare("INSERT INTO fleet_git_operations VALUES (?,?,?,?,?,?,?,'pending')").run(
        intent.workspace,
        intent.operationId,
        intent.taskId,
        intent.epoch,
        intent.ref,
        intent.oldOid,
        intent.newOid,
      );
    },
    completeGitOperation: async (workspace, operationId) => {
      db.prepare(GIT_OPERATION_COMPLETE_SQL).run(workspace, operationId);
    },
  };
};
