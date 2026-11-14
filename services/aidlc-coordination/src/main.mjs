/**
 * Process entry point of the coordination service: reads the environment, builds the repositories,
 * creates the app, listens and installs the shutdown handlers.
 */
import { createRepository } from "./repository.mjs";
import { createCoordinationRepository } from "./coordination.mjs";
import { createFleetRepository } from "./fleet.mjs";
import { createApp } from "./server.mjs";
import { DATABASE_BACKEND, DATABASE_BACKENDS, DEFAULT_HOST, DEFAULT_MCP_PORT, ENV, LOOP_ROLE, MIN_FLEET_TOKEN_LENGTH } from "./constants/index.mjs";

const FLAG_ENABLED = "1";
const LOCAL_HOSTS = Object.freeze(["127.0.0.1", "localhost", "::1"]);

const fleetEnabled = process.env[ENV.MCP_FLEET_ENABLED] === FLAG_ENABLED;
if (fleetEnabled && !DATABASE_BACKENDS.includes(process.env[ENV.MCP_STATE_DATABASE] ?? DATABASE_BACKEND.SQLITE)) throw new Error("unsupported fleet database");
const repository = createRepository();
const coordination = createCoordinationRepository();
const fleet = fleetEnabled ? createFleetRepository() : null;
const host = process.env[ENV.MCP_STATE_HOST] ?? DEFAULT_HOST;
const port = Number(process.env[ENV.MCP_STATE_PORT] ?? DEFAULT_MCP_PORT);
const token = process.env[ENV.MCP_STATE_AUTH_TOKEN];
if (!fleetEnabled && !LOCAL_HOSTS.includes(host) && !token) throw new Error("MCP_STATE_AUTH_TOKEN is required when binding beyond localhost");
const fleetCredentials = fleetEnabled
  ? [
      { id: LOOP_ROLE.LEAD, role: LOOP_ROLE.LEAD, token: process.env[ENV.MCP_FLEET_LEAD_TOKEN] },
      { id: LOOP_ROLE.REVIEWER, role: LOOP_ROLE.REVIEWER, token: process.env[ENV.MCP_FLEET_REVIEWER_TOKEN] },
      ...Object.entries(JSON.parse(process.env[ENV.MCP_FLEET_WORKER_TOKENS] ?? "{}")).map(([id, token]) => ({ id, role: LOOP_ROLE.WORKER, token })),
    ]
  : [];
if (
  fleetEnabled &&
  (fleetCredentials.length < 3 ||
    fleetCredentials.some((entry) => typeof entry.token !== "string" || entry.token.length < MIN_FLEET_TOKEN_LENGTH) ||
    new Set(fleetCredentials.map((entry) => entry.token)).size !== fleetCredentials.length)
) {
  throw new Error("fleet mode requires distinct lead, reviewer, and worker bearer credentials of at least 24 characters");
}
const app = createApp({ host, fleetEnabled, token, fleetCredentials }, { repository, coordination, fleet });
const listener = app.listen(port, host, () => {
  const actual = typeof listener.address === "function" && listener.address() ? listener.address().port : port;
  console.error(`aidlc MCP state service listening at http://${host}:${actual}/mcp`);
});
const shutdown = async () => {
  listener.close();
  await repository.close();
  await coordination.close();
  await fleet?.close();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
