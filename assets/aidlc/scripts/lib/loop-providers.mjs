/**
 * Coding-agent provider descriptors: everything the loop asks about a provider by name (model variable,
 * model rules, worker credentials, container environment) as data, so no other module branches on it.
 */
import { isAbsolute, join, resolve } from "node:path";
import { ENV, ENV_SOURCE, OPENCODE_MODEL_PATTERN, PROVIDER } from "./constants/index.mjs";

/** Codex/Claude model names: a non-empty name without spaces or control characters. */
export const MODEL_NAME_PATTERN = /^[^\s\x00-\x1f\x7f]{1,128}$/;
const MODEL_NAME_RULE = "must be a non-empty model name (at most 128 characters, no spaces)";
const OPENCODE_MODEL_RULE = "must look like provider/model[#variant]";
const OPENCODE_CONFIG_CONTENT_ENTRY = "OPENCODE_CONFIG_CONTENT={}";
const WORKER_HOME = "/home/worker";
const OPENAI_MODEL_PREFIX = "openai/";
const ANTHROPIC_MODEL_PREFIX = "anthropic/";
const OPENCODE_ZEN_AUTH_IDS = ["opencode", "opencode-go"];
const OPENCODE_EMPTY_MODEL_MESSAGE = "AIDLC_OPENCODE_MODEL is exported empty in the shell, "
  + "which overrides the env file and opencode.json: unset it or set provider/model";

/**
 * @typedef {object} SharedModel How a provider falls back to one shared model variable when an agent has no own `model`.
 * @property {(context: object) => ({ value: string, source: string } | undefined)} discover Model found in the provider's own config files.
 * @property {string} emptyMessage Problem text when the shell exports the variable empty.
 * @property {(source: string) => string} invalidMessage Problem text when the variable has an invalid value.
 * @property {(subject: string, label: string, envFile: string) => string} missingMessage Problem text when no model resolves.
 *
 * @typedef {object} ProviderDescriptor
 * @property {string} name Provider name (set by registerProvider).
 * @property {string} command Executable name of the agent CLI (also its agent adapter command).
 * @property {string} cliVersionArg Dockerfile `ARG` that pins the agent CLI version in the worker image.
 * @property {string} dockerfile File name of the shipped worker Dockerfile.
 * @property {string} modelEnv Environment variable that carries the model override handed to the agent CLI.
 * @property {RegExp} modelPattern Valid model names.
 * @property {string} modelRule Human text for an invalid model ("<label>.model <modelRule>").
 * @property {(env: object) => (string | undefined)} defaultModel Model used when an agent configures none.
 * @property {SharedModel | null} sharedModel Shared-variable fallback, or null when the CLI keeps its own default.
 * @property {(env: object) => string[]} credentialKeys Env keys forwarded to a worker container.
 * @property {string[]} credentialAllowlist Every key a container invocation of this provider may ever receive.
 * @property {(env: object, context: object) => Array<{ key: string, value: string, source: string }>} deriveCredentials
 *   Credentials the provider's own login/config can supply (context: root, home, notes, readJson).
 * @property {() => string[]} containerEnv Extra `KEY=VALUE` container environment entries.
 */

const xdg = (env, name, home, fallback) => (env[name] && isAbsolute(env[name]) ? env[name] : join(home, fallback));
const derived = (path) => `${ENV_SOURCE.DERIVED}:${path}`;

/** OpenCode `model`, following its documented precedence (later wins): global < OPENCODE_CONFIG < project. */
function discoverOpencodeModel(context) {
  const { root, env, home } = context;
  const configDir = join(xdg(env, ENV.XDG_CONFIG_HOME, home, ".config"), "opencode");
  const candidates = [
    join(configDir, "opencode.json"),
    join(configDir, "opencode.jsonc"),
    ...(env[ENV.OPENCODE_CONFIG] ? [resolve(root, env[ENV.OPENCODE_CONFIG])] : []),
    join(root, "opencode.json"),
    join(root, "opencode.jsonc"),
  ];
  let found;
  for (const path of candidates) {
    const config = context.readJson(path, { jsonc: true });
    if (typeof config?.model === "string" && config.model.trim()) found = { value: config.model.trim(), source: derived(path) };
  }
  return found;
}

/** OpenCode's key follows the configured model's provider (opencode-go -> OPENCODE_API_KEY). */
function opencodeCredentialKeys(env) {
  const model = env?.[ENV.AIDLC_OPENCODE_MODEL] ?? "";
  if (model.startsWith(OPENAI_MODEL_PREFIX)) return [ENV.OPENAI_API_KEY];
  if (model.startsWith(ANTHROPIC_MODEL_PREFIX)) return [ENV.ANTHROPIC_API_KEY];
  return [ENV.OPENCODE_API_KEY];
}

function deriveOpencodeCredentials(env, context) {
  const { home } = context;
  const path = join(xdg(env, ENV.XDG_DATA_HOME, home, join(".local", "share")), "opencode", "auth.json");
  const auth = context.readJson(path);
  if (!auth || typeof auth !== "object") return [];
  const prefix = String(env[ENV.AIDLC_OPENCODE_MODEL] ?? "").split("/")[0];
  const keys = opencodeCredentialKeys(env);
  // The OpenCode Zen/Go key only stands in for OPENCODE_API_KEY, never for a provider's own key.
  const ids = keys.includes(ENV.OPENCODE_API_KEY) ? [prefix, ...OPENCODE_ZEN_AUTH_IDS] : [prefix];
  const entry = ids.map((id) => auth[id]).find((value) => value?.type === "api" && typeof value.key === "string" && value.key);
  return entry ? keys.map((key) => ({ key, value: entry.key, source: derived(path) })) : [];
}

function deriveCodexCredentials(env, context) {
  const { home } = context;
  const codexHome = env[ENV.CODEX_HOME] && isAbsolute(env[ENV.CODEX_HOME]) ? env[ENV.CODEX_HOME] : join(home, ".codex");
  const path = join(codexHome, "auth.json");
  const auth = context.readJson(path);
  if (typeof auth?.[ENV.OPENAI_API_KEY] === "string" && auth[ENV.OPENAI_API_KEY]) {
    return [{ key: ENV.OPENAI_API_KEY, value: auth[ENV.OPENAI_API_KEY], source: derived(path) }];
  }
  if (auth?.tokens) {
    context.notes.push({
      provider: PROVIDER.CODEX,
      message: "Codex is signed in with ChatGPT; Docker workers need an API key (codex login --with-api-key, or OPENAI_API_KEY in the env file)"
    });
  }
  return [];
}

function deriveClaudeCredentials(env, context) {
  const { root, home } = context;
  const userDir = env[ENV.CLAUDE_CONFIG_DIR] && isAbsolute(env[ENV.CLAUDE_CONFIG_DIR]) ? env[ENV.CLAUDE_CONFIG_DIR] : join(home, ".claude");
  let found = [];
  for (const path of [join(userDir, "settings.json"), join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json")]) {
    const value = context.readJson(path)?.env?.[ENV.ANTHROPIC_API_KEY];
    if (typeof value === "string" && value) found = [{ key: ENV.ANTHROPIC_API_KEY, value, source: derived(path) }];
  }
  return found;
}

const opencodeSharedModel = Object.freeze({
  discover: discoverOpencodeModel,
  emptyMessage: OPENCODE_EMPTY_MODEL_MESSAGE,
  invalidMessage: (source) => `AIDLC_OPENCODE_MODEL must look like provider/model[#variant] (from ${source})`,
  missingMessage: (subject, label, envFile) => `opencode ${subject} needs a model: add ${label}.model to .agents/config.json, `
    + `AIDLC_OPENCODE_MODEL=<provider/model> to ${envFile}, or set "model" in opencode.json (list models with: opencode models)`
});

const opencodeDefaultModel = (env) => {
  const shared = env[ENV.AIDLC_OPENCODE_MODEL];
  return typeof shared === "string" && OPENCODE_MODEL_PATTERN.test(shared.trim()) ? shared.trim() : undefined;
};

const BUILTIN_DESCRIPTORS = {
  [PROVIDER.CODEX]: {
    command: "codex",
    cliVersionArg: "CODEX_CLI_VERSION",
    dockerfile: "Dockerfile.codex",
    modelEnv: ENV.AIDLC_CODEX_MODEL,
    modelPattern: MODEL_NAME_PATTERN,
    modelRule: MODEL_NAME_RULE,
    defaultModel: () => undefined,
    sharedModel: null,
    credentialKeys: () => [ENV.OPENAI_API_KEY],
    credentialAllowlist: [ENV.OPENAI_API_KEY],
    deriveCredentials: deriveCodexCredentials,
    containerEnv: () => []
  },
  [PROVIDER.CLAUDE]: {
    command: "claude",
    cliVersionArg: "CLAUDE_CLI_VERSION",
    dockerfile: "Dockerfile.claude",
    modelEnv: ENV.ANTHROPIC_MODEL,
    modelPattern: MODEL_NAME_PATTERN,
    modelRule: MODEL_NAME_RULE,
    defaultModel: () => undefined,
    sharedModel: null,
    credentialKeys: () => [ENV.ANTHROPIC_API_KEY],
    credentialAllowlist: [ENV.ANTHROPIC_API_KEY],
    deriveCredentials: deriveClaudeCredentials,
    containerEnv: () => []
  },
  [PROVIDER.OPENCODE]: {
    command: "opencode",
    cliVersionArg: "OPENCODE_CLI_VERSION",
    dockerfile: "Dockerfile.opencode",
    modelEnv: ENV.AIDLC_OPENCODE_MODEL,
    modelPattern: OPENCODE_MODEL_PATTERN,
    modelRule: OPENCODE_MODEL_RULE,
    defaultModel: opencodeDefaultModel,
    sharedModel: opencodeSharedModel,
    credentialKeys: opencodeCredentialKeys,
    credentialAllowlist: [ENV.OPENAI_API_KEY, ENV.ANTHROPIC_API_KEY, ENV.OPENCODE_API_KEY],
    deriveCredentials: deriveOpencodeCredentials,
    // Data/config roots redirected into the worker's tmpfs HOME so the container never reads the host's OpenCode state.
    containerEnv: () => [
      `${ENV.XDG_DATA_HOME}=${WORKER_HOME}/.local/share`,
      `${ENV.XDG_CONFIG_HOME}=${WORKER_HOME}/.config`,
      `${ENV.XDG_CACHE_HOME}=${WORKER_HOME}/.cache`,
      `${ENV.XDG_STATE_HOME}=${WORKER_HOME}/.local/state`,
      `${ENV.OPENCODE_DB}=${WORKER_HOME}/.local/share/opencode/opencode.db`,
      OPENCODE_CONFIG_CONTENT_ENTRY
    ]
  }
};

const FIELD_TYPES = Object.freeze({
  command: "string",
  cliVersionArg: "string",
  dockerfile: "string",
  modelEnv: "string",
  modelPattern: "regexp",
  modelRule: "string",
  defaultModel: "function",
  sharedModel: "object-or-null",
  credentialKeys: "function",
  credentialAllowlist: "array",
  deriveCredentials: "function",
  containerEnv: "function"
});

const matchesType = (value, type) => {
  if (type === "regexp") return value instanceof RegExp;
  if (type === "array") return Array.isArray(value);
  if (type === "object-or-null") return value === null || (typeof value === "object" && !Array.isArray(value));
  return typeof value === type;
};

const providers = new Map();

/** Register (or replace) the descriptor of provider `name`; every descriptor field is required. */
export function registerProvider(name, descriptor) {
  if (typeof name !== "string" || !name) throw new Error("provider name must be a nonempty string");
  for (const [field, type] of Object.entries(FIELD_TYPES)) {
    if (!matchesType(descriptor?.[field], type)) throw new Error(`provider ${name} descriptor field ${field} must be ${type}`);
  }
  providers.set(name, Object.freeze({ ...descriptor, name }));
}

for (const [name, descriptor] of Object.entries(BUILTIN_DESCRIPTORS)) registerProvider(name, descriptor);

/** Names of the registered providers, in registration order (the built-ins first: codex, claude, opencode). */
export const providerNames = () => [...providers.keys()];

/** True when a descriptor is registered for `name`. */
export const hasProvider = (name) => providers.has(name);

/** The descriptor of provider `name`; throws for an unknown provider. */
export function providerOf(name) {
  const descriptor = providers.get(name);
  if (!descriptor) throw new Error(`Unknown provider: ${name}`);
  return descriptor;
}

/** True when the provider has no usable default and needs a model from configuration or the shared variable. */
export const requiresModel = (name) => providerOf(name).sharedModel !== null;

/** A copy of `env` with `model` set in the variable the provider's CLI reads. */
export const envWithModel = (name, env, model) => ({ ...env, [providerOf(name).modelEnv]: model });
