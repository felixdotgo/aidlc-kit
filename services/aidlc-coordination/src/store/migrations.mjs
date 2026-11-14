/**
 * Versioned schema migrations as data: an ordered list of `{ version, name, sqlite, postgres }`, applied once each by migration-runner.mjs.
 * Migration 1 is the schema of the first versioned release (CREATE TABLE IF NOT EXISTS), so an existing database is adopted unchanged.
 * `sqliteColumns` lists columns that older SQLite databases may lack; each is added only when missing.
 */
import {
  COORDINATION_POSTGRES_DDL,
  COORDINATION_SQLITE_DDL,
  FLEET_POSTGRES_DDL,
  FLEET_SQLITE_DDL,
  STATE_POSTGRES_DDL,
  STATE_SQLITE_COLUMN_MIGRATIONS,
  STATE_SQLITE_DDL,
} from "./schema.mjs";

/** Table recording which migrations ran, in both dialects. */
export const SCHEMA_MIGRATIONS_TABLE = "schema_migrations";

/** Statement creating the migrations table (portable between SQLite and PostgreSQL). */
export const CREATE_SCHEMA_MIGRATIONS_DDL =
  `CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} ` + "(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)";

/** Every migration, ordered by ascending version. */
export const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "initial-schema",
    sqlite: Object.freeze([...STATE_SQLITE_DDL, ...FLEET_SQLITE_DDL, ...COORDINATION_SQLITE_DDL]),
    sqliteColumns: STATE_SQLITE_COLUMN_MIGRATIONS,
    postgres: Object.freeze([...STATE_POSTGRES_DDL, ...FLEET_POSTGRES_DDL, ...COORDINATION_POSTGRES_DDL]),
  }),
]);
