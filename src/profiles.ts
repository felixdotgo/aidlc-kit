/**
 * Project profiles and configuration. Loads `.agents/config.json`, validates
 * every nested section (loop, tracker, MCP, risk, context), and resolves the
 * effective configuration by merging built-in and local profiles.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { LOOP_LIMIT_BOUNDS, LOOP_MODE, LOOP_MODES, LOOP_POLL_MS, LOOP_PROVIDERS, OPENCODE_MODEL_PATTERN, PHASES, PROVIDER, RISK_LEVEL, RISK_LEVELS, STATE_MUTATION_MODE } from "./model.js";
import type { AgentId, CommandSpec, LoopConfig, LoopAgent, LoopLimits, LoopProviderEntry, McpConfig, Profile, ProjectConfig, RiskLevel, StateMutationMode, TrackerConfig } from "./model.js";

/** Tracker and MCP provider names and workflow kinds; no shared constant exists for these yet. */
const TRACKER_PROVIDER = Object.freeze({ BACKLOG: "backlog" });
const TRACKER_WORKFLOWS = Object.freeze(["waterfall", "scrum"]);
const MCP_PROVIDER = Object.freeze({ JIRA: "jira", TRELLO: "trello", GITHUB_ISSUES: "github-issues" });
const LOOP_CONFIG_KEYS = Object.freeze(["mode", "lead", "workers", "workerImage", "pollMs", "limits"]);
const MCP_POLL_MS = Object.freeze({ MIN: 1_000, MAX: 3_600_000 });
const CONTEXT_MAX_CHARS = Object.freeze({ MIN: 4_000, DEFAULT: 16_000, MAX: 128_000 });

const loopProviderNames = `${LOOP_PROVIDERS.slice(0, -1).join(", ")}, or ${LOOP_PROVIDERS[LOOP_PROVIDERS.length - 1]}`;
const isLoopProvider = (value: unknown): value is LoopAgent => typeof value === "string" && (LOOP_PROVIDERS as readonly string[]).includes(value);

const profile = (id: Profile["topology"], markers: string[] = []): Profile => ({
  schemaVersion: 1,
  id: `topology/${id}`,
  topology: id,
  discovery: { roots: ["."], workspaceMarkers: markers },
  specs: { roots: [] },
  commands: {},
  rules: { include: [] }
});

export const builtInProfiles: Readonly<Record<string, Profile>> = Object.freeze({
  "topology/generic": profile("generic"),
  "topology/single": profile("single"),
  "topology/workspace": profile("workspace", ["package.json", "pnpm-workspace.yaml", "lerna.json"]),
  "topology/git-submodules": profile("git-submodules", [".gitmodules"])
});

const object = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
};

/** Validates and normalizes a loop-execution configuration block. */
export const validateLoopConfig = (value: unknown): LoopConfig => {
  if (value === undefined) return { mode: LOOP_MODE.OFF };
  const item = object(value, "config.loop");
  if (item.agents !== undefined) throw new Error('config.loop.agents is the legacy roster; move lead and workers up into config.loop, each { "provider": … } (init/upgrade migrates it)');
  if (item.models !== undefined) throw new Error("config.loop.models is no longer supported; set model on config.loop.lead / config.loop.workers.<id> (init/upgrade migrates it)");
  if (Object.keys(item).some((key) => !LOOP_CONFIG_KEYS.includes(key)) || typeof item.mode !== "string" || !(LOOP_MODES as readonly string[]).includes(item.mode)) throw new Error("config.loop requires a valid mode and only supported fields");
  const workerImage = validateWorkerImageMap(item.workerImage);
  if (item.pollMs !== undefined && (!Number.isSafeInteger(item.pollMs) || Number(item.pollMs) < LOOP_POLL_MS.MIN || Number(item.pollMs) > LOOP_POLL_MS.MAX)) throw new Error("config.loop.pollMs must be an integer from 1000 to 300000");
  const limits = validateLoopLimits(item.limits);
  const optional = { ...(workerImage ? { workerImage } : {}), ...(item.pollMs !== undefined ? { pollMs: Number(item.pollMs) } : {}), ...(limits ? { limits } : {}) };
  if (item.lead === undefined && item.workers === undefined) return { mode: item.mode as LoopConfig["mode"], ...optional };
  const lead = validateLoopProviderEntry(item.lead, "config.loop.lead");
  const rawWorkers = object(item.workers, "config.loop.workers");
  const workers: Record<string, LoopProviderEntry> = {};
  for (const [id, raw] of Object.entries(rawWorkers)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw new Error(`config.loop.workers has an invalid worker ID: ${JSON.stringify(id)}`);
    workers[id] = validateLoopProviderEntry(raw, `config.loop.workers.${id}`);
  }
  return { mode: item.mode as LoopConfig["mode"], lead, workers, ...optional };
};

/** Codex/Claude model names: a non-empty name without spaces or control characters. */
const MODEL_NAME_PATTERN = /^[^\s\x00-\x1f\x7f]{1,128}$/;

/** Validates the lead or one worker: an object with a `provider` and an optional
 *  `model` (opencode models must match `provider/model[#variant]`). A bare provider
 *  string is rejected; init/upgrade migrate that legacy form. */
const validateLoopProviderEntry = (raw: unknown, label: string): LoopProviderEntry => {
  const shape = `${label} must be an object { "provider": "${LOOP_PROVIDERS.join("|")}", "model"?: "<model>" }`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(shape);
  const entry = raw as Record<string, unknown>;
  if (Object.keys(entry).some((key) => key !== "provider" && key !== "model") || !isLoopProvider(entry.provider)) throw new Error(shape);
  const provider = entry.provider as LoopAgent;
  if (entry.model === undefined) return { provider };
  if (typeof entry.model !== "string" || !entry.model.trim()) throw new Error(`${label}.model must be a non-empty string`);
  const model = entry.model.trim();
  if (provider === PROVIDER.OPENCODE ? !OPENCODE_MODEL_PATTERN.test(model) : !MODEL_NAME_PATTERN.test(model)) throw new Error(provider === PROVIDER.OPENCODE ? `${label}.model must look like provider/model[#variant]` : `${label}.model must be a non-empty model name (at most 128 characters, no spaces)`);
  return { provider, model };
};

const validateLoopLimits = (value: unknown): LoopLimits | undefined => {
  if (value === undefined) return undefined;
  const map = object(value, "config.loop.limits");
  const result: LoopLimits = {};
  for (const [key, entry] of Object.entries(map)) {
    if (!Object.hasOwn(LOOP_LIMIT_BOUNDS, key)) throw new Error(`config.loop.limits supports only ${Object.keys(LOOP_LIMIT_BOUNDS).join(", ")}`);
    const max = LOOP_LIMIT_BOUNDS[key as keyof typeof LOOP_LIMIT_BOUNDS];
    if (!Number.isSafeInteger(entry) || Number(entry) < 1 || Number(entry) > max) throw new Error(`config.loop.limits.${key} must be an integer from 1 to ${max}`);
    result[key as keyof LoopLimits] = Number(entry);
  }
  return result;
};

const validateWorkerImageMap = (value: unknown): Partial<Record<LoopAgent, string>> | undefined => {
  if (value === undefined) return undefined;
  const map = object(value, "config.loop.workerImage");
  for (const [provider, tag] of Object.entries(map)) {
    if (!isLoopProvider(provider) || typeof tag !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(tag)) throw new Error(`config.loop.workerImage must map ${loopProviderNames} to image tags`);
  }
  return map as Partial<Record<LoopAgent, string>>;
};

const strings = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`${label} must be a string array`);
  return value as string[];
};

const command = (value: unknown, label: string): CommandSpec => {
  const item = object(value, label);
  if (typeof item.command !== "string" || !item.command || isAbsolute(item.command)) throw new Error(`${label}.command must be a non-absolute executable name`);
  return { command: item.command, args: strings(item.args ?? [], `${label}.args`) };
};

const commands = (value: unknown, label: string): Record<string, CommandSpec> => {
  if (value === undefined) return {};
  return Object.fromEntries(Object.entries(object(value, label)).map(([key, item]) => [key, command(item, `${label}.${key}`)]));
};

const safeRelative = (path: string, label: string): string => {
  const cleaned = normalize(path);
  if (isAbsolute(cleaned) || cleaned === ".." || cleaned.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) throw new Error(`${label} must stay inside the project`);
  return cleaned;
};

const tracker = (value: unknown): TrackerConfig | undefined => {
  if (value === undefined) return undefined;
  const item = object(value, "config.tracker");
  if (item.enabled === false) return undefined;
  if (item.enabled !== true || item.provider !== TRACKER_PROVIDER.BACKLOG || typeof item.spaceUrl !== "string" || !/^https:\/\/[^/]+\/?$/.test(item.spaceUrl) || typeof item.project !== "string" || !item.project.trim() || typeof item.tokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.tokenEnv) || !TRACKER_WORKFLOWS.includes(String(item.workflow))) throw new Error("config.tracker must be a complete enabled Backlog configuration");
  const mapping = object(item.mapping ?? {}, "config.tracker.mapping");
  const statuses = mapping.statuses === undefined ? undefined : object(mapping.statuses, "config.tracker.mapping.statuses");
  const statusValues = statuses ? Object.fromEntries(Object.entries(statuses).map(([phase, id]) => {
    if (!(PHASES as readonly string[]).includes(phase) || !Number.isInteger(id) || Number(id) < 1) throw new Error("config.tracker.mapping.statuses is invalid");
    return [phase, Number(id)];
  })) : undefined;
  if (mapping.gateFieldId !== undefined && (!Number.isInteger(mapping.gateFieldId) || Number(mapping.gateFieldId) < 1)) throw new Error("config.tracker.mapping.gateFieldId is invalid");
  return { enabled: true, provider: TRACKER_PROVIDER.BACKLOG, spaceUrl: item.spaceUrl.replace(/\/$/, ""), project: item.project, tokenEnv: item.tokenEnv, workflow: item.workflow as TrackerConfig["workflow"], mapping: { ...(statusValues ? { statuses: statusValues } : {}), ...(mapping.gateFieldId === undefined ? {} : { gateFieldId: mapping.gateFieldId as number }) } };
};

const mcp = (value: unknown): McpConfig => {
  if (value === undefined) return { enabled: false };
  const item = object(value, "config.mcp");
  if (item.enabled === false) return { enabled: false };
  if (item.enabled !== true || typeof item.endpoint !== "string" || !/^https?:\/\//.test(item.endpoint) || typeof item.workspace !== "string" || !item.workspace.trim()) throw new Error("config.mcp.enabled requires endpoint and workspace");
  if (item.tokenEnv !== undefined && (typeof item.tokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.tokenEnv))) throw new Error("config.mcp.tokenEnv is invalid");
  if (item.pollMs !== undefined && (!Number.isInteger(item.pollMs) || Number(item.pollMs) < MCP_POLL_MS.MIN || Number(item.pollMs) > MCP_POLL_MS.MAX)) throw new Error("config.mcp.pollMs must be an integer from 1000 to 3600000");
  const providers = item.providers === undefined ? undefined : strings(item.providers, "config.mcp.providers");
  if (providers?.some((provider) => !(Object.values(MCP_PROVIDER) as string[]).includes(provider))) throw new Error("config.mcp.providers is invalid");
  return { enabled: true, endpoint: item.endpoint, workspace: item.workspace, ...(item.tokenEnv === undefined ? {} : { tokenEnv: item.tokenEnv }), ...(item.pollMs === undefined ? {} : { pollMs: Number(item.pollMs) }), ...(providers === undefined ? {} : { providers: providers as McpConfig["providers"] }) };
};

/** Validates a single profile file (built-in or local). */
export const validateProfile = (value: unknown, label = "profile"): Profile => {
  const item = object(value, label);
  if (item.schemaVersion !== 1 || typeof item.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(item.id) || typeof item.topology !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(item.topology)) throw new Error(`${label} has an unsupported schema, id, or topology`);
  const discovery = item.discovery === undefined ? undefined : object(item.discovery, `${label}.discovery`);
  const specs = item.specs === undefined ? undefined : object(item.specs, `${label}.specs`);
  const rules = item.rules === undefined ? undefined : object(item.rules, `${label}.rules`);
  return {
    schemaVersion: 1,
    id: item.id,
    extends: item.extends === undefined ? [] : strings(item.extends, `${label}.extends`),
    topology: item.topology as Profile["topology"],
    discovery: discovery ? {
      roots: strings(discovery.roots ?? [], `${label}.discovery.roots`).map((path) => safeRelative(path, `${label}.discovery.roots`)),
      workspaceMarkers: strings(discovery.workspaceMarkers ?? [], `${label}.discovery.workspaceMarkers`).map((path) => safeRelative(path, `${label}.discovery.workspaceMarkers`))
    } : undefined,
    specs: specs ? { roots: strings(specs.roots ?? [], `${label}.specs.roots`).map((path) => safeRelative(path, `${label}.specs.roots`)) } : undefined,
    commands: commands(item.commands, `${label}.commands`),
    rules: rules ? { include: strings(rules.include ?? [], `${label}.rules.include`).map((path) => safeRelative(path, `${label}.rules.include`)) } : undefined
  };
};

export const defaultConfig = (): ProjectConfig => ({
  $schema: "./aidlc/schemas/config.schema.json",
  schemaVersion: 2,
  extends: ["topology/single"],
  specs: { roots: [] },
  commands: {},
  rules: { include: [] },
  risk: { default: RISK_LEVEL.NORMAL },
  context: { maxChars: CONTEXT_MAX_CHARS.DEFAULT },
  agentState: {},
  mcp: { enabled: false },
  loop: { mode: LOOP_MODE.OFF }
});

/** Validates and normalizes a parsed `.agents/config.json` value. */
export const validateProjectConfig = (value: unknown): ProjectConfig => {
  const item = object(value, ".agents/config.json");
  const risk = object(item.risk ?? {}, "config.risk");
  const context = object(item.context ?? {}, "config.context");
  const levels: readonly RiskLevel[] = RISK_LEVELS;
  const riskDefault = String(risk.default ?? RISK_LEVEL.NORMAL) as RiskLevel;
  if (![1, 2, 3].includes(Number(item.schemaVersion)) || !levels.includes(riskDefault)) throw new Error("Unsupported project config schema or risk level");
  const agentStateRaw = object(item.agentState ?? {}, "config.agentState");
  const agentState = Object.fromEntries(Object.entries(agentStateRaw).map(([id, mode]) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || (mode !== STATE_MUTATION_MODE.NATIVE && mode !== STATE_MUTATION_MODE.SCRIPTED)) throw new Error("config.agentState must map adapter ids to native or scripted");
    return [id, mode as StateMutationMode];
  })) as Partial<Record<AgentId, StateMutationMode>>;
  const maxChars = Number(context.maxChars ?? CONTEXT_MAX_CHARS.DEFAULT);
  if (!Number.isInteger(maxChars) || maxChars < CONTEXT_MAX_CHARS.MIN || maxChars > CONTEXT_MAX_CHARS.MAX) throw new Error("context.maxChars must be an integer from 4000 to 128000");
  let schema: string | undefined;
  if (item.$schema !== undefined) {
    if (typeof item.$schema !== "string" || item.$schema.length > 512) throw new Error("config.$schema must be a string of at most 512 characters");
    schema = item.$schema;
  }
  return {
    $schema: schema,
    schemaVersion: Number(item.schemaVersion) as 1 | 2 | 3,
    extends: strings(item.extends ?? ["topology/single"], "config.extends"),
    specs: { roots: strings(object(item.specs ?? {}, "config.specs").roots ?? [], "config.specs.roots").map((entry) => safeRelative(entry, "config.specs.roots")) },
    commands: commands(item.commands, "config.commands"),
    rules: { include: strings(object(item.rules ?? {}, "config.rules").include ?? [], "config.rules.include").map((entry) => safeRelative(entry, "config.rules.include")) },
    risk: { default: riskDefault },
    context: { maxChars },
    agentState,
    tracker: tracker(item.tracker),
    mcp: mcp(item.mcp),
    loop: validateLoopConfig(item.loop)
  };
};

/** Loads and validates `.agents/config.json`, falling back to the default config when absent. */
export const loadProjectConfig = (root: string): ProjectConfig => {
  const path = join(resolve(root), ".agents/config.json");
  if (!existsSync(path)) return defaultConfig();
  return validateProjectConfig(JSON.parse(readFileSync(path, "utf8")));
};

const readLocalProfile = (root: string, id: string): Profile | undefined => {
  const path = join(resolve(root), ".agents/project/profiles", safeRelative(id, "profile id"), "profile.json");
  if (!existsSync(path)) return undefined;
  if (lstatSync(path).isSymbolicLink() || !realpathSync(path).startsWith(`${realpathSync(resolve(root))}${process.platform === "win32" ? "\\" : "/"}`)) throw new Error(`Profile escapes the project: ${id}`);
  return validateProfile(JSON.parse(readFileSync(path, "utf8")), id);
};

/** Resolves a list of profile ids into an ordered, cycle-free list of profiles. */
export const resolveProfiles = (root: string, ids: string[]): Profile[] => {
  const resolved: Profile[] = [];
  const visiting = new Set<string>();
  const visit = (id: string): void => {
    const resolvedId = builtInProfiles[id] ? id : builtInProfiles[`topology/${id}`] ? `topology/${id}` : id;
    if (resolved.some((entry) => entry.id === resolvedId)) return;
    if (visiting.has(resolvedId)) throw new Error(`Profile cycle detected at ${resolvedId}`);
    visiting.add(resolvedId);
    const current = builtInProfiles[resolvedId] ?? readLocalProfile(root, resolvedId);
    if (!current) throw new Error(`Unknown profile: ${id}`);
    for (const parent of current.extends ?? []) visit(parent);
    visiting.delete(resolvedId);
    resolved.push(current);
  };
  ids.forEach(visit);
  return resolved;
};

const stable = (values: string[]): string[] => [...new Set(values)];
/** Merges built-in and local profiles with the project config into the effective configuration. */
export const resolveEffectiveConfig = (root: string, config: ProjectConfig) => {
  const profiles = resolveProfiles(root, config.extends);
  return {
    profiles,
    discovery: { roots: stable(profiles.flatMap((item) => item.discovery?.roots ?? ["."])), workspaceMarkers: stable(profiles.flatMap((item) => item.discovery?.workspaceMarkers ?? [])) },
    specs: { roots: stable([...profiles.flatMap((item) => item.specs?.roots ?? []), ...config.specs.roots]) },
    commands: Object.assign({}, ...profiles.map((item) => item.commands ?? {}), config.commands),
    rules: { include: stable([...profiles.flatMap((item) => item.rules?.include ?? []), ...config.rules.include]) },
    risk: config.risk,
    context: config.context,
    mcp: config.mcp,
    loop: config.loop ?? { mode: LOOP_MODE.OFF }
  };
};

/** Expands rule include patterns into concrete markdown file paths inside the project. */
export const includedRuleFiles = (root: string, patterns: string[]): string[] => {
  const project = resolve(root);
  const realProject = realpathSync(project);
  const inside = (path: string): boolean => {
    if (lstatSync(path).isSymbolicLink()) return false;
    return realpathSync(path).startsWith(`${realProject}${process.platform === "win32" ? "\\" : "/"}`);
  };
  const files = new Set<string>();
  for (const pattern of patterns) {
    const safe = safeRelative(pattern, "rule include");
    if (safe.endsWith("/*.md")) {
      const directory = join(project, safe.slice(0, -5));
      if (existsSync(directory) && inside(directory)) for (const entry of readdirSync(directory)) {
        const path = join(directory, entry);
        if (entry.endsWith(".md") && existsSync(path) && inside(path)) files.add(path);
      }
    } else {
      const target = join(project, safe);
      if (existsSync(target) && inside(target)) files.add(target);
    }
  }
  return [...files].filter((path) => dirname(path).startsWith(project) || path.startsWith(project)).sort();
};
