/**
 * Named queries on the canonical state tables (state_workspaces, state_gate_checkpoints, state_gate_snapshots)
 * for callers that do not own those tables, such as the fleet adapters. The state adapters reuse them too.
 */
import { ValidationError } from "../errors.mjs";
import { GATE_CHECKPOINT_STATUS } from "../constants/index.mjs";

/** SQLite: revision and state JSON of a workspace, or undefined. */
export const sqliteStateRevisionRow = (db, workspace) => db.prepare("SELECT revision,state FROM state_workspaces WHERE workspace=?").get(workspace);

/** SQLite: the gate checkpoint row of a task, or undefined. */
export const sqliteGateCheckpointRow = (db, workspace, taskId) =>
  db.prepare("SELECT * FROM state_gate_checkpoints WHERE workspace=? AND task_id=?").get(workspace, taskId);

/** SQLite: a gate review snapshot row, or undefined. */
export const sqliteGateSnapshotRow = (db, workspace, snapshotId) =>
  db.prepare("SELECT * FROM state_gate_snapshots WHERE workspace=? AND id=?").get(workspace, snapshotId);

/** SQLite: mark an approved checkpoint consumed; throws failureMessage unless it is already consumed by this snapshot. */
export const sqliteConsumeCheckpoint = (db, workspace, taskId, checkpointId, failureMessage) => {
  const changed = db
    .prepare("UPDATE state_gate_checkpoints SET status='consumed' WHERE workspace=? AND task_id=? AND snapshot_id=? AND status='approved'")
    .run(workspace, taskId, checkpointId);
  if (changed.changes) return;
  const cp = db.prepare("SELECT snapshot_id,status FROM state_gate_checkpoints WHERE workspace=? AND task_id=?").get(workspace, taskId);
  if (!cp || cp.snapshot_id !== checkpointId || cp.status !== GATE_CHECKPOINT_STATUS.CONSUMED) throw new ValidationError(failureMessage);
};

/** PostgreSQL: revision and state of a workspace without locking, or undefined. */
export const postgresStateRevisionRow = async (client, workspace) =>
  (await client.query("SELECT revision,state FROM state_workspaces WHERE workspace=$1", [workspace])).rows[0];

/** PostgreSQL: revision and state of a workspace, row-locked, or undefined. */
export const postgresStateRevisionRowForUpdate = async (client, workspace) =>
  (await client.query("SELECT revision,state FROM state_workspaces WHERE workspace=$1 FOR UPDATE", [workspace])).rows[0];

/** PostgreSQL: lock the workspace state row without reading it. */
export const postgresLockStateWorkspace = async (client, workspace) => {
  await client.query("SELECT revision FROM state_workspaces WHERE workspace=$1 FOR UPDATE", [workspace]);
};

/** PostgreSQL: the gate checkpoint row of a task, row-locked, or undefined. */
export const postgresGateCheckpointRowForUpdate = async (client, workspace, taskId) =>
  (await client.query("SELECT * FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2 FOR UPDATE", [workspace, taskId])).rows[0];

/** PostgreSQL: a gate review snapshot row, or undefined. */
export const postgresGateSnapshotRow = async (client, workspace, snapshotId) =>
  (await client.query("SELECT * FROM state_gate_snapshots WHERE workspace=$1 AND id=$2", [workspace, snapshotId])).rows[0];

/** PostgreSQL: mark an approved checkpoint consumed; throws failureMessage unless it is already consumed by this snapshot. */
export const postgresConsumeCheckpoint = async (client, workspace, taskId, checkpointId, failureMessage) => {
  const changed = await client.query(
    "UPDATE state_gate_checkpoints SET status='consumed' WHERE workspace=$1 AND task_id=$2 AND snapshot_id=$3 AND status='approved'",
    [workspace, taskId, checkpointId],
  );
  if (changed.rowCount) return;
  const cp = (await client.query("SELECT snapshot_id,status FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2", [workspace, taskId])).rows[0];
  if (!cp || cp.snapshot_id !== checkpointId || cp.status !== GATE_CHECKPOINT_STATUS.CONSUMED) throw new ValidationError(failureMessage);
};
