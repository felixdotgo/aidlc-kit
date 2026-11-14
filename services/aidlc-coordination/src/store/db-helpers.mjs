/**
 * Low-level database helpers shared by the store adapters: JSON codec, SQLite open, schema runners, rollback and clock queries.
 * No SQL for domain tables lives here.
 */
import Database from "better-sqlite3";
import { ENV } from "../constants/index.mjs";

const SQLITE_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_SQLITE_PATH = "./data/mcp-state.db";

/** SQLite file used when the adapter is constructed without an explicit filename (read at call time). */
export const defaultSqlitePath = () => process.env[ENV.MCP_STATE_SQLITE_PATH] ?? DEFAULT_SQLITE_PATH;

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

/** Roll back a PostgreSQL transaction, ignoring a failed rollback. */
export const postgresRollback = async (client) => {
  try {
    await client.query("ROLLBACK");
  } catch {}
};

/** Database clock in epoch milliseconds, used to fence leases against a single time source. */
export const postgresNowMs = async (client) => Number((await client.query("SELECT extract(epoch from clock_timestamp()) * 1000 AS ms")).rows[0].ms);
