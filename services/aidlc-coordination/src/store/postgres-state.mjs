/**
 * PostgreSQL adapter of the canonical lifecycle state: connection pool and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in postgres-state-tx.mjs.
 */
import { PING_QUERY } from "./db-helpers.mjs";
import { closePostgresPool, resolvePostgresPool } from "./postgres-pool.mjs";
import { StateRepository } from "../usecases/repositories.mjs";
import { applyPostgresMigrations, postgresPendingVersions } from "./migration-runner.mjs";
import { createPostgresStateTx } from "./postgres-state-tx.mjs";
import { createPostgresTransactionRunner } from "./postgres-transaction.mjs";

/** Canonical lifecycle state repository backed by PostgreSQL. */
export class PostgresStateRepository extends StateRepository {
  constructor(connectionString, options) {
    if (!connectionString) throw new Error("MCP_STATE_POSTGRES_URL is required for PostgreSQL");
    const { pool, ownsPool } = resolvePostgresPool(connectionString, options);
    super(createPostgresTransactionRunner(pool, createPostgresStateTx), options);
    this.pool = pool;
    this.ownsPool = ownsPool;
  }

  /** Apply the pending schema migrations; returns the versions applied. */
  async migrate() {
    return applyPostgresMigrations(this.pool);
  }

  /** Versions of the schema migrations the database has not applied yet. */
  async pendingMigrations() {
    return postgresPendingVersions(this.pool);
  }

  /** Trivial query proving the pool can reach the database. */
  async ping() {
    await this.pool.query(PING_QUERY);
  }

  async close() {
    await this.closeAfterPurge(() => closePostgresPool(this));
  }
}
