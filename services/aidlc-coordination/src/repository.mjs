/**
 * Barrel for the canonical state repositories: the pure rules live in domain/, the SQLite and PostgreSQL adapters in store/.
 */
import { DATABASE_BACKEND } from "./constants/index.mjs";
import { SqliteStateRepository } from "./store/sqlite-state.mjs";
import { PostgresStateRepository } from "./store/postgres-state.mjs";

export { RevisionConflict } from "./domain/state-rules.mjs";
export { SqliteStateRepository, PostgresStateRepository };

/** Create the state repository for `config.database`: PostgreSQL at `config.postgresUrl`, otherwise SQLite at `config.sqlitePath`. */
export const createRepository = (config) => {
  const options = { idempotencyTtlDays: config.idempotencyTtlDays };
  return config.database === DATABASE_BACKEND.POSTGRES
    ? new PostgresStateRepository(config.postgresUrl, options)
    : new SqliteStateRepository(config.sqlitePath, options);
};
