/**
 * PostgreSQL connection pool of the service: one pool shared by the three repositories of a process, or a private pool when a
 * repository is constructed directly with a URL. Pool settings are optional; without them the driver defaults apply.
 * Nothing here holds a connection between calls, and no LISTEN/NOTIFY connection exists: the change notifier behind
 * workspace_wait is in-process, so a statement timeout only ever applies to short statements run through the pool.
 */
import pg from "pg";

/**
 * Create a pool. `max` caps the connections (driver default when absent); `statementTimeoutMs` makes the server cancel any statement
 * that runs longer (no timeout when absent or 0).
 */
export const createPostgresPool = ({ connectionString, max, statementTimeoutMs }) =>
  new pg.Pool({
    connectionString,
    ...(max ? { max } : {}),
    ...(statementTimeoutMs ? { statement_timeout: statementTimeoutMs } : {}),
  });

/** The pool a repository uses: the shared one given in `options.pool` (not owned), otherwise a new private pool (owned) for the URL. */
export const resolvePostgresPool = (connectionString, options) =>
  options?.pool ? { pool: options.pool, ownsPool: false } : { pool: createPostgresPool({ connectionString }), ownsPool: true };

/** End a repository's pool, unless it is shared: the owner of a shared pool ends it once, after the repositories are closed. */
export const closePostgresPool = async ({ pool, ownsPool }) => {
  if (ownsPool) await pool.end();
};

/** Wrap a shared pool so that it is ended exactly once, however many times `close` is called (pg throws on a second `end`). */
export const sharedPostgresPool = (pool) => {
  let ending = null;
  return { pool, close: () => (ending ??= pool.end()) };
};
