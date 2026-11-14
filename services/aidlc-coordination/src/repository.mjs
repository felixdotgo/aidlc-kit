/**
 * Barrel for the canonical state repositories: the pure rules live in domain/, the SQLite and PostgreSQL adapters in store/.
 */
import { DATABASE_BACKEND, ENV } from "./constants/index.mjs";
import { SqliteStateRepository } from "./store/sqlite-state.mjs";
import { PostgresStateRepository } from "./store/postgres-state.mjs";

export { RevisionConflict } from "./domain/state-rules.mjs";
export { SqliteStateRepository, PostgresStateRepository };

/** Create the state repository selected by the environment (SQLite unless PostgreSQL is configured). */
export const createRepository = () =>
  process.env[ENV.MCP_STATE_DATABASE] === DATABASE_BACKEND.POSTGRES ? new PostgresStateRepository() : new SqliteStateRepository();
