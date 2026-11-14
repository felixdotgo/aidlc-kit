/**
 * PostgreSQL transaction runner: one pooled client per transaction, rolled back on failure.
 */
import { postgresRollback } from "./db-helpers.mjs";

/** Create the withTransaction function of a pool; `createTx(client)` builds the port handed to the transaction work. */
export const createPostgresTransactionRunner = (pool, createTx) => async (work) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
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
