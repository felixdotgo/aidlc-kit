/**
 * Barrel for the coordination board repositories: the pure board rules live in domain/board, the adapters in store/.
 */
import { DATABASE_BACKEND, ENV } from "./constants/index.mjs";
import { SqliteCoordinationRepository } from "./store/sqlite-coordination.mjs";
import { PostgresCoordinationRepository } from "./store/postgres-coordination.mjs";

export { CoordinationConflict } from "./domain/board.mjs";
export { SqliteCoordinationRepository, PostgresCoordinationRepository };

/** Create the coordination repository selected by the environment (SQLite unless PostgreSQL is configured). */
export const createCoordinationRepository = () =>
  process.env[ENV.MCP_STATE_DATABASE] === DATABASE_BACKEND.POSTGRES ? new PostgresCoordinationRepository() : new SqliteCoordinationRepository();
