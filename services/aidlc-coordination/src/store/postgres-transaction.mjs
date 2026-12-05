/**
 * PostgreSQL transaction runner: one pooled client per transaction, rolled back on failure.
 */
import { ServiceBusyError } from "../errors.mjs";
import { postgresRollback, trackClientErrors } from "./db-helpers.mjs";

const BEGIN_WRITE = "BEGIN";
const BEGIN_READ = "BEGIN READ ONLY";

/** SQLSTATE codes of a request the database could not take right now, with the transaction rolled back: retrying is safe. */
const BUSY_SQLSTATES = Object.freeze([
  "57014", // query_canceled: the statement timeout (or a cancel) ended the statement
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "55P03", // lock_not_available
]);
/** The text node-postgres gives when no pooled connection became free within `connectionTimeoutMillis`. */
const ACQUIRE_TIMEOUT_MESSAGE = "timeout exceeded when trying to connect";

/** Whether a failure is the database being busy rather than a bug: an acquire timeout or one of the busy SQLSTATE codes. */
export const isPostgresBusy = (error) => BUSY_SQLSTATES.includes(error?.code) || error?.message === ACQUIRE_TIMEOUT_MESSAGE;

/** The error to throw for a failure: the retryable `ServiceBusyError` for a busy database, the failure itself otherwise. */
const translate = (error) => (isPostgresBusy(error) ? new ServiceBusyError({ cause: error }) : error);

/**
 * Create the withTransaction function of a pool; `createTx(client)` builds the port handed to the transaction work.
 * The returned function has a `read` property: the same runner with a READ ONLY transaction (default isolation kept).
 */
export const createPostgresTransactionRunner = (pool, createTx) => {
  const runner = (begin) => async (work) => {
    const client = await pool.connect().catch((error) => {
      throw translate(error);
    });
    // An error event of the connection (its backend was terminated) fails this transaction instead of ending the process.
    const watch = trackClientErrors(client);
    let healthy = true;
    try {
      await client.query(begin);
      const result = await work(createTx(client));
      if (watch.failure()) throw watch.failure();
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // The rollback ends whatever the failed transaction held; a connection that cannot even roll back is discarded, not reused.
      healthy = !watch.failure() && (await postgresRollback(client));
      throw translate(error);
    } finally {
      watch.stop();
      client.release(healthy && !watch.failure() ? undefined : (watch.failure() ?? true));
    }
  };
  const withTransaction = runner(BEGIN_WRITE);
  withTransaction.read = runner(BEGIN_READ);
  return withTransaction;
};
