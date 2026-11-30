import { chmodSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { DATABASE_BACKEND, DEFAULT_HOST, DEFAULT_MCP_PORT, ENV, MCP_BIND, MCP_DEPLOYMENT } from "./model.js";
import { defaultConfig, validateProjectConfig } from "./profiles.js";
import { resolveProjectPathWithoutSymlinks } from "./project-path.js";
import { writeAtomic, writeAtomicPreservingMode } from "./state/shared.js";

export interface McpSetupOptions {
  root: string;
  template: string;
  dryRun: boolean;
  deployment: "docker" | "remote";
  storage: "sqlite" | "postgres";
  bind: "localhost" | "network";
  workspace: string;
  pollMs: number;
  tokenEnv: string;
  providers: string[];
  enable: boolean;
}

export interface McpSetupPlan { target: string; files: string[]; config: Record<string, unknown>; }

const COORDINATION_DIR = ".agents/aidlc-coordination";
const CONFIG_PATH = ".agents/config.json";
const ENV_EXAMPLE = ".env.example";
const TEMPLATE_SKIPPED_ENTRIES: readonly string[] = Object.freeze(["node_modules"]);
const FILE_MODE_MASK = 0o777;
const ESCAPE_MESSAGE = "MCP setup path escapes the project";
const SYMLINK_MESSAGE = "MCP setup path crosses a symlink";
const REMOTE_PLACEHOLDER_ENDPOINT = "https://replace-with-service.example/mcp";
const ANY_INTERFACE_HOST = "0.0.0.0";
/** Compose refuses to start while this variable is empty, so the example never carries a usable password. */
const POSTGRES_PASSWORD_ENV = "MCP_POSTGRES_PASSWORD";

const safePath = (root: string, path: string): string => resolveProjectPathWithoutSymlinks(root, path, ESCAPE_MESSAGE, SYMLINK_MESSAGE);

/** Template files (project-relative to the template root, `/`-separated), skipping dependency directories. */
const templateFiles = (template: string): string[] => {
  const walk = (directory: string): string[] => readdirSync(directory).filter((name) => !TEMPLATE_SKIPPED_ENTRIES.includes(name)).sort().flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? walk(path) : [relative(template, path).split(sep).join("/")];
  });
  return walk(template);
};

/** Top-level template entries as previewed to the user: directories carry a trailing slash. */
const previewEntries = (template: string): string[] => readdirSync(template).filter((name) => !TEMPLATE_SKIPPED_ENTRIES.includes(name)).sort().map((name) => statSync(join(template, name)).isDirectory() ? `${name}/` : name);

export const planMcpSetup = (options: McpSetupOptions): McpSetupPlan => {
  const target = join(resolve(options.root), COORDINATION_DIR);
  const endpoint = options.deployment === MCP_DEPLOYMENT.DOCKER ? `http://${DEFAULT_HOST}:${DEFAULT_MCP_PORT}/mcp` : REMOTE_PLACEHOLDER_ENDPOINT;
  const scaffolded = options.deployment === MCP_DEPLOYMENT.DOCKER ? previewEntries(options.template).filter((entry) => entry !== ENV_EXAMPLE) : [];
  return {
    target,
    files: [...new Set([...scaffolded, ENV_EXAMPLE])].sort(),
    config: { enabled: options.enable, ...(options.enable ? { endpoint, workspace: options.workspace, tokenEnv: options.tokenEnv, pollMs: options.pollMs, providers: options.providers } : {}) }
  };
};

/** `.env.example` content: secrets are never given guessable values; the service and compose fail closed while they are empty. */
const envExample = (options: McpSetupOptions): string => {
  const network = options.bind === MCP_BIND.NETWORK;
  const postgres = options.storage === DATABASE_BACKEND.POSTGRES;
  const lines = [
    ...(network || postgres ? ["# Secrets below are intentionally empty: set them in an untracked .env before starting the service."] : []),
    `${ENV.MCP_STATE_DATABASE}=${options.storage}`,
    `${ENV.MCP_STATE_HOST}=${network ? ANY_INTERFACE_HOST : DEFAULT_HOST}`,
    `${ENV.MCP_STATE_AUTH_TOKEN}=`,
    ...(postgres ? [`${ENV.MCP_STATE_POSTGRES_URL}=`, `${POSTGRES_PASSWORD_ENV}=`] : [`${ENV.MCP_STATE_SQLITE_PATH}=/data/mcp-state.db`])
  ];
  return `${lines.join("\n")}\n`;
};

export const applyMcpSetup = (options: McpSetupOptions): McpSetupPlan => {
  const plan = planMcpSetup(options);
  if (options.dryRun) return plan;
  const root = resolve(options.root);
  const configPath = safePath(root, CONFIG_PATH);
  // Everything is validated and every target resolved before the first write, so a failure leaves the project untouched.
  const current: Record<string, unknown> = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown> : { ...defaultConfig() };
  current.mcp = plan.config;
  validateProjectConfig(current);
  const scaffold = options.deployment === MCP_DEPLOYMENT.DOCKER ? templateFiles(options.template).filter((path) => path !== ENV_EXAMPLE) : [];
  const writes = [
    ...scaffold.map((path) => ({ target: safePath(root, `${COORDINATION_DIR}/${path}`), content: readFileSync(join(options.template, path), "utf8"), mode: statSync(join(options.template, path)).mode & FILE_MODE_MASK })),
    { target: safePath(root, `${COORDINATION_DIR}/${ENV_EXAMPLE}`), content: envExample(options), mode: undefined }
  ];
  for (const write of writes) {
    writeAtomic(write.target, write.content);
    if (write.mode !== undefined) chmodSync(write.target, write.mode); // keep template permissions such as the executable bit
  }
  writeAtomicPreservingMode(configPath, `${JSON.stringify(current, null, 2)}\n`);
  return plan;
};
