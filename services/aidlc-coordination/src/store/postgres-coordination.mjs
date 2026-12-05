/**
 * PostgreSQL adapter of the coordination board: connection pool and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in postgres-coordination-tx.mjs.
 */
import { PING_QUERY } from "./db-helpers.mjs";
import { closePostgresPool, resolvePostgresPool } from "./postgres-pool.mjs";
import { CoordinationRepository } from "../usecases/repositories.mjs";
import { applyPostgresMigrations, postgresPendingVersions } from "./migration-runner.mjs";
import { createPostgresBoardTx } from "./postgres-coordination-tx.mjs";
import { createPostgresTransactionRunner } from "./postgres-transaction.mjs";

/** Coordination board repository backed by PostgreSQL. */
export class PostgresCoordinationRepository extends CoordinationRepository {
  constructor(connectionString, options) {
    if (!connectionString) throw new Error("MCP_STATE_POSTGRES_URL is required for PostgreSQL");
    const { pool, ownsPool } = resolvePostgresPool(connectionString, options);
    super(createPostgresTransactionRunner(pool, createPostgresBoardTx), options);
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
