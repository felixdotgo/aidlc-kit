/**
 * Project profiles and configuration. Loads `.agents/config.json`, validates
 * every nested section (loop, tracker, MCP, risk, context), and resolves the
 * effective configuration by merging built-in and local profiles.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONTEXT_MAX_CHARS, SMALL_CHANGE_MAX_FILES, ID_PATTERN, LOOP_LIMIT_BOUNDS, LOOP_MODE, LOOP_MODES, LOOP_POLL_MS, LOOP_PROVIDERS, MCP_POLL_MS, OPENCODE_MODEL_PATTERN, PHASES, PROVIDER, RISK_LEVEL, RISK_LEVELS, STATE_MUTATION_MODE, TRACKER_PROVIDER, TRACKER_WORKFLOWS, WORK_ITEM_PROVIDER, WORKER_TAGS_MAX } from "./model.js";
import * as runtime from "./context-runtime.js";
import type { AgentId, LoopConfig, LoopAgent, LoopLimits, LoopProviderEntry, LoopWorkerEntry, McpConfig, Profile, ProjectConfig, RiskLevel, StateMutationMode, TrackerConfig } from "./model.js";

const LOOP_CONFIG_KEYS = Object.freeze(["mode", "lead", "workers", "workerImage", "pollMs", "limits"]);
/** Keys of a lead or worker provider entry; a worker additionally accepts WORKER_TAGS_KEY. */
const PROVIDER_ENTRY_KEYS: readonly string[] = Object.freeze(["provider", "model"]);
const WORKER_TAGS_KEY = "tags";

const loopProviderNames = `${LOOP_PROVIDERS.slice(0, -1).join(", ")}, or ${LOOP_PROVIDERS[LOOP_PROVIDERS.length - 1]}`;
const isLoopProvider = (value: unknown): value is LoopAgent => typeof value === "string" && (LOOP_PROVIDERS as readonly string[]).includes(value);

/** Built-in topology profiles (canonical, shared with the installed scripts). */
export const builtInProfiles: Readonly<Record<string, Profile>> = runtime.builtInProfiles;

const object = runtime.object;

/** Validates and normalizes a loop-execution configuration block. */
export const validateLoopConfig = (value: unknown): LoopConfig => {
  if (value === undefined) return { mode: LOOP_MODE.OFF };
  const item = object(value, "config.loop");
  if (item.agents !== undefined) throw new Error('config.loop.agents is the legacy roster; move lead and workers up into config.loop, each { "provider": … } (init/upgrade migrates it)');
  if (item.models !== undefined) throw new Error("config.loop.models is no longer supported; set model on config.loop.lead / config.loop.workers.<id> (init/upgrade migrates it)");
  if (Object.keys(item).some((key) => !LOOP_CONFIG_KEYS.includes(key)) || typeof item.mode !== "string" || !(LOOP_MODES as readonly string[]).includes(item.mode)) throw new Error("config.loop requires a valid mode and only supported fields");
  const workerImage = validateWorkerImageMap(item.workerImage);
  if (item.pollMs !== undefined && (!Number.isSafeInteger(item.pollMs) || Number(item.pollMs) < LOOP_POLL_MS.MIN || Number(item.pollMs) > LOOP_POLL_MS.MAX)) throw new Error(`config.loop.pollMs must be an integer from ${LOOP_POLL_MS.MIN} to ${LOOP_POLL_MS.MAX}`);
  const limits = validateLoopLimits(item.limits);
  const optional = { ...(workerImage ? { workerImage } : {}), ...(item.pollMs !== undefined ? { pollMs: Number(item.pollMs) } : {}), ...(limits ? { limits } : {}) };
  if (item.lead === undefined && item.workers === undefined) return { mode: item.mode as LoopConfig["mode"], ...optional };
  const lead = validateLoopProviderEntry(item.lead, "config.loop.lead");
  const rawWorkers = object(item.workers, "config.loop.workers");
  const workers: Record<string, LoopWorkerEntry> = {};
  for (const [id, raw] of Object.entries(rawWorkers)) {
    if (!ID_PATTERN.test(id)) throw new Error(`config.loop.workers has an invalid worker ID: ${JSON.stringify(id)}`);
    workers[id] = validateLoopWorkerEntry(raw, `config.loop.workers.${id}`);
  }
  return { mode: item.mode as LoopConfig["mode"], lead, workers, ...optional };
};

/** Codex/Claude model names: a non-empty name without spaces or control characters. */
const MODEL_NAME_PATTERN = /^[^\s\x00-\x1f\x7f]{1,128}$/;

/** Validates the lead or one worker: an object with a `provider` and an optional
 *  `model` (opencode models must match `provider/model[#variant]`). A bare provider
 *  string is rejected; init/upgrade migrate that legacy form. */
const validateLoopProviderEntry = (raw: unknown, label: string, extraKeys: readonly string[] = []): LoopProviderEntry => {
  const extra = extraKeys.map((key) => `, "${key}"?: […]`).join("");
  const shape = `${label} must be an object { "provider": "${LOOP_PROVIDERS.join("|")}", "model"?: "<model>"${extra} }`;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(shape);
  const entry = raw as Record<string, unknown>;
  if (Object.keys(entry).some((key) => !PROVIDER_ENTRY_KEYS.includes(key) && !extraKeys.includes(key)) || !isLoopProvider(entry.provider)) throw new Error(shape);
  const provider = entry.provider as LoopAgent;
  if (entry.model === undefined) return { provider };
  if (typeof entry.model !== "string" || !entry.model.trim()) throw new Error(`${label}.model must be a non-empty string`);
  const model = entry.model.trim();
  if (provider === PROVIDER.OPENCODE ? !OPENCODE_MODEL_PATTERN.test(model) : !MODEL_NAME_PATTERN.test(model)) throw new Error(provider === PROVIDER.OPENCODE ? `${label}.model must look like provider/model[#variant]` : `${label}.model must be a non-empty model name (at most 128 characters, no spaces)`);
  return { provider, model };
};

/** Validates one worker: a provider entry plus optional `tags`, at most WORKER_TAGS_MAX distinct ID-shaped
 *  capability tags matched against a build item's `requires`. */
const validateLoopWorkerEntry = (raw: unknown, label: string): LoopWorkerEntry => {
  const entry = validateLoopProviderEntry(raw, label, [WORKER_TAGS_KEY]);
  const tags = (raw as Record<string, unknown>)[WORKER_TAGS_KEY];
  if (tags === undefined) return entry;
  if (!Array.isArray(tags) || tags.length > WORKER_TAGS_MAX || new Set(tags).size !== tags.length || tags.some((tag) => typeof tag !== "string" || !ID_PATTERN.test(tag))) {
    throw new Error(`${label}.tags must be a list of at most ${WORKER_TAGS_MAX} distinct tags, each matching ${ID_PATTERN}`);
  }
  return { ...entry, tags: [...tags] as string[] };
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

const strings = runtime.strings;
const commands = runtime.commands;
const safeRelative = runtime.safeRelative;

const tracker = (value: unknown): TrackerConfig | undefined => {
  if (value === undefined) return undefined;
  const item = object(value, "config.tracker");
  if (item.enabled === false) return undefined;
  if (item.enabled !== true || item.provider !== TRACKER_PROVIDER.BACKLOG || typeof item.spaceUrl !== "string" || !/^https:\/\/[^/]+\/?$/.test(item.spaceUrl) || typeof item.project !== "string" || !item.project.trim() || typeof item.tokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.tokenEnv) || !(TRACKER_WORKFLOWS as readonly string[]).includes(String(item.workflow))) throw new Error("config.tracker must be a complete enabled Backlog configuration");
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
  if (item.pollMs !== undefined && (!Number.isInteger(item.pollMs) || Number(item.pollMs) < MCP_POLL_MS.MIN || Number(item.pollMs) > MCP_POLL_MS.MAX)) throw new Error(`config.mcp.pollMs must be an integer from ${MCP_POLL_MS.MIN} to ${MCP_POLL_MS.MAX}`);
  const providers = item.providers === undefined ? undefined : strings(item.providers, "config.mcp.providers");
  if (providers?.some((provider) => !(Object.values(WORK_ITEM_PROVIDER) as string[]).includes(provider))) throw new Error("config.mcp.providers is invalid");
  return { enabled: true, endpoint: item.endpoint, workspace: item.workspace, ...(item.tokenEnv === undefined ? {} : { tokenEnv: item.tokenEnv }), ...(item.pollMs === undefined ? {} : { pollMs: Number(item.pollMs) }), ...(providers === undefined ? {} : { providers: providers as McpConfig["providers"] }) };
};

/** Validates a single profile file (built-in or local). */
export const validateProfile = (value: unknown, label = "profile"): Profile => runtime.validateProfile(value, label);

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
  loop: { mode: LOOP_MODE.OFF },
  smallChange: { enabled: false, maxFiles: SMALL_CHANGE_MAX_FILES.DEFAULT }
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
    if (!ID_PATTERN.test(id) || (mode !== STATE_MUTATION_MODE.NATIVE && mode !== STATE_MUTATION_MODE.SCRIPTED)) throw new Error("config.agentState must map adapter ids to native or scripted");
    return [id, mode as StateMutationMode];
  })) as Partial<Record<AgentId, StateMutationMode>>;
  const maxChars = Number(context.maxChars ?? CONTEXT_MAX_CHARS.DEFAULT);
  if (!Number.isInteger(maxChars) || maxChars < CONTEXT_MAX_CHARS.MIN || maxChars > CONTEXT_MAX_CHARS.MAX) throw new Error(`context.maxChars must be an integer from ${CONTEXT_MAX_CHARS.MIN} to ${CONTEXT_MAX_CHARS.MAX}`);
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
    loop: validateLoopConfig(item.loop),
    ...(item.smallChange === undefined ? {} : { smallChange: runtime.smallChange(item.smallChange) })
  };
};

/** Loads and validates `.agents/config.json`, falling back to the default config when absent. */
export const loadProjectConfig = (root: string): ProjectConfig => {
  const path = join(resolve(root), ".agents/config.json");
  if (!existsSync(path)) return defaultConfig();
  return validateProjectConfig(JSON.parse(readFileSync(path, "utf8")));
};

/** Resolves a list of profile ids into an ordered, cycle-free list of profiles. */
export const resolveProfiles = (root: string, ids: string[]): Profile[] => runtime.resolveProfiles(root, ids);

/** Merges built-in and local profiles with the project config into the effective configuration. */
export const resolveEffectiveConfig = (root: string, config: ProjectConfig) => ({
  ...runtime.resolveEffectiveConfig(root, config),
  loop: config.loop ?? { mode: LOOP_MODE.OFF }
});

/** Expands rule include patterns into concrete markdown file paths inside the project. */
export const includedRuleFiles = (root: string, patterns: string[]): string[] => runtime.includedRuleFiles(root, patterns);
