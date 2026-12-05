/**
 * SQLite adapter of fleet leases, jobs and Git operation intents: connection handling and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in sqlite-fleet-tx.mjs.
 */
import { FleetRepository } from "../usecases/repositories.mjs";
import { PING_QUERY, openSqliteDatabase } from "./db-helpers.mjs";
import { applySqliteMigrations, sqlitePendingVersions } from "./migration-runner.mjs";
import { createSqliteFleetTx } from "./sqlite-fleet-tx.mjs";
import { createSqliteTransactionRunner } from "./sqlite-transaction.mjs";

/** Fleet repository backed by SQLite. */
export class SqliteFleetRepository extends FleetRepository {
  constructor(filename, options) {
    const db = openSqliteDatabase(filename);
    super(createSqliteTransactionRunner(db, createSqliteFleetTx), options);
    this.db = db;
  }

  /** Apply the pending schema migrations; returns the versions applied. */
  migrate() {
    return applySqliteMigrations(this.db);
  }

  /** Versions of the schema migrations the database has not applied yet. */
  pendingMigrations() {
    return sqlitePendingVersions(this.db);
  }

  /** Trivial query proving the connection is usable. */
  ping() {
    this.db.prepare(PING_QUERY).get();
  }

  close() {
    return this.closeAfterPurge(() => this.db.close());
  }
}
