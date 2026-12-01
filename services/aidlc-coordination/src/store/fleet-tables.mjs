/**
 * Named queries and row mappers for the fleet tables (fleet_workspaces, fleet_git_operations)
 * for callers that do not own those tables, such as the state adapters. The fleet adapters reuse them too.
 */
import { parse } from "./db-helpers.mjs";

/** Map a fleet_workspaces row to the public view shape (fleet may be JSON text or an object). */
export const fleetView = (row) => ({
  workspace: row.workspace,
  revision: Number(row.revision),
  fleet: typeof row.fleet === "string" ? JSON.parse(row.fleet) : row.fleet,
  updatedAt: row.updated_at,
});

/**
 * The stored idempotency entry of a fleet_idempotency row. A row written before the digest column existed holds
 * `{ payloadDigest, response }` in its response column; its digest is taken from there and it has no principal.
 */
export const storedFleetIdempotency = (row, stored) =>
  row.payload_digest == null && stored?.payloadDigest !== undefined
    ? { response: stored.response, principal: null, digest: stored.payloadDigest }
    : { response: stored, principal: row.principal, digest: row.payload_digest };

/** Column values of one fleet_events row, in the order of the INSERT of both dialects; absent ids are stored as NULL. */
export const fleetEventValues = (event) => [
  event.workspace,
  event.tool,
  event.operation,
  event.principal,
  event.requestId ?? null,
  event.taskId ?? null,
  event.jobId ?? null,
  event.revision,
  event.recordedAt,
];

/** Map a fleet_git_operations row to its camelCase record; falsy rows pass through. */
export const gitOperationFromRow = (row) =>
  row && {
    workspace: row.workspace,
    operationId: row.operation_id,
    taskId: row.task_id,
    epoch: Number(row.epoch),
    ref: row.ref,
    oldOid: row.old_oid,
    newOid: row.new_oid,
    status: row.status,
  };

/** SQLite: the parsed fleet record of a workspace, or undefined when absent. */
export const sqliteReadFleet = (db, workspace) => {
  const row = db.prepare("SELECT fleet FROM fleet_workspaces WHERE workspace=?").get(workspace);
  return row && parse(row.fleet);
};

/** SQLite: like sqliteReadFleet, but null when the fleet tables were never created. */
export const sqliteReadFleetIfPresent = (db, workspace) =>
  db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fleet_workspaces'").get() ? sqliteReadFleet(db, workspace) : null;

/** SQLite: true when a Git operation of the task is still pending. */
export const sqliteHasPendingGitOperation = (db, workspace, taskId) =>
  Boolean(db.prepare("SELECT 1 FROM fleet_git_operations WHERE workspace=? AND task_id=? AND status='pending' LIMIT 1").get(workspace, taskId));

/** SQLite: like sqliteHasPendingGitOperation, but false when the Git operations table was never created. */
export const sqliteHasPendingGitOperationIfPresent = (db, workspace, taskId) =>
  Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fleet_git_operations'").get()) &&
  sqliteHasPendingGitOperation(db, workspace, taskId);

/** PostgreSQL: the fleet record of a workspace, row-locked, or undefined when absent. */
export const postgresReadFleetForUpdate = async (client, workspace) =>
  (await client.query("SELECT fleet FROM fleet_workspaces WHERE workspace=$1 FOR UPDATE", [workspace])).rows[0]?.fleet;

/** PostgreSQL: the fleet record of a workspace without locking, or undefined when absent. */
export const postgresReadFleet = async (client, workspace) =>
  (await client.query("SELECT fleet FROM fleet_workspaces WHERE workspace=$1", [workspace])).rows[0]?.fleet;

/** PostgreSQL: like postgresReadFleetForUpdate, but null when the fleet tables were never created. */
export const postgresReadFleetForUpdateIfPresent = async (client, workspace) =>
  (await client.query("SELECT to_regclass('fleet_workspaces') AS name")).rows[0].name ? postgresReadFleetForUpdate(client, workspace) : null;

/** PostgreSQL: true when a Git operation of the task is still pending. */
export const postgresHasPendingGitOperation = async (client, workspace, taskId) =>
  Boolean(
    (await client.query("SELECT 1 FROM fleet_git_operations WHERE workspace=$1 AND task_id=$2 AND status='pending' LIMIT 1", [workspace, taskId])).rowCount,
  );

/** PostgreSQL: like postgresHasPendingGitOperation, but false when the Git operations table was never created. */
export const postgresHasPendingGitOperationIfPresent = async (client, workspace, taskId) =>
  Boolean((await client.query("SELECT to_regclass('fleet_git_operations') AS name")).rows[0].name) && postgresHasPendingGitOperation(client, workspace, taskId);
