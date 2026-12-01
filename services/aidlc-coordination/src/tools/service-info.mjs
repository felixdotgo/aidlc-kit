/**
 * The service_info MCP tool: what a client may learn about the service it talks to, with nothing secret in it (no token, no
 * allowlist, no host name, no database setting). Every authenticated credential may call it, and it takes no workspace.
 */
import { z } from "zod";
import { MCP_TOOL } from "../constants/index.mjs";
import { MIGRATIONS } from "../store/migrations.mjs";
import { registerTools } from "./context.mjs";

/**
 * Version of the tool contract (contract/tools.json). Bump it when a tool is removed or when its inputs or its outputs change in a
 * way that breaks an existing client; adding a tool, an optional input or an output field does not change it.
 */
export const CONTRACT_VERSION = 1;

/** The two modes of the service: one shared bearer token, or one credential per fleet role. */
export const SERVICE_MODE = Object.freeze({ SINGLE: "single", FLEET: "fleet" });

const NO_ROLE = null;

/** The highest schema migration the database has applied: the latest migration that is not pending. */
const appliedSchemaVersion = async (repository) => {
  const pending = new Set(await repository.pendingMigrations());
  return Math.max(0, ...MIGRATIONS.map((migration) => migration.version).filter((version) => !pending.has(version)));
};

const SERVICE_INFO_TOOLS = [
  {
    name: MCP_TOOL.SERVICE_INFO,
    description: "Read the contract and service versions, the mode and the caller's role, the applied schema version and the request limits.",
    inputSchema: z.object({}),
    roles: null,
    handler:
      ({ repository, identity, audit, serviceVersion, limits = {} }) =>
      async () => ({
        contractVersion: CONTRACT_VERSION,
        serviceVersion,
        mode: identity ? SERVICE_MODE.FLEET : SERVICE_MODE.SINGLE,
        role: identity?.role ?? NO_ROLE,
        principal: audit.principal,
        schemaVersion: await appliedSchemaVersion(repository),
        limits: { rateLimitPerMinute: limits.rateLimitPerMinute, maxConcurrentWaits: limits.maxConcurrentWaits },
      }),
  },
];

/** Register the service_info tool. */
export const registerServiceInfoTool = (context) => registerTools(context, SERVICE_INFO_TOOLS);
