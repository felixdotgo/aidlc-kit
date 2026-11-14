/**
 * Pure argv→options builders: init options, loop flag reads, worker mapping
 * parsing, and the argv-provided part of MCP setup selections. Prompting for
 * anything still missing happens in ./prompt.ts.
 */
import type { AgentId, InitOptions } from "../model.js";
import { ENV, MCP_POLL_MS } from "../model.js";
import type { McpSetupOptions } from "../mcp-setup.js";
import { parseInstallerArgs, type ParsedArgs } from "./argv.js";

export const initOptions = (args: string[]): InitOptions => {
  const parsed = parseInstallerArgs(args);
  return {
    root: parsed.positionals[0] ?? ".",
    agents: (parsed.values.get("--agent") ?? "").split(",").filter(Boolean) as AgentId[],
    all: parsed.switches.has("--all"),
    dryRun: parsed.switches.has("--dry-run"),
    yes: parsed.switches.has("--yes"),
    force: parsed.switches.has("--force")
  };
};

export const loopSelection = (args: string[]): { mode?: string; lead?: string; workers?: string } => {
  const { values } = parseInstallerArgs(args);
  return { mode: values.get("--loop-mode"), lead: values.get("--loop-lead"), workers: values.get("--loop-workers") };
};

export const parseWorkerMapping = (rawWorkers: string): Record<string, string> => {
  const workers: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of rawWorkers.split(",")) {
    const parts = entry.split("=");
    if (parts.length !== 2 || !parts[0] || !parts[1] || Object.hasOwn(workers, parts[0])) throw new Error("Invalid or duplicate loop worker mapping");
    workers[parts[0]] = parts[1];
  }
  return workers;
};

/** Argv-provided MCP selections: connection choices stay optional until prompted; the rest always carry defaults. */
export type McpArgSelections = { deployment?: McpSetupOptions["deployment"]; storage?: McpSetupOptions["storage"]; bind?: McpSetupOptions["bind"]; workspace?: string; pollMs: number; tokenEnv: string; providers: string[] };

export const mcpArgSelections = ({ values }: ParsedArgs): McpArgSelections => ({
  deployment: values.get("--deployment") as McpSetupOptions["deployment"] | undefined,
  storage: values.get("--storage") as McpSetupOptions["storage"] | undefined,
  bind: values.get("--bind") as McpSetupOptions["bind"] | undefined,
  workspace: values.get("--workspace"),
  pollMs: Number(values.get("--poll-ms") ?? MCP_POLL_MS.DEFAULT),
  tokenEnv: values.get("--token-env") ?? ENV.AIDLC_MCP_TOKEN,
  providers: (values.get("--providers") ?? "").split(",").filter(Boolean)
});
