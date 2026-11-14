/**
 * SQLite persistence adapter for fleet leases, jobs and Git operation intents: SQL and transaction scripts only.
 * The lease state machine and fences come from the pure domain/fleet-commands module.
 */
import { GIT_OPERATION_STATUS, isId } from "../constants/index.mjs";
import {
  applyFleetCommand,
  assertGitFenceRequest,
  assertGitIntentMatches,
  assertGitLookup,
  assertGitOperationPending,
  assertReplayMatches,
  blocksOnPendingGitOperation,
  dispatchCheckpointId,
  fleetResponse,
  fleetRevisionConflict,
  gitFence,
  gitIntent,
  idempotencyEntry,
  initialFleet,
  pendingGitOperationConflict,
  publicFleet,
  requiresResumeCheck,
  scopedKey,
  validateMutation,
  verifyReplayFence,
  verifyResume,
} from "../domain/fleet-commands.mjs";
import { FLEET_SQLITE_DDL } from "./schema.mjs";
import { applySqliteSchema, defaultSqlitePath, openSqliteDatabase, parse, sqliteRollback } from "./db-helpers.mjs";
import { fleetView, gitOperationFromRow, sqliteHasPendingGitOperation } from "./fleet-tables.mjs";
import { sqliteConsumeCheckpoint, sqliteGateCheckpointRow, sqliteGateSnapshotRow, sqliteStateRevisionRow } from "./state-tables.mjs";

const DISPATCH_CHECKPOINT_CHANGED_MESSAGE = "checkpoint changed before fenced dispatch";
const GIT_OPERATION_COMPLETE_SQL = "UPDATE fleet_git_operations SET status='complete' WHERE workspace=? AND operation_id=? AND status='pending'";

/** Fleet repository backed by SQLite. */
export class SqliteFleetRepository {
  constructor(filename = defaultSqlitePath()) {
    this.db = openSqliteDatabase(filename);
    applySqliteSchema(this.db, FLEET_SQLITE_DDL);
  }

  #ensure(workspace) {
    this.db.prepare("INSERT OR IGNORE INTO fleet_workspaces VALUES (?,0,?,?)").run(workspace, JSON.stringify(initialFleet()), new Date().toISOString());
  }

  #view(workspace) {
    return fleetView(this.db.prepare("SELECT * FROM fleet_workspaces WHERE workspace=?").get(workspace));
  }

  async get(workspace) {
    if (!isId(workspace)) throw new Error("invalid workspace");
    this.#ensure(workspace);
    const current = this.#view(workspace);
    return { ...current, fleet: publicFleet(current.fleet) };
  }

  /** Canonical-state and Git preconditions of a run claim for a supervised task. */
  #verifySupervisedResume(workspace, command) {
    if (sqliteHasPendingGitOperation(this.db, workspace, command.taskId)) throw pendingGitOperationConflict();
    const row = sqliteStateRevisionRow(this.db, workspace);
    const checkpoint = sqliteGateCheckpointRow(this.db, workspace, command.taskId);
    const review = checkpoint ? sqliteGateSnapshotRow(this.db, workspace, checkpoint.snapshot_id) : null;
    verifyResume(command, row, checkpoint, review);
  }

  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command) {
    validateMutation(workspace, expectedRevision, idempotencyKey, actor, role);
    const key = scopedKey(role, actor, idempotencyKey);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#ensure(workspace);
      const current = this.#view(workspace);
      const cached = this.db.prepare("SELECT response FROM fleet_idempotency WHERE workspace=? AND idempotency_key=?").get(workspace, key);
      if (cached) {
        const entry = parse(cached.response);
        assertReplayMatches(entry, role, actor, command);
        verifyReplayFence(current.fleet, command, actor, role);
        this.db.exec("COMMIT");
        return entry.response;
      }
      if (current.revision !== expectedRevision) throw fleetRevisionConflict(current);
      if (requiresResumeCheck(current.fleet, command)) this.#verifySupervisedResume(workspace, command);
      if (blocksOnPendingGitOperation(command) && sqliteHasPendingGitOperation(this.db, workspace, command.taskId)) throw pendingGitOperationConflict();
      const fleet = applyFleetCommand(current.fleet, command, actor, role);
      const checkpointId = dispatchCheckpointId(fleet, command);
      if (checkpointId) sqliteConsumeCheckpoint(this.db, workspace, command.taskId, checkpointId, DISPATCH_CHECKPOINT_CHANGED_MESSAGE);
      const response = fleetResponse(workspace, expectedRevision + 1, fleet);
      this.db
        .prepare("UPDATE fleet_workspaces SET revision=?,fleet=?,updated_at=? WHERE workspace=?")
        .run(response.revision, JSON.stringify(fleet), response.updatedAt, workspace);
      this.db.prepare("INSERT INTO fleet_idempotency VALUES (?,?,?)").run(workspace, key, JSON.stringify(idempotencyEntry(role, actor, command, response)));
      this.db.exec("COMMIT");
      return response;
    } catch (error) {
      sqliteRollback(this.db);
      throw error;
    }
  }

  async prepareGitOperation(input) {
    const intent = gitIntent(input);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM fleet_workspaces WHERE workspace=?").get(intent.workspace);
      gitFence(row && fleetView(row).fleet, intent.taskId, intent.epoch, intent.ownerToken);
      const old = gitOperationFromRow(
        this.db.prepare("SELECT * FROM fleet_git_operations WHERE workspace=? AND operation_id=?").get(intent.workspace, intent.operationId),
      );
      if (old) {
        assertGitIntentMatches(old, intent);
        this.db.exec("COMMIT");
        return { status: old.status };
      }
      this.db
        .prepare("INSERT INTO fleet_git_operations VALUES (?,?,?,?,?,?,?,?)")
        .run(intent.workspace, intent.operationId, intent.taskId, intent.epoch, intent.ref, intent.oldOid, intent.newOid, GIT_OPERATION_STATUS.PENDING);
      this.db.exec("COMMIT");
      return { status: GIT_OPERATION_STATUS.PENDING };
    } catch (error) {
      sqliteRollback(this.db);
      throw error;
    }
  }

  async getGitOperation({ workspace, operationId }) {
    assertGitLookup({ workspace, operationId });
    return gitOperationFromRow(this.db.prepare("SELECT * FROM fleet_git_operations WHERE workspace=? AND operation_id=?").get(workspace, operationId)) ?? null;
  }

  async withGitFence({ workspace, taskId, epoch, ownerToken, operationId }, callback) {
    assertGitFenceRequest({ workspace, taskId, epoch, ownerToken, operationId }, callback);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM fleet_workspaces WHERE workspace=?").get(workspace);
      const fleet = row && fleetView(row).fleet;
      const record = gitOperationFromRow(
        this.db.prepare("SELECT * FROM fleet_git_operations WHERE workspace=? AND operation_id=?").get(workspace, operationId),
      );
      const assertValid = () => gitFence(fleet, taskId, epoch, ownerToken);
      assertValid();
      assertGitOperationPending(record, taskId, epoch);
      let complete = false;
      const result = await callback({
        record,
        assertValid,
        complete: async () => {
          assertValid();
          complete = true;
        },
      });
      assertValid();
      if (!complete) throw new Error("Git callback did not complete operation");
      this.db.prepare(GIT_OPERATION_COMPLETE_SQL).run(workspace, operationId);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      sqliteRollback(this.db);
      throw error;
    }
  }

  close() {
    this.db.close();
  }
}
