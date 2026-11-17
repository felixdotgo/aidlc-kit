/**
 * Fleet CLI configuration: turns the process arguments and environment into one validated, frozen config object.
 * Pure (no I/O, no output); every AIDLC_FLEET_* environment read of the fleet CLI happens here.
 */
import { resolve } from "node:path";
import { isLoopProvider, LOOP_PROVIDER_LIST } from "./loop-drivers.mjs";
import { validateFleetLimits } from "./loop-fleet.mjs";
import { resolveRevisionRetries } from "./loop-fleet-remote.mjs";
import { invalidWorkerTags } from "./store.mjs";
import { ENV, FLEET_PROCESS_ROLE, LOOP_POLL_MS, PROVIDER } from "./constants/index.mjs";

/** Lead provider used when AIDLC_FLEET_AGENT is not set. */
const DEFAULT_LEAD_PROVIDER = PROVIDER.CODEX;

/** Accepted values of the code-only retry switch. */
const CODE_ONLY_RETRY = Object.freeze({ OFF: "0", ON: "1" });
/** The only optional flag of the fleet CLI. */
const ONCE_FLAG = "--once";
/** Git remote used when AIDLC_FLEET_GIT_REMOTE is unset. */
const DEFAULT_GIT_REMOTE = "origin";
/** Lead owner ID used when AIDLC_FLEET_LEAD_ID is unset. */
const DEFAULT_LEAD_ID = "lead";
const USAGE = "Usage: aidlc-fleet coordinator <task-id> [--once] | feature <feature-id> [--once] | supervisor <task-id> | worker [--once]";
/** Roles that take a mandatory target ID (task or feature). */
const TARGET_ROLES = Object.freeze([FLEET_PROCESS_ROLE.COORDINATOR, FLEET_PROCESS_ROLE.FEATURE, FLEET_PROCESS_ROLE.SUPERVISOR]);
/** Environment variable -> limit name, applied in this order. */
const LIMIT_ENV = Object.freeze([
  [ENV.AIDLC_FLEET_MAX_TURNS, "maxTurns"],
  [ENV.AIDLC_FLEET_TURN_TIMEOUT_MS, "turnTimeoutMs"],
  [ENV.AIDLC_FLEET_MAX_STALL_TURNS, "maxStallTurns"],
  [ENV.AIDLC_FLEET_MAX_WORKERS, "maxWorkers"],
  [ENV.AIDLC_FLEET_LEASE_MS, "leaseMs"],
  [ENV.AIDLC_FLEET_HEARTBEAT_MS, "heartbeatMs"]
]);

/**
 * Returns a non-blank string value or throws `<name> is required`.
 * @param {unknown} value
 * @param {string} name
 */
export function requireConfigValue(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value;
}

const provider = (value, name) => {
  if (!isLoopProvider(value)) throw new Error(`${name} must be ${LOOP_PROVIDER_LIST}`);
  return value;
};

function parseProviderMapping(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("AIDLC_FLEET_WORKER_PROVIDERS must be a JSON object");
  }
}

function workerMapping(env, workerIds, defaultAgent) {
  if (!env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]) return Object.fromEntries(workerIds.map((id) => [id, defaultAgent]));
  const mapping = parseProviderMapping(env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]);
  const exact = mapping && typeof mapping === "object" && !Array.isArray(mapping)
    && Object.keys(mapping).length === workerIds.length
    && workerIds.every((id) => Object.hasOwn(mapping, id) && isLoopProvider(mapping[id]))
    && Object.keys(mapping).every((id) => workerIds.includes(id));
  if (!exact) throw new Error(`AIDLC_FLEET_WORKER_PROVIDERS must map every configured worker ID to ${LOOP_PROVIDER_LIST}`);
  return mapping;
}

/** Configured worker tags from AIDLC_FLEET_WORKER_TAGS (JSON `{ workerId: string[] }`): absent means no configured
 * tags; every key must be a configured worker ID and every list valid worker tags. Implicit tags are not included. */
function workerTagMapping(env, workerIds) {
  const raw = env[ENV.AIDLC_FLEET_WORKER_TAGS];
  if (!raw) return {};
  let mapping;
  try {
    mapping = JSON.parse(raw);
  } catch {
    mapping = null;
  }
  const valid = mapping && typeof mapping === "object" && !Array.isArray(mapping)
    && Object.entries(mapping).every(([id, tags]) => workerIds.includes(id) && !invalidWorkerTags(tags));
  if (!valid) throw new Error(`${ENV.AIDLC_FLEET_WORKER_TAGS} must be a JSON object mapping configured worker IDs to lists of distinct worker tags`);
  return Object.fromEntries(Object.entries(mapping).map(([id, tags]) => [id, Object.freeze([...tags])]));
}

/** This worker's provider: AIDLC_FLEET_WORKER_AGENT, else its entry in
 * AIDLC_FLEET_WORKER_PROVIDERS (keyed by worker ID), else AIDLC_FLEET_AGENT
 * (the lead's provider — only a last resort, so a copied lead env cannot
 * override this worker's own mapping), else undefined. */
function workerProvider(env, workerId) {
  if (env[ENV.AIDLC_FLEET_WORKER_AGENT] !== undefined) return provider(env[ENV.AIDLC_FLEET_WORKER_AGENT], ENV.AIDLC_FLEET_WORKER_AGENT);
  if (env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]) {
    const mapping = parseProviderMapping(env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]);
    if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) throw new Error("AIDLC_FLEET_WORKER_PROVIDERS must be a JSON object");
    if (Object.hasOwn(mapping, workerId)) return provider(mapping[workerId], `AIDLC_FLEET_WORKER_PROVIDERS["${workerId}"]`);
  }
  return env[ENV.AIDLC_FLEET_AGENT] === undefined ? undefined : provider(env[ENV.AIDLC_FLEET_AGENT], ENV.AIDLC_FLEET_AGENT);
}

function parseArgv(argv) {
  const [role, targetId, ...flags] = argv;
  const known = Object.values(FLEET_PROCESS_ROLE).includes(role);
  const missingTarget = TARGET_ROLES.includes(role) && !targetId;
  const badFlags = flags.some((arg) => arg !== ONCE_FLAG) || (role === FLEET_PROCESS_ROLE.SUPERVISOR && flags.length > 0);
  const workerTarget = role === FLEET_PROCESS_ROLE.WORKER && targetId && targetId !== ONCE_FLAG;
  if (!known || missingTarget || badFlags || workerTarget) throw new Error(USAGE);
  const once = flags.includes(ONCE_FLAG) || (role === FLEET_PROCESS_ROLE.WORKER && targetId === ONCE_FLAG);
  return { role, targetId, once };
}

function limitsFromEnv(env) {
  const input = {};
  for (const [name, key] of LIMIT_ENV) if (env[name]) input[key] = Number(env[name]);
  return validateFleetLimits(input);
}

function pollMsFromEnv(env) {
  const pollMs = env[ENV.AIDLC_FLEET_POLL_MS] ? Number(env[ENV.AIDLC_FLEET_POLL_MS]) : LOOP_POLL_MS.DEFAULT;
  if (!Number.isSafeInteger(pollMs) || pollMs < LOOP_POLL_MS.MIN || pollMs > LOOP_POLL_MS.MAX) throw new Error("AIDLC_FLEET_POLL_MS must be 1000..300000");
  return pollMs;
}

function codeOnlyRetryFromEnv(env) {
  const value = env[ENV.AIDLC_FLEET_CODE_ONLY_RETRY];
  if (value && ![CODE_ONLY_RETRY.OFF, CODE_ONLY_RETRY.ON].includes(value)) throw new Error("AIDLC_FLEET_CODE_ONLY_RETRY must be 0 or 1");
  return value === CODE_ONLY_RETRY.ON;
}

function workerSettings(env) {
  const workerId = requireConfigValue(env[ENV.AIDLC_FLEET_WORKER_ID], ENV.AIDLC_FLEET_WORKER_ID);
  return {
    workerId,
    workerAgent: workerProvider(env, workerId),
    requestedImage: env[ENV.AIDLC_WORKER_DOCKER_IMAGE],
    // Required only when the worker handoff is created (after the Docker checks); see requireConfigValue.
    worktreesRoot: env[ENV.AIDLC_FLEET_WORKTREES_ROOT]
  };
}

function leadSettings(env) {
  const workerIds = Object.freeze(requireConfigValue(env[ENV.AIDLC_FLEET_WORKER_IDS], ENV.AIDLC_FLEET_WORKER_IDS)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean));
  const agent = provider(env[ENV.AIDLC_FLEET_AGENT] ?? DEFAULT_LEAD_PROVIDER, ENV.AIDLC_FLEET_AGENT);
  const workerProviders = Object.freeze(workerMapping(env, workerIds, agent));
  const workerTags = Object.freeze(workerTagMapping(env, workerIds));
  const integrationBranch = requireConfigValue(env[ENV.AIDLC_FLEET_INTEGRATION_BRANCH], ENV.AIDLC_FLEET_INTEGRATION_BRANCH);
  return { workerIds, agent, workerProviders, workerTags, integrationBranch, leadId: env[ENV.AIDLC_FLEET_LEAD_ID] ?? DEFAULT_LEAD_ID };
}

/**
 * Validates arguments and environment into one frozen fleet CLI config.
 * Throws the same errors, in the same order, as the CLI always has; never exposes a token in an error.
 * @param {Record<string, string | undefined>} env
 * @param {string[]} argv `<role> [target] [--once]`
 */
export function fleetConfigFromEnv(env, argv) {
  const { role, targetId, once } = parseArgv(argv);
  const root = resolve(requireConfigValue(env[ENV.AIDLC_FLEET_PROJECT_ROOT], ENV.AIDLC_FLEET_PROJECT_ROOT));
  const url = requireConfigValue(env[ENV.AIDLC_FLEET_URL], ENV.AIDLC_FLEET_URL);
  const token = requireConfigValue(env[ENV.AIDLC_FLEET_TOKEN], ENV.AIDLC_FLEET_TOKEN);
  const workspace = requireConfigValue(env[ENV.AIDLC_FLEET_WORKSPACE], ENV.AIDLC_FLEET_WORKSPACE);
  const remote = env[ENV.AIDLC_FLEET_GIT_REMOTE] ?? DEFAULT_GIT_REMOTE;
  const limits = Object.freeze(limitsFromEnv(env));
  const pollMs = pollMsFromEnv(env);
  const revisionRetries = resolveRevisionRetries(env);
  const allowCodeOnlyRetry = codeOnlyRetryFromEnv(env);
  const specific = role === FLEET_PROCESS_ROLE.WORKER ? workerSettings(env) : leadSettings(env);
  const workerId = specific.workerId ?? env[ENV.AIDLC_FLEET_WORKER_ID];
  const hostPath = env[ENV.PATH];
  return Object.freeze({ role, targetId, once, root, url, token, workspace, remote, limits, pollMs, revisionRetries, allowCodeOnlyRetry, hostPath, ...specific, workerId });
}
