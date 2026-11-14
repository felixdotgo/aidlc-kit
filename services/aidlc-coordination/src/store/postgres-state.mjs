/**
 * PostgreSQL adapter of the canonical lifecycle state: connection pool and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in postgres-state-tx.mjs.
 */
import pg from "pg";
import { ENV } from "../constants/index.mjs";
import { StateRepository } from "../usecases/repositories.mjs";
import { STATE_POSTGRES_DDL } from "./schema.mjs";
import { createPostgresStateTx } from "./postgres-state-tx.mjs";
import { createPostgresTransactionRunner } from "./postgres-transaction.mjs";

/** Canonical lifecycle state repository backed by PostgreSQL. */
export class PostgresStateRepository extends StateRepository {
  constructor(connectionString = process.env[ENV.MCP_STATE_POSTGRES_URL]) {
    if (!connectionString) throw new Error("MCP_STATE_POSTGRES_URL is required for PostgreSQL");
    const pool = new pg.Pool({ connectionString });
    super(createPostgresTransactionRunner(pool, STATE_POSTGRES_DDL, createPostgresStateTx));
    this.pool = pool;
  }

  async close() {
    await this.pool.end();
  }
}
