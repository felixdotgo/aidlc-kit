/**
 * SQLite adapter of the coordination board: connection handling and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in sqlite-coordination-tx.mjs.
 */
import { CoordinationRepository } from "../usecases/repositories.mjs";
import { BOARD_PRECONDITION_ERROR } from "../domain/board.mjs";
import { PING_QUERY, openSqliteDatabase } from "./db-helpers.mjs";
import { applySqliteMigrations, sqlitePendingVersions } from "./migration-runner.mjs";
import { createSqliteBoardTx } from "./sqlite-coordination-tx.mjs";
import { createSqliteTransactionRunner } from "./sqlite-transaction.mjs";

/** Coordination board repository backed by SQLite. */
export class SqliteCoordinationRepository extends CoordinationRepository {
  constructor(filename) {
    const db = openSqliteDatabase(filename);
    super(createSqliteTransactionRunner(db, createSqliteBoardTx));
    this.db = db;
  }

  /** SQLite rejects a negative expected revision as a precondition failure; PostgreSQL reports it as a revision conflict. */
  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command) {
    if (expectedRevision < 0) throw new Error(BOARD_PRECONDITION_ERROR);
    return super.apply(workspace, expectedRevision, idempotencyKey, actor, role, command);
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
    this.db.close();
  }
}
