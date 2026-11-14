/**
 * Barrel for the fleet repositories: the pure lease rules live in domain/fleet-commands, the adapters in store/.
 */
import { DATABASE_BACKEND, ENV } from "./constants/index.mjs";
import { SqliteFleetRepository } from "./store/sqlite-fleet.mjs";
import { PostgresFleetRepository } from "./store/postgres-fleet.mjs";

export { FleetConflict, applyFleetCommand, featureReady, validateCanonicalFeature, validateFeature } from "./domain/fleet-commands.mjs";
export { SqliteFleetRepository, PostgresFleetRepository };

/** Create the fleet repository selected by the environment (SQLite unless PostgreSQL is configured). */
export const createFleetRepository = () =>
  process.env[ENV.MCP_STATE_DATABASE] === DATABASE_BACKEND.POSTGRES ? new PostgresFleetRepository() : new SqliteFleetRepository();
