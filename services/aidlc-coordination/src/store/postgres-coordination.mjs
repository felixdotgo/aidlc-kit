/**
 * PostgreSQL persistence adapter for the coordination board: SQL and transaction scripts only.
 * Board rules come from the pure domain/board module, shared with the SQLite adapter.
 */
import pg from "pg";
import { BOARD_EVENT, ENV, PAGE_LIMIT } from "../constants/index.mjs";
import {
  BOARD_PRECONDITION_ERROR,
  CoordinationConflict,
  applyBoardCommand,
  boardEventDigest,
  boardResponse,
  emptyBoard,
  isBoardPreconditionValid,
} from "../domain/board.mjs";
import { COORDINATION_POSTGRES_DDL } from "./schema.mjs";
import { applyPostgresSchema, postgresRollback } from "./db-helpers.mjs";

const INSERT_BOARD_WORKSPACE = "INSERT INTO coordination_workspaces VALUES ($1,0,$2,$3) ON CONFLICT DO NOTHING";

const insertBoardWorkspace = (client, workspace) => client.query(INSERT_BOARD_WORKSPACE, [workspace, emptyBoard(), new Date().toISOString()]);

/** Coordination board repository backed by PostgreSQL. */
export class PostgresCoordinationRepository {
  constructor(connectionString = process.env[ENV.MCP_STATE_POSTGRES_URL]) {
    if (!connectionString) throw new Error("MCP_STATE_POSTGRES_URL is required for PostgreSQL");
    this.pool = new pg.Pool({ connectionString });
  }

  async #init(client) {
    await applyPostgresSchema(client, COORDINATION_POSTGRES_DDL);
  }

  async get(workspace, filters = {}) {
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await insertBoardWorkspace(client, workspace);
      const row = (await client.query("SELECT * FROM coordination_workspaces WHERE workspace=$1", [workspace])).rows[0];
      return {
        workspace,
        revision: Number(row.revision),
        board: {
          tasks: Object.values(row.board.tasks)
            .filter((task) => !filters.assignee || task.assignees.includes(filters.assignee))
            .slice(0, Math.min(filters.limit ?? PAGE_LIMIT.DEFAULT, PAGE_LIMIT.MAX)),
        },
        updatedAt: row.updated_at,
      };
    } finally {
      client.release();
    }
  }

  async eventsSince(workspace, cursor = 0, filters = {}) {
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      return (await client.query("SELECT * FROM coordination_events WHERE workspace=$1 AND id>$2 ORDER BY id LIMIT 100", [workspace, cursor])).rows
        .filter((event) => !filters.actor || event.actor === filters.actor || event.type === BOARD_EVENT.MENTION)
        .map((event) => ({
          cursor: Number(event.id),
          taskId: event.task_id,
          type: event.type,
          revision: Number(event.revision),
          actor: event.actor,
          timestamp: event.recorded_at,
          digest: event.digest,
        }));
    } finally {
      client.release();
    }
  }

  async thread(workspace, taskId, cursor = 0, limit = PAGE_LIMIT.DEFAULT) {
    const state = await this.get(workspace);
    const client = await this.pool.connect();
    try {
      const row = (await client.query("SELECT board FROM coordination_workspaces WHERE workspace=$1", [workspace])).rows[0];
      if (!row.board.tasks[taskId]) throw new Error("task not found");
      return {
        revision: state.revision,
        task: row.board.tasks[taskId],
        comments: (row.board.comments[taskId] ?? []).filter((item) => item.id > cursor).slice(0, Math.min(limit, PAGE_LIMIT.MAX)),
      };
    } finally {
      client.release();
    }
  }

  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command) {
    if (!isBoardPreconditionValid(expectedRevision, idempotencyKey, actor, role)) throw new Error(BOARD_PRECONDITION_ERROR);
    const client = await this.pool.connect();
    try {
      await this.#init(client);
      await client.query("BEGIN");
      await insertBoardWorkspace(client, workspace);
      const cached = (
        await client.query("SELECT response FROM coordination_idempotency WHERE workspace=$1 AND idempotency_key=$2", [workspace, idempotencyKey])
      ).rows[0];
      if (cached) {
        await client.query("COMMIT");
        return cached.response;
      }
      const row = (await client.query("SELECT * FROM coordination_workspaces WHERE workspace=$1 FOR UPDATE", [workspace])).rows[0];
      const current = { workspace, revision: Number(row.revision), board: row.board, updatedAt: row.updated_at };
      if (current.revision !== expectedRevision) throw new CoordinationConflict({ workspace, revision: current.revision, board: current.board });
      const { board, taskId, type, at } = applyBoardCommand(current.board, command, actor, role, Date.now(), current);
      const revision = current.revision + 1;
      const response = boardResponse(workspace, revision, board, at);
      await client.query("UPDATE coordination_workspaces SET revision=$1,board=$2,updated_at=$3 WHERE workspace=$4", [revision, board, at, workspace]);
      await client.query("INSERT INTO coordination_events (workspace,task_id,type,revision,actor,digest,recorded_at) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
        workspace,
        taskId,
        type,
        revision,
        actor,
        boardEventDigest(type, taskId, revision),
        at,
      ]);
      await client.query("INSERT INTO coordination_idempotency VALUES ($1,$2,$3)", [workspace, idempotencyKey, response]);
      await client.query("COMMIT");
      return response;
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
