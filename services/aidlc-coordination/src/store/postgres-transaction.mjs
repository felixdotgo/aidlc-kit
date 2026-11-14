/**
 * PostgreSQL transaction runner: one pooled client per transaction, rolled back on failure.
 */
import { postgresRollback } from "./db-helpers.mjs";

const BEGIN_WRITE = "BEGIN";
const BEGIN_READ = "BEGIN READ ONLY";

/**
 * Create the withTransaction function of a pool; `createTx(client)` builds the port handed to the transaction work.
 * The returned function has a `read` property: the same runner with a READ ONLY transaction (default isolation kept).
 */
export const createPostgresTransactionRunner = (pool, createTx) => {
  const runner = (begin) => async (work) => {
    const client = await pool.connect();
    try {
      await client.query(begin);
      const result = await work(createTx(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await postgresRollback(client);
      throw error;
    } finally {
      client.release();
    }
  };
  const withTransaction = runner(BEGIN_WRITE);
  withTransaction.read = runner(BEGIN_READ);
  return withTransaction;
};
