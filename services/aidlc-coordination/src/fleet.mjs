/**
 * Barrel for the fleet repositories: the pure lease rules live in domain/fleet-commands, the adapters in store/.
 */
import { backendFactories } from "./store/backends.mjs";
import { SqliteFleetRepository } from "./store/sqlite-fleet.mjs";
import { PostgresFleetRepository } from "./store/postgres-fleet.mjs";

export { FleetConflict, applyFleetCommand, featureReady, validateCanonicalFeature, validateFeature } from "./domain/fleet-commands.mjs";
export { SqliteFleetRepository, PostgresFleetRepository };

/**
 * Create the fleet repository for `config.database` (see store/backends.mjs): PostgreSQL at `config.postgresUrl`, otherwise SQLite at `config.sqlitePath`.
 * `shared.pool` is the PostgreSQL pool shared by the repositories of the process; without it a PostgreSQL repository opens its own.
 */
export const createFleetRepository = (config, shared = {}) =>
  backendFactories(config).fleet(config, { idempotencyTtlDays: config.idempotencyTtlDays, pool: shared.pool });
