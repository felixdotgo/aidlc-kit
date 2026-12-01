/**
 * The storage backends as one registry: a backend name maps to the factories of its three repositories (canonical state, fleet,
 * coordination board). The barrels repository.mjs, fleet.mjs and coordination.mjs create their repository through it.
 * A factory takes the validated config and the repository options; `options.pool` is the PostgreSQL pool shared by the repositories.
 */
import { DATABASE_BACKEND, DATABASE_BACKENDS, ENV } from "../constants/index.mjs";
import { PostgresCoordinationRepository } from "./postgres-coordination.mjs";
import { PostgresFleetRepository } from "./postgres-fleet.mjs";
import { createPostgresPool, sharedPostgresPool } from "./postgres-pool.mjs";
import { PostgresStateRepository } from "./postgres-state.mjs";
import { SqliteCoordinationRepository } from "./sqlite-coordination.mjs";
import { SqliteFleetRepository } from "./sqlite-fleet.mjs";
import { SqliteStateRepository } from "./sqlite-state.mjs";

/** Repository factories per backend name. */
export const BACKENDS = Object.freeze({
  [DATABASE_BACKEND.SQLITE]: Object.freeze({
    state: (config, options) => new SqliteStateRepository(config.sqlitePath, options),
    fleet: (config, options) => new SqliteFleetRepository(config.sqlitePath, options),
    coordination: (config, options) => new SqliteCoordinationRepository(config.sqlitePath, options),
  }),
  [DATABASE_BACKEND.POSTGRES]: Object.freeze({
    state: (config, options) => new PostgresStateRepository(config.postgresUrl, options),
    fleet: (config, options) => new PostgresFleetRepository(config.postgresUrl, options),
    coordination: (config, options) => new PostgresCoordinationRepository(config.postgresUrl, options),
  }),
});

/** The factories of `config.database` (SQLite when it is not set); an unknown backend name fails with the message of the configuration check. */
export const backendFactories = (config) => {
  const factories = BACKENDS[config.database ?? DATABASE_BACKEND.SQLITE];
  if (!factories) throw new Error(`${ENV.MCP_STATE_DATABASE} must be one of: ${DATABASE_BACKENDS.join(", ")}`);
  return factories;
};

/**
 * The PostgreSQL pool the repositories of one process share, sized and time-limited by the config; null for any other backend.
 * Pass its `pool` to the repository factories as `options.pool` and end it once, with `close()`, after the repositories are closed.
 */
export const createSharedPostgresPool = (config) =>
  config.database === DATABASE_BACKEND.POSTGRES
    ? sharedPostgresPool(
        createPostgresPool({
          connectionString: config.postgresUrl,
          max: config.postgresPoolMax,
          statementTimeoutMs: config.postgresStatementTimeoutMs,
          acquireTimeoutMs: config.postgresAcquireTimeoutMs,
        }),
      )
    : null;
