/**
 * SQLite transaction runner: explicit BEGIN IMMEDIATE / COMMIT / ROLLBACK behind a per-connection async mutex.
 * One connection serves every request, so a transaction held open across an await must exclude all other work on it.
 */
import { sqliteRollback } from "./db-helpers.mjs";

const ignore = () => {};

/**
 * Create the withTransaction function of one SQLite connection.
 * `createTx(db)` builds the port handed to the transaction work; transactions run strictly one after the other.
 */
export const createSqliteTransactionRunner = (db, createTx) => {
  let tail = Promise.resolve();
  const runExclusive = async (work) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = await work(createTx(db));
      db.exec("COMMIT");
      return result;
    } catch (error) {
      sqliteRollback(db);
      throw error;
    }
  };
  return (work) => {
    const run = tail.then(() => runExclusive(work));
    tail = run.then(ignore, ignore);
    return run;
  };
};
