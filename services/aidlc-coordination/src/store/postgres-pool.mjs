/**
 * PostgreSQL connection pool of the service: one pool shared by the three repositories of a process, or a private pool when a
 * repository is constructed directly with a URL. Pool settings are optional; without them the driver defaults apply.
 * Nothing here holds a connection between calls, and no LISTEN/NOTIFY connection exists: the change notifier behind
 * workspace_wait is in-process, so a statement timeout only ever applies to short statements run through the pool.
 */
import pg from "pg";
import { LOG_LEVEL_ERROR, writeStderrLine } from "../stderr-log.mjs";

const LOG_EVENT_POOL_ERROR = "postgres_pool_error";
const LOG_MESSAGE_MAX_CHARS = 500;

/** Log an error of an idle pooled connection (the server restarted, the network dropped): one line, no connection string. */
const logPoolError = (error) =>
  writeStderrLine({
    ts: new Date().toISOString(),
    level: LOG_LEVEL_ERROR,
    event: LOG_EVENT_POOL_ERROR,
    name: error?.name,
    code: error?.code,
    message: String(error?.message).slice(0, LOG_MESSAGE_MAX_CHARS),
  });

/**
 * Create a pool. `max` caps the connections (driver default when absent); `statementTimeoutMs` makes the server cancel any statement
 * that runs longer and `acquireTimeoutMs` ends the wait for a free connection (no timeout when absent or 0). An error of an idle
 * connection is logged: without a listener the driver would end the process with it.
 */
export const createPostgresPool = ({ connectionString, max, statementTimeoutMs, acquireTimeoutMs }) => {
  const pool = new pg.Pool({
    connectionString,
    ...(max ? { max } : {}),
    ...(statementTimeoutMs ? { statement_timeout: statementTimeoutMs } : {}),
    ...(acquireTimeoutMs ? { connectionTimeoutMillis: acquireTimeoutMs } : {}),
  });
  pool.on("error", logPoolError);
  return pool;
};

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
