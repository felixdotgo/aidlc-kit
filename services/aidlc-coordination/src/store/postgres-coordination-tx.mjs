/**
 * PostgreSQL implementation of the BoardTx port (see tx.mjs): the SQL of the coordination tables, nothing else.
 */
const SELECT_BOARD_SQL = "SELECT * FROM coordination_workspaces WHERE workspace=$1";

const boardRow = (workspace, row) => ({ workspace, revision: Number(row.revision), board: row.board, updatedAt: row.updated_at });

/**
 * Snapshot carried by a revision conflict on PostgreSQL: workspace, revision and board, without updatedAt.
 * Kept from before the transaction scripts were shared; SQLite includes updatedAt.
 */
const conflictSnapshot = (current) => ({ workspace: current.workspace, revision: current.revision, board: current.board });

/** Build the BoardTx port over a PostgreSQL client that is inside a transaction. */
export const createPostgresBoardTx = (client) => ({
  now: async () => Date.now(),
  ensureBoard: async (workspace, initial) => {
    await client.query("INSERT INTO coordination_workspaces VALUES ($1,0,$2,$3) ON CONFLICT DO NOTHING", [workspace, initial.board, initial.updatedAt]);
  },
  hasBoard: async (workspace) => (await client.query("SELECT 1 FROM coordination_workspaces WHERE workspace = $1", [workspace])).rows.length > 0,
  readBoard: async (workspace) => boardRow(workspace, (await client.query(SELECT_BOARD_SQL, [workspace])).rows[0]),
  lockBoard: async (workspace) => boardRow(workspace, (await client.query(`${SELECT_BOARD_SQL} FOR UPDATE`, [workspace])).rows[0]),
  conflictSnapshot,
  getIdempotent: async (workspace, key) =>
    (await client.query("SELECT response FROM coordination_idempotency WHERE workspace=$1 AND idempotency_key=$2", [workspace, key])).rows[0]?.response,
  putIdempotent: async (workspace, key, response) => {
    await client.query("INSERT INTO coordination_idempotency VALUES ($1,$2,$3)", [workspace, key, response]);
  },
  saveBoard: async (workspace, next) => {
    await client.query("UPDATE coordination_workspaces SET revision=$1,board=$2,updated_at=$3 WHERE workspace=$4", [
      next.revision,
      next.board,
      next.updatedAt,
      workspace,
    ]);
  },
  appendEvent: async (event) => {
    await client.query("INSERT INTO coordination_events (workspace,task_id,type,revision,actor,digest,recorded_at) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
      event.workspace,
      event.taskId,
      event.type,
      event.revision,
      event.actor,
      event.digest,
      event.at,
    ]);
  },
  lastEventId: async (workspace) =>
    Number((await client.query("SELECT COALESCE(MAX(id), 0) AS id FROM coordination_events WHERE workspace = $1", [workspace])).rows[0].id),
  listEvents: async (workspace, cursor) =>
    (await client.query("SELECT * FROM coordination_events WHERE workspace=$1 AND id>$2 ORDER BY id LIMIT 100", [workspace, cursor])).rows.map((event) => ({
      id: Number(event.id),
      taskId: event.task_id,
      type: event.type,
      revision: Number(event.revision),
      actor: event.actor,
      recordedAt: event.recorded_at,
      digest: event.digest,
    })),
});
