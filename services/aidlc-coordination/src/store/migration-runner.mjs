/**
 * Applies the versioned migrations of migrations.mjs to one SQLite database or one PostgreSQL pool.
 * Applying is idempotent and safe to run concurrently: SQLite holds BEGIN IMMEDIATE, PostgreSQL holds an advisory lock.
 */
import { CREATE_SCHEMA_MIGRATIONS_DDL, MIGRATIONS, SCHEMA_MIGRATIONS_TABLE } from "./migrations.mjs";
import { applyPostgresSchema, applySqliteSchema, ensureSqliteColumns, postgresRollback, sqliteRollback, trackClientErrors } from "./db-helpers.mjs";

/** Advisory lock key serialising concurrent PostgreSQL migration runs. */
const MIGRATION_LOCK_KEY = "7261038512";

/** Lifts the pool's statement timeout for the current migration transaction only. */
const NO_STATEMENT_TIMEOUT_SQL = "SET LOCAL statement_timeout = 0";

/**
 * How long a migration waits for any lock before it gives up (milliseconds). Without it a DDL statement queues behind a long
 * transaction and every query behind the DDL then queues too; with it the migration fails fast and nothing is left half applied.
 */
export const MIGRATION_LOCK_TIMEOUT_MS = 10000;
const LOCK_NOT_AVAILABLE = "55P03";
const MS_PER_SECOND = 1000;
const SET_LOCK_TIMEOUT_SQL = "SELECT set_config('lock_timeout', $1, true)";

const lockTimeoutError = (error, lockTimeoutMs) =>
  new Error(
    `migration could not take its database locks within ${lockTimeoutMs / MS_PER_SECOND} s because a long-running transaction holds them; ` +
      "nothing was changed. Stop or wait for that transaction, or run `npm run migrate` in a quieter window",
    { cause: error },
  );

const insertSqlite = `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (version, name, applied_at) VALUES (?, ?, ?)`;
const insertPostgres = `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (version, name, applied_at) VALUES ($1, $2, $3)`;

/** The migrations whose version is not in `appliedVersions`, in order. */
export const pendingMigrations = (appliedVersions, migrations = MIGRATIONS) => migrations.filter((migration) => !appliedVersions.includes(migration.version));

const sqliteApplied = (db) => {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(SCHEMA_MIGRATIONS_TABLE);
  if (!exists) return [];
  return db.prepare(`SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE}`).all().map((row) => Number(row.version));
};

const postgresApplied = async (client) => {
  const exists = (await client.query("SELECT to_regclass($1) AS name", [SCHEMA_MIGRATIONS_TABLE])).rows[0].name;
  if (!exists) return [];
  return (await client.query(`SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE}`)).rows.map((row) => Number(row.version));
};

/** Versions of the migrations a SQLite database has not applied yet. */
export const sqlitePendingVersions = (db) => pendingMigrations(sqliteApplied(db)).map((migration) => migration.version);

/** Versions of the migrations a PostgreSQL database has not applied yet. */
export const postgresPendingVersions = async (pool) => {
  const client = await pool.connect();
  const watch = trackClientErrors(client);
  try {
    const applied = await postgresApplied(client);
    if (watch.failure()) throw watch.failure();
    return pendingMigrations(applied).map((migration) => migration.version);
  } finally {
    watch.stop();
    client.release(watch.failure());
  }
};

/** Apply every pending migration to a SQLite database inside one BEGIN IMMEDIATE transaction; returns the versions applied. */
export const applySqliteMigrations = (db, migrations = MIGRATIONS) => {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(CREATE_SCHEMA_MIGRATIONS_DDL);
    const applied = [];
    for (const migration of pendingMigrations(sqliteApplied(db), migrations)) {
      applySqliteSchema(db, migration.sqlite);
      ensureSqliteColumns(db, migration.sqliteColumns ?? []);
      applySqliteSchema(db, migration.sqliteAfterColumns ?? []);
      db.prepare(insertSqlite).run(migration.version, migration.name, new Date().toISOString());
      applied.push(migration.version);
    }
    db.exec("COMMIT");
    return applied;
  } catch (error) {
    sqliteRollback(db);
    throw error;
  }
};

/** Apply every pending migration to a PostgreSQL database under an advisory lock in one transaction; returns the versions applied. */
export const applyPostgresMigrations = async (pool, migrations = MIGRATIONS, { lockTimeoutMs = MIGRATION_LOCK_TIMEOUT_MS } = {}) => {
  const client = await pool.connect();
  const watch = trackClientErrors(client);
  try {
    await client.query("BEGIN");
    // A migration (an index over a large table, a backfill) may legitimately outlast the statement timeout of the service pool.
    await client.query(NO_STATEMENT_TIMEOUT_SQL);
    await client.query("SELECT pg_advisory_xact_lock($1::bigint)", [MIGRATION_LOCK_KEY]);
    // After the advisory lock (a second migrator may legitimately wait for the first): every lock the migration itself needs is bounded.
    await client.query(SET_LOCK_TIMEOUT_SQL, [String(lockTimeoutMs)]);
    await client.query(CREATE_SCHEMA_MIGRATIONS_DDL);
    const applied = [];
    for (const migration of pendingMigrations(await postgresApplied(client), migrations)) {
      await applyPostgresSchema(client, migration.postgres);
      await client.query(insertPostgres, [migration.version, migration.name, new Date().toISOString()]);
      applied.push(migration.version);
    }
    if (watch.failure()) throw watch.failure();
    await client.query("COMMIT");
    return applied;
  } catch (error) {
    if (!watch.failure()) await postgresRollback(client);
    throw error?.code === LOCK_NOT_AVAILABLE ? lockTimeoutError(error, lockTimeoutMs) : error;
  } finally {
    watch.stop();
    client.release(watch.failure());
  }
};
