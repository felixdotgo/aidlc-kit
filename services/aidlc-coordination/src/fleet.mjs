/**
 * Barrel for the fleet repositories: the pure lease rules live in domain/fleet-commands, the adapters in store/.
 */
import { DATABASE_BACKEND } from "./constants/index.mjs";
import { SqliteFleetRepository } from "./store/sqlite-fleet.mjs";
import { PostgresFleetRepository } from "./store/postgres-fleet.mjs";

export { FleetConflict, applyFleetCommand, featureReady, validateCanonicalFeature, validateFeature } from "./domain/fleet-commands.mjs";
export { SqliteFleetRepository, PostgresFleetRepository };

/** Create the fleet repository for `config.database`: PostgreSQL at `config.postgresUrl`, otherwise SQLite at `config.sqlitePath`. */
export const createFleetRepository = (config) => {
  const options = { idempotencyTtlDays: config.idempotencyTtlDays };
  return config.database === DATABASE_BACKEND.POSTGRES
    ? new PostgresFleetRepository(config.postgresUrl, options)
    : new SqliteFleetRepository(config.sqlitePath, options);
};
