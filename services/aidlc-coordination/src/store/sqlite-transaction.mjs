/**
 * SQLite transaction runner: explicit BEGIN / COMMIT / ROLLBACK behind a per-connection async mutex.
 * One connection serves every request, so a transaction held open across an await must exclude all other work on it.
 * Write transactions use BEGIN IMMEDIATE; read-only ones use a deferred BEGIN so they never take the write lock (WAL readers do not block).
 */
import { sqliteRollback } from "./db-helpers.mjs";

const BEGIN_WRITE = "BEGIN IMMEDIATE";
const BEGIN_READ = "BEGIN";

const ignore = () => {};

/**
 * Create the withTransaction function of one SQLite connection.
 * `createTx(db)` builds the port handed to the transaction work; transactions run strictly one after the other.
 * The returned function has a `read` property: the same runner with a deferred (read-only) transaction.
 */
export const createSqliteTransactionRunner = (db, createTx) => {
  let tail = Promise.resolve();
  const runExclusive = async (begin, work) => {
    db.exec(begin);
    try {
      const result = await work(createTx(db));
      db.exec("COMMIT");
      return result;
    } catch (error) {
      sqliteRollback(db);
      throw error;
    }
  };
  const runner = (begin) => (work) => {
    const run = tail.then(() => runExclusive(begin, work));
    tail = run.then(ignore, ignore);
    return run;
  };
  const withTransaction = runner(BEGIN_WRITE);
  withTransaction.read = runner(BEGIN_READ);
  return withTransaction;
};
