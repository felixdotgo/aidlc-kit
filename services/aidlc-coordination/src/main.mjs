/**
 * Process entry point of the coordination service: loads the configuration once, prepares the database schema,
 * builds the repositories and the app, listens and installs the shutdown handlers.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRepository } from "./repository.mjs";
import { createCoordinationRepository } from "./coordination.mjs";
import { createFleetRepository } from "./fleet.mjs";
import { createApp } from "./server.mjs";
import { ConfigError, loadConfig } from "./config.mjs";
import { createShutdownHandler } from "./shutdown.mjs";
import { createChangeNotifier } from "./change-notifier.mjs";
import { createSharedPostgresPool } from "./store/backends.mjs";

const SIGNALS = Object.freeze(["SIGINT", "SIGTERM"]);
const STARTUP_FAILURE_EXIT_CODE = 1;
const LOG_LEVEL_ERROR = "error";
const LOG_LEVEL_INFO = "info";
const MIGRATE_COMMAND = "npm run migrate";

const logLine = (entry) => process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: LOG_LEVEL_INFO, ...entry }) + "\n");

/** Report a start-up failure on stderr (one line per problem) and end the process. */
const failStartup = (error) => {
  const problems = error instanceof ConfigError ? error.problems : [error instanceof Error ? error.message : String(error)];
  process.stderr.write(`aidlc MCP state service cannot start:\n${problems.map((problem) => `- ${problem}`).join("\n")}\n`);
  process.exit(STARTUP_FAILURE_EXIT_CODE);
};

/** Apply pending migrations (default) or refuse to start when the database is behind (MCP_STATE_MIGRATE_ON_START=0). */
const prepareSchema = async (config, repository) => {
  if (config.migrateOnStart) {
    const applied = await repository.migrate();
    if (applied.length > 0) logLine({ event: "migrations_applied", versions: applied });
    return;
  }
  const pending = await repository.pendingMigrations();
  if (pending.length > 0) throw new Error(`database schema is behind (pending migrations: ${pending.join(", ")}); run \`${MIGRATE_COMMAND}\``);
};

const closeAll = async (repositories) => {
  for (const repository of repositories) await repository?.close();
};

const run = async () => {
  const config = loadConfig(process.env);
  // One PostgreSQL pool for the three repositories (null on SQLite); it is closed last, once, after the repositories.
  const sharedPool = createSharedPostgresPool(config);
  const shared = { pool: sharedPool?.pool };
  const repository = createRepository(config, shared);
  const coordination = createCoordinationRepository(config, shared);
  const fleet = config.fleetEnabled ? createFleetRepository(config, shared) : null;
  const repositories = [repository, coordination, fleet, sharedPool];
  try {
    await prepareSchema(config, repository);
  } catch (error) {
    await closeAll(repositories).catch(() => {});
    throw error;
  }
  const notifier = createChangeNotifier();
  const app = createApp(config, { repository, coordination, fleet, notifier });
  const listener = app.listen(config.port, config.host, () => {
    const actual = typeof listener.address === "function" && listener.address() ? listener.address().port : config.port;
    console.error(`aidlc MCP state service listening at http://${config.host}:${actual}/mcp`);
  });
  listener.on("error", (error) => {
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: LOG_LEVEL_ERROR, event: "listen_failed", message: error.message }) + "\n");
    process.exit(STARTUP_FAILURE_EXIT_CODE);
  });
  const shutdown = createShutdownHandler({
    listener,
    releasers: [notifier.close],
    closers: repositories.map((entry) => () => entry?.close()),
    exit: (code) => process.exit(code),
    log: logLine,
  });
  for (const signal of SIGNALS) process.on(signal, () => shutdown(signal));
};

/** Start the service in this process: configuration, schema, listener and shutdown handlers; a start-up failure ends the process. */
export const main = () => run().catch(failStartup);

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
