/**
 * Versioned schema migrations as data: an ordered list of `{ version, name, sqlite, postgres }`, applied once each by migration-runner.mjs.
 * Migration 1 is the schema of the first versioned release (CREATE TABLE IF NOT EXISTS), so an existing database is adopted unchanged.
 * `sqliteColumns` lists columns that older SQLite databases may lack; each is added only when missing. `sqliteAfterColumns` runs after them.
 */
import {
  AUDIT_POSTGRES_DDL,
  AUDIT_SQLITE_COLUMN_MIGRATIONS,
  AUDIT_SQLITE_DDL,
  COORDINATION_POSTGRES_DDL,
  COORDINATION_SQLITE_DDL,
  EVENT_CURSOR_POSTGRES_DDL,
  EVENT_CURSOR_SQLITE_DDL,
  FLEET_POSTGRES_DDL,
  IDEMPOTENCY_POSTGRES_DDL,
  IDEMPOTENCY_SQLITE_AFTER_COLUMNS,
  IDEMPOTENCY_SQLITE_COLUMN_MIGRATIONS,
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
  // Additive only: nullable principal and request_id on state_events and the new fleet_events table; existing rows stay valid.
  Object.freeze({
    version: 2,
    name: "audit-trail",
    sqlite: AUDIT_SQLITE_DDL,
    sqliteColumns: AUDIT_SQLITE_COLUMN_MIGRATIONS,
    postgres: AUDIT_POSTGRES_DDL,
  }),
  // Additive only: nullable principal, payload_digest and created_at on the three idempotency tables; existing rows are stamped with the
  // migration time, so retention never removes them earlier than the TTL after the upgrade.
  Object.freeze({
    version: 3,
    name: "idempotency-binding-and-retention",
    sqlite: Object.freeze([]),
    sqliteColumns: IDEMPOTENCY_SQLITE_COLUMN_MIGRATIONS,
    sqliteAfterColumns: IDEMPOTENCY_SQLITE_AFTER_COLUMNS,
    postgres: IDEMPOTENCY_POSTGRES_DDL,
  }),
  // Additive only: (workspace, id) indexes behind the "events since cursor" reads of state_events and coordination_events; no data changes.
  Object.freeze({
    version: 4,
    name: "event-cursor-indexes",
    sqlite: EVENT_CURSOR_SQLITE_DDL,
    postgres: EVENT_CURSOR_POSTGRES_DDL,
  }),
]);
