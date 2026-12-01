/**
 * Database schema as data: the CREATE/ALTER statements of every adapter, per table family and dialect.
 * Statements are executed in order by the adapters; the SQL text is the single source of truth.
 */

/** Audit additions (migration 2), SQLite dialect: the fleet mutation log. The audit columns of state_events are in AUDIT_SQLITE_COLUMN_MIGRATIONS. */
export const AUDIT_SQLITE_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS fleet_events (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, tool TEXT NOT NULL, " +
    "operation TEXT NOT NULL, principal TEXT NOT NULL, request_id TEXT, task_id TEXT, job_id TEXT, revision INTEGER NOT NULL, " +
    "recorded_at TEXT NOT NULL);",
  "CREATE INDEX IF NOT EXISTS fleet_events_workspace ON fleet_events (workspace, id);",
]);

/** Nullable audit columns added to state_events by migration 2; each is added only when missing. */
export const AUDIT_SQLITE_COLUMN_MIGRATIONS = Object.freeze([
  Object.freeze({ table: "state_events", column: "principal", ddl: "ALTER TABLE state_events ADD COLUMN principal TEXT" }),
  Object.freeze({ table: "state_events", column: "request_id", ddl: "ALTER TABLE state_events ADD COLUMN request_id TEXT" }),
]);

/** Audit additions (migration 2), PostgreSQL dialect: the same columns and table. */
export const AUDIT_POSTGRES_DDL = Object.freeze([
  "ALTER TABLE state_events ADD COLUMN IF NOT EXISTS principal TEXT",
  "ALTER TABLE state_events ADD COLUMN IF NOT EXISTS request_id TEXT",
  "CREATE TABLE IF NOT EXISTS fleet_events (id BIGSERIAL PRIMARY KEY, workspace TEXT NOT NULL, tool TEXT NOT NULL, " +
    "operation TEXT NOT NULL, principal TEXT NOT NULL, request_id TEXT, task_id TEXT, job_id TEXT, revision BIGINT NOT NULL, " +
    "recorded_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS fleet_events_workspace ON fleet_events (workspace, id)",
]);

/** Canonical lifecycle state tables, SQLite dialect. */
export const STATE_SQLITE_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS state_workspaces (workspace TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT " +
    "NULL, task_index TEXT NOT NULL, updated_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS state_events (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, revision " +
    "INTEGER NOT NULL, idempotency_key TEXT NOT NULL, command TEXT NOT NULL, recorded_at TEXT NOT NULL, UNIQUE(workspace, " +
    "revision));",
  "CREATE TABLE IF NOT EXISTS state_idempotency (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, response TEXT NOT " +
    "NULL, PRIMARY KEY(workspace, idempotency_key));",
  "CREATE TABLE IF NOT EXISTS state_request_fingerprints (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, digest " +
    "TEXT NOT NULL, PRIMARY KEY(workspace,idempotency_key));",
  "CREATE TABLE IF NOT EXISTS state_gate_snapshots (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, task_id TEXT NOT NULL, " +
    "gate TEXT NOT NULL, state_revision INTEGER NOT NULL, task_digest TEXT NOT NULL, integration_commit TEXT, review_text " +
    "TEXT NOT NULL, created_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS state_gate_checkpoints (workspace TEXT NOT NULL, task_id TEXT NOT NULL, snapshot_id TEXT NOT " +
    "NULL, gate TEXT NOT NULL, task_digest TEXT NOT NULL, state_revision INTEGER NOT NULL, integration_commit TEXT, status " +
    "TEXT NOT NULL, approval_revision INTEGER, PRIMARY KEY(workspace, task_id));",
]);

/** Columns added after the first release of the SQLite state tables; each is added only when missing. */
export const STATE_SQLITE_COLUMN_MIGRATIONS = Object.freeze([
  Object.freeze({ table: "state_gate_checkpoints", column: "phase", ddl: "ALTER TABLE state_gate_checkpoints ADD COLUMN phase TEXT" }),
  Object.freeze({
    table: "state_gate_snapshots",
    column: "task_digest",
    ddl: "ALTER TABLE state_gate_snapshots ADD COLUMN task_digest TEXT NOT NULL DEFAULT ''",
  }),
  Object.freeze({ table: "state_gate_snapshots", column: "integration_commit", ddl: "ALTER TABLE state_gate_snapshots ADD COLUMN integration_commit TEXT" }),
]);

/** Canonical lifecycle state tables and column additions, PostgreSQL dialect. */
export const STATE_POSTGRES_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS state_workspaces (workspace TEXT PRIMARY KEY, revision BIGINT NOT NULL, state JSONB NOT " +
    "NULL, task_index JSONB NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS state_events (id BIGSERIAL PRIMARY KEY, workspace TEXT NOT NULL, revision BIGINT NOT NULL, " +
    "idempotency_key TEXT NOT NULL, command JSONB NOT NULL, recorded_at TEXT NOT NULL, UNIQUE(workspace, revision))",
  "CREATE TABLE IF NOT EXISTS state_idempotency (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, response JSONB " +
    "NOT NULL, PRIMARY KEY(workspace, idempotency_key))",
  "CREATE TABLE IF NOT EXISTS state_request_fingerprints (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, digest " +
    "TEXT NOT NULL, PRIMARY KEY(workspace,idempotency_key))",
  "CREATE TABLE IF NOT EXISTS state_gate_snapshots (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, task_id TEXT NOT NULL, " +
    "gate TEXT NOT NULL, state_revision BIGINT NOT NULL, task_digest TEXT NOT NULL, integration_commit TEXT, review_text " +
    "TEXT NOT NULL, created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS state_gate_checkpoints (workspace TEXT NOT NULL, task_id TEXT NOT NULL, snapshot_id TEXT NOT " +
    "NULL, gate TEXT NOT NULL, task_digest TEXT NOT NULL, state_revision BIGINT NOT NULL, integration_commit TEXT, status " +
    "TEXT NOT NULL, approval_revision BIGINT, PRIMARY KEY(workspace, task_id))",
  "ALTER TABLE state_gate_checkpoints ADD COLUMN IF NOT EXISTS phase TEXT",
  "ALTER TABLE state_gate_snapshots ADD COLUMN IF NOT EXISTS task_digest TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE state_gate_snapshots ADD COLUMN IF NOT EXISTS integration_commit TEXT",
]);

/** Fleet tables, SQLite dialect. */
export const FLEET_SQLITE_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS fleet_workspaces (workspace TEXT PRIMARY KEY, revision INTEGER NOT NULL, fleet TEXT NOT NULL, updated_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS fleet_idempotency (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, response TEXT NOT " +
    "NULL, PRIMARY KEY(workspace,idempotency_key));",
  "CREATE TABLE IF NOT EXISTS fleet_git_operations (workspace TEXT NOT NULL, operation_id TEXT NOT NULL, task_id TEXT NOT " +
    "NULL, epoch INTEGER NOT NULL, ref TEXT NOT NULL, old_oid TEXT NOT NULL, new_oid TEXT NOT NULL, status TEXT NOT NULL, " +
    "PRIMARY KEY(workspace,operation_id));",
]);

/** Fleet tables, PostgreSQL dialect. */
export const FLEET_POSTGRES_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS fleet_workspaces (workspace TEXT PRIMARY KEY, revision BIGINT NOT NULL, fleet JSONB NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS fleet_idempotency (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, response JSONB " +
    "NOT NULL, PRIMARY KEY(workspace,idempotency_key))",
  "CREATE TABLE IF NOT EXISTS fleet_git_operations (workspace TEXT NOT NULL, operation_id TEXT NOT NULL, task_id TEXT NOT " +
    "NULL, epoch BIGINT NOT NULL, ref TEXT NOT NULL, old_oid TEXT NOT NULL, new_oid TEXT NOT NULL, status TEXT NOT NULL, " +
    "PRIMARY KEY(workspace,operation_id))",
]);

/** Coordination board tables, SQLite dialect. */
export const COORDINATION_SQLITE_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS coordination_workspaces (workspace TEXT PRIMARY KEY, revision INTEGER NOT NULL, board TEXT NOT NULL, updated_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS coordination_events (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, task_id " +
    "TEXT, type TEXT NOT NULL, revision INTEGER NOT NULL, actor TEXT NOT NULL, digest TEXT NOT NULL, recorded_at TEXT NOT " +
    "NULL);",
  "CREATE TABLE IF NOT EXISTS coordination_idempotency (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, response " +
    "TEXT NOT NULL, PRIMARY KEY(workspace, idempotency_key));",
]);

/** Coordination board tables, PostgreSQL dialect. */
export const COORDINATION_POSTGRES_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS coordination_workspaces (workspace TEXT PRIMARY KEY, revision BIGINT NOT NULL, board JSONB NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS coordination_events (id BIGSERIAL PRIMARY KEY, workspace TEXT NOT NULL, task_id TEXT, type " +
    "TEXT NOT NULL, revision BIGINT NOT NULL, actor TEXT NOT NULL, digest TEXT NOT NULL, recorded_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS coordination_idempotency (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, response " +
    "JSONB NOT NULL, PRIMARY KEY(workspace,idempotency_key))",
]);

/** The three idempotency tables of the service, one per store. */
const IDEMPOTENCY_TABLES = Object.freeze(["state_idempotency", "fleet_idempotency", "coordination_idempotency"]);

/**
 * Idempotency binding and retention (migration 3): the principal and the payload digest that first used a key, and the epoch
 * milliseconds it was stored at. All three are nullable, so a row written before the migration stays valid and replays as before.
 */
export const IDEMPOTENCY_SQLITE_COLUMN_MIGRATIONS = Object.freeze(
  IDEMPOTENCY_TABLES.flatMap((table) => [
    Object.freeze({ table, column: "principal", ddl: `ALTER TABLE ${table} ADD COLUMN principal TEXT` }),
    Object.freeze({ table, column: "payload_digest", ddl: `ALTER TABLE ${table} ADD COLUMN payload_digest TEXT` }),
    Object.freeze({ table, column: "created_at", ddl: `ALTER TABLE ${table} ADD COLUMN created_at INTEGER` }),
  ]),
);

/** Statements of migration 3 that need the new SQLite columns: stamp existing rows with the migration time, then index created_at. */
export const IDEMPOTENCY_SQLITE_AFTER_COLUMNS = Object.freeze(
  IDEMPOTENCY_TABLES.flatMap((table) => [
    `UPDATE ${table} SET created_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE created_at IS NULL;`,
    `CREATE INDEX IF NOT EXISTS ${table}_created_at ON ${table} (created_at);`,
  ]),
);

/** Idempotency binding and retention (migration 3), PostgreSQL dialect: the same columns, backfill and indexes. */
export const IDEMPOTENCY_POSTGRES_DDL = Object.freeze(
  IDEMPOTENCY_TABLES.flatMap((table) => [
    `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS principal TEXT`,
    `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS payload_digest TEXT`,
    `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS created_at BIGINT`,
    `UPDATE ${table} SET created_at = (extract(epoch from clock_timestamp()) * 1000)::bigint WHERE created_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS ${table}_created_at ON ${table} (created_at)`,
  ]),
);

/**
 * Event cursor indexes (migration 4). The "events since cursor" reads of state_events and coordination_events filter by workspace and
 * id and order by id, and the coordination board also asks for the highest id of a workspace. fleet_events is only written and
 * already has its (workspace, id) index since migration 2. The unique (workspace, revision) key of state_events cannot serve these reads.
 */
const EVENT_CURSOR_TABLES = Object.freeze(["state_events", "coordination_events"]);

/** Event cursor indexes (migration 4), SQLite dialect. */
export const EVENT_CURSOR_SQLITE_DDL = Object.freeze(
  EVENT_CURSOR_TABLES.map((table) => `CREATE INDEX IF NOT EXISTS ${table}_workspace ON ${table} (workspace, id);`),
);

/** Event cursor indexes (migration 4), PostgreSQL dialect. */
export const EVENT_CURSOR_POSTGRES_DDL = Object.freeze(
  EVENT_CURSOR_TABLES.map((table) => `CREATE INDEX IF NOT EXISTS ${table}_workspace ON ${table} (workspace, id)`),
);

/** Integrated jobs moved out of the live fleet document (migration 4), SQLite dialect; `seq` keeps the order of archiving. */
export const JOB_ARCHIVE_SQLITE_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS fleet_archived_jobs (seq INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, job_id TEXT NOT NULL, " +
    "task_id TEXT NOT NULL, job TEXT NOT NULL, archived_at INTEGER NOT NULL, UNIQUE(workspace, job_id));",
  "CREATE INDEX IF NOT EXISTS fleet_archived_jobs_task ON fleet_archived_jobs (workspace, task_id);",
]);

/** Integrated jobs moved out of the live fleet document (migration 4), PostgreSQL dialect. */
export const JOB_ARCHIVE_POSTGRES_DDL = Object.freeze([
  "CREATE TABLE IF NOT EXISTS fleet_archived_jobs (seq BIGSERIAL PRIMARY KEY, workspace TEXT NOT NULL, job_id TEXT NOT NULL, " +
    "task_id TEXT NOT NULL, job JSONB NOT NULL, archived_at BIGINT NOT NULL, UNIQUE(workspace, job_id))",
  "CREATE INDEX IF NOT EXISTS fleet_archived_jobs_task ON fleet_archived_jobs (workspace, task_id)",
]);
