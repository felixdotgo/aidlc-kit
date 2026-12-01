/**
 * PostgreSQL implementation of the BoardTx port (see tx.mjs): the SQL of the coordination tables, nothing else.
 */
const SELECT_BOARD_SQL = "SELECT * FROM coordination_workspaces WHERE workspace=$1";

const SELECT_IDEMPOTENT_SQL = "SELECT response, principal, payload_digest FROM coordination_idempotency WHERE workspace=$1 AND idempotency_key=$2";
const INSERT_IDEMPOTENT_SQL =
  "INSERT INTO coordination_idempotency (workspace, idempotency_key, response, principal, payload_digest, created_at) VALUES ($1,$2,$3,$4,$5,$6)";
// The batch is materialized: a plain IN subquery with LIMIT and SKIP LOCKED may be evaluated again per row and delete more than the limit.
const PURGE_IDEMPOTENT_SQL =
  "WITH batch AS MATERIALIZED (SELECT workspace, idempotency_key FROM coordination_idempotency " +
  "WHERE created_at < $1 ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED) " +
  "DELETE FROM coordination_idempotency d USING batch b WHERE d.workspace = b.workspace AND d.idempotency_key = b.idempotency_key";

const boardRow = (workspace, row) => ({ workspace, revision: Number(row.revision), board: row.board, updatedAt: row.updated_at });

/** Build the BoardTx port over a PostgreSQL client that is inside a transaction. */
export const createPostgresBoardTx = (client) => ({
  now: async () => Date.now(),
  ensureBoard: async (workspace, initial) => {
    await client.query("INSERT INTO coordination_workspaces VALUES ($1,0,$2,$3) ON CONFLICT DO NOTHING", [workspace, initial.board, initial.updatedAt]);
  },
  hasBoard: async (workspace) => (await client.query("SELECT 1 FROM coordination_workspaces WHERE workspace = $1", [workspace])).rows.length > 0,
  readBoard: async (workspace) => boardRow(workspace, (await client.query(SELECT_BOARD_SQL, [workspace])).rows[0]),
  lockBoard: async (workspace) => boardRow(workspace, (await client.query(`${SELECT_BOARD_SQL} FOR UPDATE`, [workspace])).rows[0]),
  getIdempotent: async (workspace, key) => {
    const row = (await client.query(SELECT_IDEMPOTENT_SQL, [workspace, key])).rows[0];
    return row && { response: row.response, principal: row.principal, digest: row.payload_digest };
  },
  putIdempotent: async (workspace, key, entry) => {
    await client.query(INSERT_IDEMPOTENT_SQL, [workspace, key, entry.response, entry.principal, entry.digest, entry.createdAt]);
  },
  purgeIdempotent: async (cutoff, limit) => (await client.query(PURGE_IDEMPOTENT_SQL, [cutoff, limit])).rowCount,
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
