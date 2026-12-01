/**
 * Barrel for the coordination board repositories: the pure board rules live in domain/board, the adapters in store/.
 */
import { DATABASE_BACKEND } from "./constants/index.mjs";
import { SqliteCoordinationRepository } from "./store/sqlite-coordination.mjs";
import { PostgresCoordinationRepository } from "./store/postgres-coordination.mjs";

export { CoordinationConflict } from "./domain/board.mjs";
export { SqliteCoordinationRepository, PostgresCoordinationRepository };

/** Create the coordination board repository for `config.database`: PostgreSQL at `config.postgresUrl`, otherwise SQLite at `config.sqlitePath`. */
export const createCoordinationRepository = (config) => {
  const options = { idempotencyTtlDays: config.idempotencyTtlDays };
  return config.database === DATABASE_BACKEND.POSTGRES
    ? new PostgresCoordinationRepository(config.postgresUrl, options)
    : new SqliteCoordinationRepository(config.sqlitePath, options);
};
