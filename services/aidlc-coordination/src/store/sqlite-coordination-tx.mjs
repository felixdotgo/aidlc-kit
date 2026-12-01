/**
 * SQLite implementation of the BoardTx port (see tx.mjs): the SQL of the coordination tables, nothing else.
 */
import { encode, parse } from "./db-helpers.mjs";

const SELECT_IDEMPOTENT_SQL = "SELECT response, principal, payload_digest FROM coordination_idempotency WHERE workspace = ? AND idempotency_key = ?";
const INSERT_IDEMPOTENT_SQL =
  "INSERT INTO coordination_idempotency (workspace, idempotency_key, response, principal, payload_digest, created_at) VALUES (?, ?, ?, ?, ?, ?)";
const PURGE_IDEMPOTENT_SQL =
  "DELETE FROM coordination_idempotency WHERE (workspace, idempotency_key) IN " +
  "(SELECT workspace, idempotency_key FROM coordination_idempotency WHERE created_at < ? ORDER BY created_at, workspace, idempotency_key LIMIT ?)";

const boardRow = (workspace, row) => ({ workspace, revision: Number(row.revision), board: parse(row.board), updatedAt: row.updated_at });

/** Build the BoardTx port over an open SQLite connection (inside a transaction opened by the runner). */
export const createSqliteBoardTx = (db) => {
  const readBoard = async (workspace) => boardRow(workspace, db.prepare("SELECT * FROM coordination_workspaces WHERE workspace = ?").get(workspace));
  return {
    now: async () => Date.now(),
    ensureBoard: async (workspace, initial) => {
      db.prepare("INSERT OR IGNORE INTO coordination_workspaces VALUES (?, 0, ?, ?)").run(workspace, encode(initial.board), initial.updatedAt);
    },
    hasBoard: async (workspace) => db.prepare("SELECT 1 FROM coordination_workspaces WHERE workspace = ?").get(workspace) !== undefined,
    readBoard,
    lockBoard: readBoard,
    getIdempotent: async (workspace, key) => {
      const row = db.prepare(SELECT_IDEMPOTENT_SQL).get(workspace, key);
      return row && { response: parse(row.response), principal: row.principal, digest: row.payload_digest };
    },
    putIdempotent: async (workspace, key, entry) => {
      db.prepare(INSERT_IDEMPOTENT_SQL).run(workspace, key, encode(entry.response), entry.principal, entry.digest, entry.createdAt);
    },
    purgeIdempotent: async (cutoff, limit) => db.prepare(PURGE_IDEMPOTENT_SQL).run(cutoff, limit).changes,
    saveBoard: async (workspace, next) => {
      db.prepare("UPDATE coordination_workspaces SET revision = ?, board = ?, updated_at = ? WHERE workspace = ?").run(
        next.revision,
        encode(next.board),
        next.updatedAt,
        workspace,
      );
    },
    appendEvent: async (event) => {
      db.prepare("INSERT INTO coordination_events (workspace, task_id, type, revision, actor, digest, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        event.workspace,
        event.taskId,
        event.type,
        event.revision,
        event.actor,
        event.digest,
        event.at,
      );
    },
    lastEventId: async (workspace) =>
      Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM coordination_events WHERE workspace = ?").get(workspace).id),
    listEvents: async (workspace, cursor) =>
      db
        .prepare("SELECT * FROM coordination_events WHERE workspace = ? AND id > ? ORDER BY id ASC LIMIT 100")
        .all(workspace, cursor)
        .map((event) => ({
          id: event.id,
          taskId: event.task_id,
          type: event.type,
          revision: event.revision,
          actor: event.actor,
          recordedAt: event.recorded_at,
          digest: event.digest,
        })),
  };
};
