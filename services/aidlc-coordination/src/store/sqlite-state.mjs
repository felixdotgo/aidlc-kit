/**
 * SQLite adapter of the canonical lifecycle state: connection handling and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in sqlite-state-tx.mjs.
 */
import { StateRepository } from "../usecases/repositories.mjs";
import { PING_QUERY, openSqliteDatabase } from "./db-helpers.mjs";
import { applySqliteMigrations, sqlitePendingVersions } from "./migration-runner.mjs";
import { createSqliteStateTx } from "./sqlite-state-tx.mjs";
import { createSqliteTransactionRunner } from "./sqlite-transaction.mjs";

/** Canonical lifecycle state repository backed by SQLite. */
export class SqliteStateRepository extends StateRepository {
  constructor(filename, options) {
    const db = openSqliteDatabase(filename);
    super(createSqliteTransactionRunner(db, createSqliteStateTx), options);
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
