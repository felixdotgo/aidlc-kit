/**
 * SQLite adapter of the canonical lifecycle state: connection handling and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in sqlite-state-tx.mjs.
 */
import { StateRepository } from "../usecases/repositories.mjs";
import { STATE_SQLITE_COLUMN_MIGRATIONS, STATE_SQLITE_DDL } from "./schema.mjs";
import { applySqliteSchema, defaultSqlitePath, ensureSqliteColumns, openSqliteDatabase } from "./db-helpers.mjs";
import { createSqliteStateTx } from "./sqlite-state-tx.mjs";
import { createSqliteTransactionRunner } from "./sqlite-transaction.mjs";

/** Canonical lifecycle state repository backed by SQLite. */
export class SqliteStateRepository extends StateRepository {
  constructor(filename = defaultSqlitePath()) {
    const db = openSqliteDatabase(filename);
    applySqliteSchema(db, STATE_SQLITE_DDL);
    ensureSqliteColumns(db, STATE_SQLITE_COLUMN_MIGRATIONS);
    super(createSqliteTransactionRunner(db, createSqliteStateTx));
    this.db = db;
  }

  close() {
    this.db.close();
  }
}
