/**
 * PostgreSQL adapter of fleet leases, jobs and Git operation intents: connection pool and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in postgres-fleet-tx.mjs; leases use the database clock.
 */
import pg from "pg";
import { ENV } from "../constants/index.mjs";
import { FleetRepository } from "../usecases/repositories.mjs";
import { FLEET_POSTGRES_DDL } from "./schema.mjs";
import { createPostgresFleetTx } from "./postgres-fleet-tx.mjs";
import { createPostgresTransactionRunner } from "./postgres-transaction.mjs";

/** Fleet repository backed by PostgreSQL. */
export class PostgresFleetRepository extends FleetRepository {
  constructor(connectionString = process.env[ENV.MCP_STATE_POSTGRES_URL]) {
    if (!connectionString) throw new Error("MCP_STATE_POSTGRES_URL is required");
    const pool = new pg.Pool({ connectionString });
    super(createPostgresTransactionRunner(pool, FLEET_POSTGRES_DDL, createPostgresFleetTx));
    this.pool = pool;
  }

  async close() {
    await this.pool.end();
  }
}
