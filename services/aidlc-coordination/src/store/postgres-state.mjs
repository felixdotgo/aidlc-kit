/**
 * PostgreSQL persistence adapter for the canonical lifecycle state: SQL and transaction scripts only.
 * Decisions (integrity, lead policy, gate rules) come from the pure domain modules.
 */
import { resolve } from "node:path";
import pg from "pg";
import { emptyState } from "../lifecycle-core.mjs";
import { ENV, GATE_CHECKPOINT_STATUS, STATE_COMMAND, STATE_OPERATION, TASK_STATUS } from "../constants/index.mjs";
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
import { STATE_POSTGRES_DDL } from "./schema.mjs";
import { applyPostgresSchema, postgresNowMs, postgresRollback } from "./db-helpers.mjs";
import { postgresConsumeCheckpoint, postgresGateCheckpointRowForUpdate, postgresGateSnapshotRow } from "./state-tables.mjs";
import {
  postgresHasPendingGitOperationIfPresent,
  postgresReadFleet,
  postgresReadFleetForUpdate,
  postgresReadFleetForUpdateIfPresent,
} from "./fleet-tables.mjs";

const INSERT_WORKSPACE_NAMED =
  "INSERT INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES ($1, 0, $2, $3, $4) ON CONFLICT DO NOTHING";
const INSERT_WORKSPACE_POSITIONAL = "INSERT INTO state_workspaces VALUES ($1,0,$2,$3,$4) ON CONFLICT DO NOTHING";
const CHECKPOINT_CHANGED_MESSAGE = "checkpoint changed before fenced side effect";
const GATE_INBOX_SQL =
  'SELECT id,task_id AS "taskId",gate,state_revision AS "stateRevision",task_digest AS "taskDigest",integration_commit AS "integrationCommit",' +
  'review_text AS "reviewText",created_at AS "createdAt" FROM state_gate_snapshots WHERE workspace=$1 ORDER BY created_at DESC,id DESC LIMIT 100';
const GATE_CHECKPOINT_SQL =
  'SELECT snapshot_id AS "snapshotId",gate,phase,task_digest AS "taskDigest",state_revision AS "stateRevision",integration_commit AS "integrationCommit",' +
  'status,approval_revision AS "approvalRevision" FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2';

const currentFromRow = (row) => ({
  workspace: row.workspace,
  revision: Number(row.revision),
  state: upgradeStoredState(row.state),
  index: row.task_index,
  updatedAt: row.updated_at,
});

const insertWorkspace = (client, workspace, sql) => client.query(sql, [workspace, emptyState(), emptyIndex(0), new Date().toISOString()]);

const checkRequestFingerprint = async (client, workspace, key, principal, operation, payload) => {
  if (!principal) return;
  const digest = requestHash(principal, operation, payload);
  const row = (await client.query("SELECT digest FROM state_request_fingerprints WHERE workspace=$1 AND idempotency_key=$2", [workspace, key])).rows[0];
  if (classifyFingerprint(row ? row.digest : undefined, digest) === FINGERPRINT_STATUS.MATCH) return;
  assertNotLegacyKey((await client.query("SELECT 1 FROM state_idempotency WHERE workspace=$1 AND idempotency_key=$2", [workspace, key])).rowCount);
  await client.query("INSERT INTO state_request_fingerprints VALUES ($1,$2,$3)", [workspace, key, digest]);
};

const cachedResponse = async (client, workspace, idempotencyKey) =>
  (await client.query("SELECT response FROM state_idempotency WHERE workspace=$1 AND idempotency_key=$2", [workspace, idempotencyKey])).rows[0];

/** Canonical lifecycle state repository backed by PostgreSQL. */
export class PostgresStateRepository {
  constructor(connectionString = process.env[ENV.MCP_STATE_POSTGRES_URL]) {
    if (!connectionString) throw new Error("MCP_STATE_POSTGRES_URL is required for PostgreSQL");
    this.pool = new pg.Pool({ connectionString });
  }

  async #init(client) {
    await applyPostgresSchema(client, STATE_POSTGRES_DDL);
  }

  async get(workspace) {
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await insertWorkspace(client, workspace, INSERT_WORKSPACE_NAMED);
      const row = (await client.query("SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = $1", [workspace]))
        .rows[0];
      return { ...row, revision: Number(row.revision), state: upgradeStoredState(row.state), index: row.task_index };
    } finally {
      client.release();
    }
  }

  async eventsSince(workspace, cursor = 0) {
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      return (
        await client.query("SELECT id, revision, command, recorded_at FROM state_events WHERE workspace = $1 AND id > $2 ORDER BY id ASC LIMIT 100", [
          workspace,
          cursor,
        ])
      ).rows.map((row) => ({ cursor: Number(row.id), revision: Number(row.revision), command: row.command, recordedAt: row.recorded_at }));
    } finally {
      client.release();
    }
  }

  async apply(workspace, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, principal) {
    assertApplyPreconditions(expectedRevision, idempotencyKey, clientProjectRoot);
    const actionRoot = resolve(clientProjectRoot);
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await client.query("BEGIN");
      if (leadEpoch !== undefined) {
        const fleet = await postgresReadFleetForUpdate(client, workspace);
        verifyFence(fleet, command.taskId, leadEpoch, leadOwnerToken, await postgresNowMs(client));
        if (await postgresHasPendingGitOperationIfPresent(client, workspace, command.taskId)) throw new Error("pending Git operation requires reconciliation");
      }
      await insertWorkspace(client, workspace, INSERT_WORKSPACE_NAMED);
      const row = (
        await client.query("SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = $1 FOR UPDATE", [workspace])
      ).rows[0];
      const current = currentFromRow(row);
      const operationPayload = { expectedRevision, command, clientProjectRoot, leadEpoch, leadOwnerToken };
      await checkRequestFingerprint(client, workspace, idempotencyKey, principal, STATE_OPERATION.APPLY, operationPayload);
      const stored = await cachedResponse(client, workspace, idempotencyKey);
      if (stored) {
        await client.query("COMMIT");
        return stored.response;
      }
      if (current.revision !== expectedRevision) throw new RevisionConflict(current);
      const next = applyStateCommand(current, command);
      const { revision, updatedAt, response } = stateMutationResponse(workspace, current, next, actionRoot);
      if (leadEpoch !== undefined) {
        rejectLeadApprovals(current.state, next.state);
        assertLeadTransitions(current.state, next.state);
      }
      await client.query("UPDATE state_workspaces SET revision = $1, state = $2, task_index = $3, updated_at = $4 WHERE workspace = $5", [
        revision,
        next.state,
        next.index,
        updatedAt,
        workspace,
      ]);
      if (leadEpoch !== undefined) {
        const checkpointId = (await postgresReadFleet(client, workspace))?.leads?.[command.taskId]?.checkpointSnapshotId;
        if (checkpointId) await postgresConsumeCheckpoint(client, workspace, command.taskId, checkpointId, CHECKPOINT_CHANGED_MESSAGE);
      }
      await client.query("INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at) VALUES ($1, $2, $3, $4, $5)", [
        workspace,
        revision,
        idempotencyKey,
        command,
        updatedAt,
      ]);
      await client.query("INSERT INTO state_idempotency (workspace, idempotency_key, response) VALUES ($1, $2, $3)", [workspace, idempotencyKey, response]);
      await client.query("COMMIT");
      return response;
    } catch (error) {
      await postgresRollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async gateInbox(workspace) {
    const current = await this.get(workspace);
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      return (await client.query(GATE_INBOX_SQL, [workspace])).rows
        .filter(
          (item) =>
            current.state.tasks[item.taskId]?.status === TASK_STATUS.BLOCKED_ON_USER && item.taskDigest === taskDigest(current.state.tasks[item.taskId]),
        )
        .map((item) => ({ ...item, currentRevision: current.revision }));
    } finally {
      client.release();
    }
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
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await client.query("BEGIN");
      if (leadEpoch !== undefined) {
        const fleet = await postgresReadFleetForUpdate(client, workspace);
        verifyFence(fleet, taskId, leadEpoch, leadOwnerToken, await postgresNowMs(client));
      }
      await insertWorkspace(client, workspace, INSERT_WORKSPACE_POSITIONAL);
      const row = (await client.query("SELECT * FROM state_workspaces WHERE workspace=$1 FOR UPDATE", [workspace])).rows[0];
      const operationPayload = { expectedRevision, taskId, gate, reviewText, leadEpoch, integrationCommit, leadOwnerToken, checkpoint };
      await checkRequestFingerprint(client, workspace, idempotencyKey, principal, STATE_OPERATION.GATE_SNAPSHOT_PUT, operationPayload);
      const cached = await cachedResponse(client, workspace, idempotencyKey);
      if (cached) {
        await client.query("COMMIT");
        return cached.response;
      }
      const current = currentFromRow(row);
      if (current.revision !== expectedRevision) throw new RevisionConflict(current);
      if (checkpoint) {
        const prior = (await client.query("SELECT status FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2 FOR UPDATE", [workspace, taskId]))
          .rows[0];
        if (prior?.status === GATE_CHECKPOINT_STATUS.APPROVED) throw new Error("approved checkpoint must be reconciled before replacement");
      }
      const boundReviewText = reviewWithCommit(gate, reviewText, integrationCommit);
      validateGateSnapshot(current, taskId, gate, boundReviewText, integrationCommit);
      const item = buildSnapshotItem(workspace, taskId, gate, current, boundReviewText, integrationCommit);
      await client.query("INSERT INTO state_gate_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING", [
        item.id,
        workspace,
        taskId,
        gate,
        current.revision,
        item.taskDigest,
        item.integrationCommit,
        boundReviewText,
        item.createdAt,
      ]);
      item.createdAt = (await client.query("SELECT created_at FROM state_gate_snapshots WHERE id=$1", [item.id])).rows[0].created_at;
      if (checkpoint) {
        await client.query(
          "INSERT INTO state_gate_checkpoints " +
            "(workspace,task_id,snapshot_id,gate,task_digest,state_revision,integration_commit,status,approval_revision,phase) " +
            "VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',NULL,$8) ON CONFLICT(workspace,task_id) DO UPDATE SET " +
            "snapshot_id=excluded.snapshot_id,gate=excluded.gate,task_digest=excluded.task_digest," +
            "state_revision=excluded.state_revision,integration_commit=excluded.integration_commit,status='pending'," +
            "approval_revision=NULL,phase=excluded.phase",
          [workspace, taskId, item.id, gate, item.taskDigest, current.revision, item.integrationCommit, current.state.tasks[taskId].phase],
        );
      }
      await client.query("INSERT INTO state_idempotency VALUES ($1,$2,$3)", [workspace, idempotencyKey, item]);
      await client.query("COMMIT");
      return item;
    } catch (error) {
      await postgresRollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async gateCheckpoint(workspace, taskId) {
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      const row = (await client.query(GATE_CHECKPOINT_SQL, [workspace, taskId])).rows[0];
      return row
        ? { ...row, stateRevision: Number(row.stateRevision), approvalRevision: row.approvalRevision === null ? null : Number(row.approvalRevision) }
        : null;
    } finally {
      client.release();
    }
  }

  /** Shared transaction script of approveGate and rejectGate; `spec.decide` produces the mutation and `spec.finish` records the checkpoint outcome. */
  async #decideGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, clientProjectRoot, principal, spec) {
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await client.query("BEGIN");
      const fleet = await postgresReadFleetForUpdateIfPresent(client, workspace);
      await insertWorkspace(client, workspace, INSERT_WORKSPACE_POSITIONAL);
      const row = (await client.query("SELECT * FROM state_workspaces WHERE workspace=$1 FOR UPDATE", [workspace])).rows[0];
      await checkRequestFingerprint(client, workspace, idempotencyKey, principal, spec.operation, spec.payload);
      const cached = await cachedResponse(client, workspace, idempotencyKey);
      if (cached) {
        await client.query("COMMIT");
        return cached.response;
      }
      const current = currentFromRow(row);
      if (current.revision !== expectedRevision) throw new RevisionConflict(current);
      const gateSnapshot = await postgresGateSnapshotRow(client, workspace, gateSnapshotId);
      const checkpointRow = await postgresGateCheckpointRowForUpdate(client, workspace, taskId);
      assertCheckpointAllowsDecision(fleet?.supervisors?.[taskId], checkpointRow, gateSnapshotId, spec.decision);
      const next = spec.decide(current, gateSnapshot);
      const { revision, updatedAt, response } = stateMutationResponse(workspace, current, next, resolve(clientProjectRoot));
      await client.query("UPDATE state_workspaces SET revision=$1,state=$2,task_index=$3,updated_at=$4 WHERE workspace=$5", [
        revision,
        next.state,
        next.index,
        updatedAt,
        workspace,
      ]);
      await spec.finish(client, revision);
      await client.query("INSERT INTO state_events (workspace,revision,idempotency_key,command,recorded_at) VALUES ($1,$2,$3,$4,$5)", [
        workspace,
        revision,
        idempotencyKey,
        spec.event,
        updatedAt,
      ]);
      await client.query("INSERT INTO state_idempotency VALUES ($1,$2,$3)", [workspace, idempotencyKey, response]);
      await client.query("COMMIT");
      return response;
    } catch (error) {
      await postgresRollback(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async approveGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, source, clientProjectRoot, integrationCommit, principal) {
    assertGateDecisionPreconditions(idempotencyKey, clientProjectRoot, GATE_DECISION.APPROVE);
    return this.#decideGate(workspace, expectedRevision, idempotencyKey, taskId, gateSnapshotId, clientProjectRoot, principal, {
      operation: STATE_OPERATION.GATE_APPROVE,
      payload: { expectedRevision, taskId, gateSnapshotId, source, clientProjectRoot, integrationCommit },
      decision: GATE_DECISION.APPROVE,
      decide: (current, gateSnapshot) => approveSnapshot(current, gateSnapshot, taskId, source, integrationCommit),
      finish: (client, revision) =>
        client.query(
          "UPDATE state_gate_checkpoints SET status='approved',approval_revision=$1 WHERE workspace=$2 AND task_id=$3 AND snapshot_id=$4 AND status='pending'",
          [revision, workspace, taskId, gateSnapshotId],
        ),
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
      finish: (client) =>
        client.query("UPDATE state_gate_checkpoints SET status='rejected' WHERE workspace=$1 AND task_id=$2 AND snapshot_id=$3 AND status='pending'", [
          workspace,
          taskId,
          gateSnapshotId,
        ]),
      event: { type: STATE_COMMAND.GATE_REJECT, taskId, snapshotId: gateSnapshotId },
    });
  }

  async close() {
    await this.pool.end();
  }
}
