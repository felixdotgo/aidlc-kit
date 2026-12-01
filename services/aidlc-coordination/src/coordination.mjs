/**
 * Barrel for the coordination board repositories: the pure board rules live in domain/board, the adapters in store/.
 */
import { backendFactories } from "./store/backends.mjs";
import { SqliteCoordinationRepository } from "./store/sqlite-coordination.mjs";
import { PostgresCoordinationRepository } from "./store/postgres-coordination.mjs";

export { CoordinationConflict } from "./domain/board.mjs";
export { SqliteCoordinationRepository, PostgresCoordinationRepository };

/**
 * Create the coordination board repository for `config.database` (see store/backends.mjs): PostgreSQL at `config.postgresUrl`, otherwise SQLite at `config.sqlitePath`.
 * `shared.pool` is the PostgreSQL pool shared by the repositories of the process; without it a PostgreSQL repository opens its own.
 */
export const createCoordinationRepository = (config, shared = {}) =>
  backendFactories(config).coordination(config, { idempotencyTtlDays: config.idempotencyTtlDays, pool: shared.pool });
