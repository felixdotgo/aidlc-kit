/**
 * Barrel for the canonical state repositories: the pure rules live in domain/, the SQLite and PostgreSQL adapters in store/.
 */
import { backendFactories } from "./store/backends.mjs";
import { SqliteStateRepository } from "./store/sqlite-state.mjs";
import { PostgresStateRepository } from "./store/postgres-state.mjs";

export { RevisionConflict } from "./domain/state-rules.mjs";
export { SqliteStateRepository, PostgresStateRepository };

/**
 * Create the state repository for `config.database` (see store/backends.mjs): PostgreSQL at `config.postgresUrl`, otherwise SQLite at `config.sqlitePath`.
 * `shared.pool` is the PostgreSQL pool shared by the repositories of the process; without it a PostgreSQL repository opens its own.
 */
export const createRepository = (config, shared = {}) =>
  backendFactories(config).state(config, { idempotencyTtlDays: config.idempotencyTtlDays, pool: shared.pool });
