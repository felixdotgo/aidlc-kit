/**
 * PostgreSQL transaction runner: one pooled client per transaction, schema applied first, rolled back on failure.
 */
import { applyPostgresSchema, postgresRollback } from "./db-helpers.mjs";

/** Create the withTransaction function of a pool; `createTx(client)` builds the port handed to the transaction work. */
export const createPostgresTransactionRunner = (pool, schemaStatements, createTx) => async (work) => {
  const client = await pool.connect();
  try {
    await applyPostgresSchema(client, schemaStatements);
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
