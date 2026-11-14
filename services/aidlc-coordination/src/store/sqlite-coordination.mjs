/**
 * SQLite persistence adapter for the coordination board: SQL and transaction scripts only.
 * Board rules come from the pure domain/board module.
 */
import { BOARD_EVENT, PAGE_LIMIT } from "../constants/index.mjs";
import {
  BOARD_PRECONDITION_ERROR,
  CoordinationConflict,
  applyBoardCommand,
  boardEventDigest,
  boardResponse,
  emptyBoard,
  isBoardPreconditionValid,
} from "../domain/board.mjs";
import { COORDINATION_SQLITE_DDL } from "./schema.mjs";
import { applySqliteSchema, defaultSqlitePath, encode, openSqliteDatabase, parse, sqliteRollback } from "./db-helpers.mjs";

/** Coordination board repository backed by SQLite. */
export class SqliteCoordinationRepository {
  constructor(filename = defaultSqlitePath()) {
    this.db = openSqliteDatabase(filename);
    applySqliteSchema(this.db, COORDINATION_SQLITE_DDL);
  }

  #ensure(workspace) {
    this.db.prepare("INSERT OR IGNORE INTO coordination_workspaces VALUES (?, 0, ?, ?)").run(workspace, encode(emptyBoard()), new Date().toISOString());
  }

  #current(workspace) {
    this.#ensure(workspace);
    const row = this.db.prepare("SELECT * FROM coordination_workspaces WHERE workspace = ?").get(workspace);
    return { workspace, revision: Number(row.revision), board: parse(row.board), updatedAt: row.updated_at };
  }

  async get(workspace, filters = {}) {
    const current = this.#current(workspace);
    const tasks = Object.values(current.board.tasks)
      .filter((task) => (!filters.assignee || task.assignees.includes(filters.assignee)) && (!filters.watch || filters.watch.includes(task.id)))
      .slice(0, Math.min(filters.limit ?? PAGE_LIMIT.DEFAULT, PAGE_LIMIT.MAX));
    const cursor = Number(this.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM coordination_events WHERE workspace = ?").get(workspace).id);
    return { ...current, board: { tasks }, cursor };
  }

  async thread(workspace, taskId, cursor = 0, limit = PAGE_LIMIT.DEFAULT) {
    const current = this.#current(workspace);
    if (!current.board.tasks[taskId]) throw new Error("task not found");
    return {
      revision: current.revision,
      task: current.board.tasks[taskId],
      comments: (current.board.comments[taskId] ?? []).filter((item) => item.id > cursor).slice(0, Math.min(limit, PAGE_LIMIT.MAX)),
    };
  }

  async eventsSince(workspace, cursor = 0, filters = {}) {
    this.#ensure(workspace);
    return this.db
      .prepare("SELECT * FROM coordination_events WHERE workspace = ? AND id > ? ORDER BY id ASC LIMIT 100")
      .all(workspace, cursor)
      .filter((event) => !filters.actor || event.actor === filters.actor || event.type === BOARD_EVENT.MENTION || event.type === BOARD_EVENT.CLAIM_EXPIRED)
      .map((event) => ({
        cursor: event.id,
        taskId: event.task_id,
        type: event.type,
        revision: event.revision,
        actor: event.actor,
        timestamp: event.recorded_at,
        digest: event.digest,
      }));
  }

  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command) {
    if (expectedRevision < 0 || !isBoardPreconditionValid(expectedRevision, idempotencyKey, actor, role)) throw new Error(BOARD_PRECONDITION_ERROR);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const cached = this.db
        .prepare("SELECT response FROM coordination_idempotency WHERE workspace = ? AND idempotency_key = ?")
        .get(workspace, idempotencyKey);
      if (cached) {
        this.db.exec("COMMIT");
        return parse(cached.response);
      }
      const current = this.#current(workspace);
      if (current.revision !== expectedRevision) throw new CoordinationConflict(current);
      const { board, taskId, type, at } = applyBoardCommand(current.board, command, actor, role, Date.now(), current);
      const revision = current.revision + 1;
      const response = boardResponse(workspace, revision, board, at);
      this.db
        .prepare("UPDATE coordination_workspaces SET revision = ?, board = ?, updated_at = ? WHERE workspace = ?")
        .run(revision, encode(board), at, workspace);
      this.db
        .prepare("INSERT INTO coordination_events (workspace, task_id, type, revision, actor, digest, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(workspace, taskId, type, revision, actor, boardEventDigest(type, taskId, revision), at);
      this.db.prepare("INSERT INTO coordination_idempotency VALUES (?, ?, ?)").run(workspace, idempotencyKey, encode(response));
      this.db.exec("COMMIT");
      return response;
    } catch (error) {
      sqliteRollback(this.db);
      throw error;
    }
  }

  close() {
    this.db.close();
  }
}
