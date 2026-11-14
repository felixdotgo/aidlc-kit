/**
 * SQLite adapter of fleet leases, jobs and Git operation intents: connection handling and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in sqlite-fleet-tx.mjs.
 */
import { FleetRepository } from "../usecases/repositories.mjs";
import { FLEET_SQLITE_DDL } from "./schema.mjs";
import { applySqliteSchema, defaultSqlitePath, openSqliteDatabase } from "./db-helpers.mjs";
import { createSqliteFleetTx } from "./sqlite-fleet-tx.mjs";
import { createSqliteTransactionRunner } from "./sqlite-transaction.mjs";

/** Fleet repository backed by SQLite. */
export class SqliteFleetRepository extends FleetRepository {
  constructor(filename = defaultSqlitePath()) {
    const db = openSqliteDatabase(filename);
    applySqliteSchema(db, FLEET_SQLITE_DDL);
    super(createSqliteTransactionRunner(db, createSqliteFleetTx));
    this.db = db;
  }

  close() {
    this.db.close();
  }
}
