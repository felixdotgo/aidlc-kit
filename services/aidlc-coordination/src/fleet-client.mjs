import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The shared MCP client sits next to this file in the service layout (synced copy) and in the
// installed script library (`.agents/aidlc/scripts/lib`) when this file ships alone into a project.
const SYNCED = new URL("./mcp-client.mjs", import.meta.url);
const INSTALLED = new URL("../../aidlc/scripts/lib/mcp-client.mjs", import.meta.url);
const sharedClient = [SYNCED, INSTALLED].find((candidate) => existsSync(fileURLToPath(candidate)));

if (!sharedClient) throw new Error("MCP client assets are missing from this installation");

const { callTool: sharedCallTool, resolveMcpTimeoutMs } = await import(sharedClient.href);

/** Call one MCP tool with the fleet client message texts. */
export const callTool = (options) => sharedCallTool(options);

/**
 * A `callTool` bound to the HTTP timeout configured in `env` (AIDLC_MCP_TIMEOUT_MS).
 * The timeout is resolved once, here; an invalid value throws a clear error.
 */
export const createCallTool = (env = process.env) => {
  const timeoutMs = resolveMcpTimeoutMs(env);
  return (options) => callTool({ timeoutMs, ...options });
};
