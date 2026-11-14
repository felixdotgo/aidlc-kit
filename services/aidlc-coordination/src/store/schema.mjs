/**
 * Database schema as data: the CREATE/ALTER statements of every adapter, per table family and dialect.
 * Statements are executed in order by the adapters; the SQL text is the single source of truth.
 */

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
