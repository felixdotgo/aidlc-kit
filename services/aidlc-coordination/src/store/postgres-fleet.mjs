/**
 * PostgreSQL persistence adapter for fleet leases, jobs and Git operation intents: SQL and transaction scripts only.
 * The lease state machine and fences come from the pure domain/fleet-commands module; leases use the database clock.
 */
import pg from "pg";
import { ENV, GIT_OPERATION_STATUS, isId } from "../constants/index.mjs";
import {
  GIT_FENCE_MARGIN_MS,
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
import { FLEET_POSTGRES_DDL } from "./schema.mjs";
import { applyPostgresSchema, postgresNowMs, postgresRollback } from "./db-helpers.mjs";
import { fleetView, gitOperationFromRow, postgresHasPendingGitOperation } from "./fleet-tables.mjs";
import {
  postgresConsumeCheckpoint,
  postgresGateCheckpointRowForUpdate,
  postgresGateSnapshotRow,
  postgresLockStateWorkspace,
  postgresStateRevisionRowForUpdate,
} from "./state-tables.mjs";

const INSERT_FLEET_WORKSPACE = "INSERT INTO fleet_workspaces VALUES ($1,0,$2,$3) ON CONFLICT DO NOTHING";
const DISPATCH_CHECKPOINT_CHANGED_MESSAGE = "checkpoint changed before fenced dispatch";

const insertFleetWorkspace = (client, workspace) => client.query(INSERT_FLEET_WORKSPACE, [workspace, initialFleet(), new Date().toISOString()]);

/** Fleet repository backed by PostgreSQL. */
export class PostgresFleetRepository {
  constructor(connectionString = process.env[ENV.MCP_STATE_POSTGRES_URL]) {
    if (!connectionString) throw new Error("MCP_STATE_POSTGRES_URL is required");
    this.pool = new pg.Pool({ connectionString });
  }

  async #init(client) {
    await applyPostgresSchema(client, FLEET_POSTGRES_DDL);
  }

  async get(workspace) {
    if (!isId(workspace)) throw new Error("invalid workspace");
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await insertFleetWorkspace(client, workspace);
      const current = fleetView((await client.query("SELECT * FROM fleet_workspaces WHERE workspace=$1", [workspace])).rows[0]);
      return { ...current, fleet: publicFleet(current.fleet) };
    } finally {
      client.release();
    }
  }

  /** Canonical-state and Git preconditions of a run claim for a supervised task. */
  async #verifySupervisedResume(client, workspace, command) {
    if (await postgresHasPendingGitOperation(client, workspace, command.taskId)) throw pendingGitOperationConflict();
    const stateRow = await postgresStateRevisionRowForUpdate(client, workspace);
    const checkpoint = await postgresGateCheckpointRowForUpdate(client, workspace, command.taskId);
    const review = checkpoint ? await postgresGateSnapshotRow(client, workspace, checkpoint.snapshot_id) : null;
    verifyResume(command, stateRow, checkpoint, review);
  }

  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command) {
    validateMutation(workspace, expectedRevision, idempotencyKey, actor, role);
    const key = scopedKey(role, actor, idempotencyKey);
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await client.query("BEGIN");
      await insertFleetWorkspace(client, workspace);
      const row = (await client.query("SELECT * FROM fleet_workspaces WHERE workspace=$1 FOR UPDATE", [workspace])).rows[0];
      const current = fleetView(row);
      const dbTime = await postgresNowMs(client);
      const cached = (await client.query("SELECT response FROM fleet_idempotency WHERE workspace=$1 AND idempotency_key=$2", [workspace, key])).rows[0];
      if (cached) {
        const entry = cached.response;
        assertReplayMatches(entry, role, actor, command);
        verifyReplayFence(current.fleet, command, actor, role, dbTime);
        await client.query("COMMIT");
        return entry.response;
      }
      if (current.revision !== expectedRevision) throw fleetRevisionConflict(current);
      if (requiresResumeCheck(current.fleet, command)) await this.#verifySupervisedResume(client, workspace, command);
      if (blocksOnPendingGitOperation(command) && (await postgresHasPendingGitOperation(client, workspace, command.taskId)))
        throw pendingGitOperationConflict();
      const fleet = applyFleetCommand(current.fleet, command, actor, role, dbTime);
      const checkpointId = dispatchCheckpointId(fleet, command);
      if (checkpointId) {
        await postgresLockStateWorkspace(client, workspace);
        await postgresConsumeCheckpoint(client, workspace, command.taskId, checkpointId, DISPATCH_CHECKPOINT_CHANGED_MESSAGE);
      }
      const response = fleetResponse(workspace, expectedRevision + 1, fleet);
      await client.query("UPDATE fleet_workspaces SET revision=$1,fleet=$2,updated_at=$3 WHERE workspace=$4", [
        response.revision,
        fleet,
        response.updatedAt,
        workspace,
      ]);
      await client.query("INSERT INTO fleet_idempotency VALUES ($1,$2,$3)", [workspace, key, idempotencyEntry(role, actor, command, response)]);
      await client.query("COMMIT");
      return response;
    } catch (error) {
      await postgresRollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async prepareGitOperation(input) {
    const intent = gitIntent(input);
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await client.query("BEGIN");
      const row = (await client.query("SELECT * FROM fleet_workspaces WHERE workspace=$1 FOR UPDATE", [intent.workspace])).rows[0];
      gitFence(row && fleetView(row).fleet, intent.taskId, intent.epoch, intent.ownerToken, GIT_FENCE_MARGIN_MS, await postgresNowMs(client));
      const old = gitOperationFromRow(
        (await client.query("SELECT * FROM fleet_git_operations WHERE workspace=$1 AND operation_id=$2 FOR UPDATE", [intent.workspace, intent.operationId]))
          .rows[0],
      );
      if (old) {
        assertGitIntentMatches(old, intent);
        await client.query("COMMIT");
        return { status: old.status };
      }
      await client.query("INSERT INTO fleet_git_operations VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')", [
        intent.workspace,
        intent.operationId,
        intent.taskId,
        intent.epoch,
        intent.ref,
        intent.oldOid,
        intent.newOid,
      ]);
      await client.query("COMMIT");
      return { status: GIT_OPERATION_STATUS.PENDING };
    } catch (error) {
      await postgresRollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async getGitOperation({ workspace, operationId }) {
    assertGitLookup({ workspace, operationId });
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      return (
        gitOperationFromRow(
          (await client.query("SELECT * FROM fleet_git_operations WHERE workspace=$1 AND operation_id=$2", [workspace, operationId])).rows[0],
        ) ?? null
      );
    } finally {
      client.release();
    }
  }

  async withGitFence({ workspace, taskId, epoch, ownerToken, operationId }, callback) {
    assertGitFenceRequest({ workspace, taskId, epoch, ownerToken, operationId }, callback);
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await client.query("BEGIN");
      const row = (await client.query("SELECT * FROM fleet_workspaces WHERE workspace=$1 FOR UPDATE", [workspace])).rows[0];
      const fleet = row && fleetView(row).fleet;
      const record = gitOperationFromRow(
        (await client.query("SELECT * FROM fleet_git_operations WHERE workspace=$1 AND operation_id=$2 FOR UPDATE", [workspace, operationId])).rows[0],
      );
      const assertValid = async () => gitFence(fleet, taskId, epoch, ownerToken, GIT_FENCE_MARGIN_MS, await postgresNowMs(client));
      await assertValid();
      assertGitOperationPending(record, taskId, epoch);
      let complete = false;
      const result = await callback({
        record,
        assertValid,
        complete: async () => {
          await assertValid();
          complete = true;
        },
      });
      await assertValid();
      if (!complete) throw new Error("Git callback did not complete operation");
      await client.query("UPDATE fleet_git_operations SET status='complete' WHERE workspace=$1 AND operation_id=$2 AND status='pending'", [
        workspace,
        operationId,
      ]);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await postgresRollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}
