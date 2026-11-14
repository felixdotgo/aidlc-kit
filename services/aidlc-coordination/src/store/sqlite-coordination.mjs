/**
 * SQLite adapter of the coordination board: connection handling and the transaction runner.
 * The transaction scripts are in usecases/, the SQL in sqlite-coordination-tx.mjs.
 */
import { CoordinationRepository } from "../usecases/repositories.mjs";
import { BOARD_PRECONDITION_ERROR } from "../domain/board.mjs";
import { COORDINATION_SQLITE_DDL } from "./schema.mjs";
import { applySqliteSchema, defaultSqlitePath, openSqliteDatabase } from "./db-helpers.mjs";
import { createSqliteBoardTx } from "./sqlite-coordination-tx.mjs";
import { createSqliteTransactionRunner } from "./sqlite-transaction.mjs";

/** Coordination board repository backed by SQLite. */
export class SqliteCoordinationRepository extends CoordinationRepository {
  constructor(filename = defaultSqlitePath()) {
    const db = openSqliteDatabase(filename);
    applySqliteSchema(db, COORDINATION_SQLITE_DDL);
    super(createSqliteTransactionRunner(db, createSqliteBoardTx));
    this.db = db;
  }

  /** SQLite rejects a negative expected revision as a precondition failure; PostgreSQL reports it as a revision conflict. */
  async apply(workspace, expectedRevision, idempotencyKey, actor, role, command) {
    if (expectedRevision < 0) throw new Error(BOARD_PRECONDITION_ERROR);
    return super.apply(workspace, expectedRevision, idempotencyKey, actor, role, command);
  }

  close() {
    this.db.close();
  }
}
