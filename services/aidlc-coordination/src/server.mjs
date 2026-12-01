/**
 * Composition root of the coordination service's HTTP and MCP wiring: it assembles the MCP server of one request from the tool
 * modules in tools/ and hands that factory to the HTTP app in http-app.mjs.
 * Importing this module has no side effects. The process entry is main.mjs; running this file directly (`node src/server.mjs`)
 * is kept for existing deployments and delegates to the same start-up.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { createChangeNotifier } from "./change-notifier.mjs";
import { createHttpApp } from "./http-app.mjs";
import { writeStderrLine } from "./stderr-log.mjs";
import { createToolContext } from "./tools/context.mjs";
import { registerBoardTools } from "./tools/board.mjs";
import { registerFleetTools } from "./tools/fleet.mjs";
import { registerGateTools } from "./tools/gates.mjs";
import { registerStateTools } from "./tools/state.mjs";

const SERVICE_NAME = "aidlc-coordination";
const DEFAULT_SERVICE_VERSION = "0.0.0-dev";

const readServiceVersion = () => {
  try {
    const parsed = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    if (parsed?.version) return parsed.version;
  } catch {}
  return DEFAULT_SERVICE_VERSION;
};

/** The package version, read once when the module loads. */
const SERVICE_VERSION = readServiceVersion();

/**
 * Build one MCP server whose tools delegate to the injected repositories.
 * `fleet` and the fleet and gate tools exist only when an authenticated `identity` is given.
 * `options` is { providers, version, requestId, access, log, notifier, signal }: provider credentials, reported
 * version, request id for logs and audit, `access` ({ principal, allowedWorkspaces }: the credential name and the workspaces it may use, null for all), log-line sink,
 * the app-level change notifier behind workspace_wait (a private one when absent) and the request's abort signal.
 */
export const buildServer = (repository, coordination, fleet, identity = null, options = {}) => {
  const { providers = {}, version, requestId, access = {}, log = writeStderrLine, signal } = options;
  const { notifier = createChangeNotifier() } = options;
  // The config reports an unset version as null, so fall back for null as well as undefined.
  const server = new McpServer({ name: SERVICE_NAME, version: version ?? SERVICE_VERSION });
  const context = createToolContext({ server, repository, coordination, fleet, identity, providers, notifier, signal, log, requestId, access });
  registerStateTools(context);
  registerBoardTools(context);
  if (identity) {
    registerFleetTools(context);
    registerGateTools(context);
  }
  return server;
};

/** Build the express app over the injected repositories; see createHttpApp for the config and the endpoints. */
export const createApp = (config, repositories) => createHttpApp(config, repositories, buildServer);

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Not awaited: main.mjs imports this module, so waiting for it during evaluation would deadlock the import cycle.
  import("./main.mjs").then(({ main }) => main());
}
