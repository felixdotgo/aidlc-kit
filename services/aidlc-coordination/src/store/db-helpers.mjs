/**
 * Low-level database helpers shared by the store adapters: JSON codec, SQLite open, schema runners, rollback and clock queries.
 * No SQL for domain tables lives here.
 */
import Database from "better-sqlite3";

const SQLITE_BUSY_TIMEOUT_MS = 5000;

/** Query used by the readiness check. */
export const PING_QUERY = "SELECT 1";

/** Decode a JSON column. */
export const parse = (value) => JSON.parse(value);
/** Encode a value for a JSON text column. */
export const encode = (value) => JSON.stringify(value);

/** Open a SQLite database in WAL mode with a busy timeout. */
export const openSqliteDatabase = (filename) => {
  const db = new Database(filename);
  db.pragma("journal_mode = WAL");
  db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  return db;
};

/** Run all statements of a SQLite schema in one exec call. */
export const applySqliteSchema = (db, statements) => {
  db.exec(statements.join("\n"));
};

/** Add every migration column that is not yet present in its SQLite table. */
export const ensureSqliteColumns = (db, migrations) => {
  for (const { table, column, ddl } of migrations) {
    if (
      !db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((info) => info.name === column)
    )
      db.exec(ddl);
  }
};

/** Run PostgreSQL schema statements sequentially on a client. */
export const applyPostgresSchema = async (client, statements) => {
  for (const statement of statements) await client.query(statement);
};

/** Roll back a SQLite transaction, ignoring a failed rollback. */
export const sqliteRollback = (db) => {
  try {
    db.exec("ROLLBACK");
  } catch {}
};

/** Roll back a PostgreSQL transaction, ignoring a failed rollback; resolves to whether the rollback succeeded. */
export const postgresRollback = async (client) => {
  try {
    await client.query("ROLLBACK");
    return true;
  } catch {
    return false;
  }
};

/**
 * Watch a checked-out pooled client for `error` events. node-postgres emits one when the backend of a client is terminated or the
 * network drops, and an `error` event nobody listens to ends the process. `failure()` is the first error seen (undefined when none);
 * `stop()` removes the listener and must run before the client is released (the pool adds its own idle listener then).
 * A client with a failure is never reused: release it with `failure()` as the release argument.
 */
export const trackClientErrors = (client) => {
  let failure;
  const onError = (error) => {
    failure ??= error;
  };
  client.on("error", onError);
  return { failure: () => failure, stop: () => client.removeListener("error", onError) };
};

/** Database clock in epoch milliseconds, used to fence leases against a single time source. */
export const postgresNowMs = async (client) => Number((await client.query("SELECT extract(epoch from clock_timestamp()) * 1000 AS ms")).rows[0].ms);

const SQLITE_NOW_MS_SQL = "SELECT unixepoch('subsec') * 1000 AS ms";

/** SQLite clock in whole epoch milliseconds, asked from the database like postgresNowMs. */
export const sqliteNowMs = (db) => Math.round(Number(db.prepare(SQLITE_NOW_MS_SQL).get().ms));
