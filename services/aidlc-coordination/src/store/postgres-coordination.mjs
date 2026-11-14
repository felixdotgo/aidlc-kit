/**
 * PostgreSQL adapter of the coordination board: connection pool and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in postgres-coordination-tx.mjs.
 */
import pg from "pg";
import { ENV } from "../constants/index.mjs";
import { CoordinationRepository } from "../usecases/repositories.mjs";
import { COORDINATION_POSTGRES_DDL } from "./schema.mjs";
import { createPostgresBoardTx } from "./postgres-coordination-tx.mjs";
import { createPostgresTransactionRunner } from "./postgres-transaction.mjs";

/** Coordination board repository backed by PostgreSQL. */
export class PostgresCoordinationRepository extends CoordinationRepository {
  constructor(connectionString = process.env[ENV.MCP_STATE_POSTGRES_URL]) {
    if (!connectionString) throw new Error("MCP_STATE_POSTGRES_URL is required for PostgreSQL");
    const pool = new pg.Pool({ connectionString });
    super(createPostgresTransactionRunner(pool, COORDINATION_POSTGRES_DDL, createPostgresBoardTx));
    this.pool = pool;
  }

  async close() {
    await this.pool.end();
  }
}
