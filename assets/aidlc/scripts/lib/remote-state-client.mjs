import { randomUUID } from "node:crypto";
import { ENV, MCP_TOOL, STATE_COMMAND } from "./constants/index.mjs";
import { callTool, isTransportError, REMOTE_PROFILE, resolveMcpTimeoutMs } from "./mcp-client.mjs";

const CONNECTION_URL_PATTERN = /^https?:\/\//;
/** A mutation is replayed (same idempotency key and payload) at most this many times after a transport-level failure. */
export const MUTATION_TRANSPORT_RETRIES = 1;

// Reads the common connection settings; throws `failure` when any of them is missing or malformed.
const connectionSettings = (env, tokenName, failure) => {
  const url = env[ENV.AIDLC_FLEET_URL];
  const workspace = env[ENV.AIDLC_FLEET_WORKSPACE];
  const token = env[tokenName];
  const projectRoot = env[ENV.AIDLC_FLEET_PROJECT_ROOT];
  if (!url || !CONNECTION_URL_PATTERN.test(url) || !workspace || !token || !projectRoot?.startsWith("/")) throw new Error(failure);
  return { url, workspace, token, projectRoot, timeoutMs: resolveMcpTimeoutMs(env) };
};

const integrationSettings = (env) => ({
  integrationBranch: env[ENV.AIDLC_FLEET_INTEGRATION_BRANCH],
  gitRemote: env[ENV.AIDLC_FLEET_GIT_REMOTE] ?? "origin"
});

export const remoteConfig = (env = process.env) => {
  const failure = "Remote state requires AIDLC_FLEET_URL, WORKSPACE, TOKEN, absolute PROJECT_ROOT, and positive LEAD_EPOCH";
  const leadEpoch = Number(env[ENV.AIDLC_FLEET_LEAD_EPOCH]);
  const base = connectionSettings(env, ENV.AIDLC_FLEET_TOKEN, failure);
  if (!Number.isSafeInteger(leadEpoch) || leadEpoch < 1) throw new Error(failure);
  return { ...base, leadEpoch, leadOwnerToken: env[ENV.AIDLC_FLEET_LEAD_OWNER_TOKEN], ...integrationSettings(env) };
};

export const featureConfig = (env = process.env) => connectionSettings(
  env,
  ENV.AIDLC_FLEET_TOKEN,
  "Remote feature commands require AIDLC_FLEET_URL, WORKSPACE, TOKEN, and absolute PROJECT_ROOT"
);

export const reviewerConfig = (env = process.env) => ({
  ...connectionSettings(
    env,
    ENV.AIDLC_FLEET_REVIEWER_TOKEN,
    "Remote review requires AIDLC_FLEET_URL, WORKSPACE, REVIEWER_TOKEN, and absolute PROJECT_ROOT"
  ),
  ...integrationSettings(env)
});

/** Call one tool on the remote coordination service using the remote error message profile. */
export const callRemoteTool = (config, name, args = {}, fetchImpl = fetch) => callTool({
  url: config.url,
  token: config.token,
  name,
  args,
  timeoutMs: config.timeoutMs,
  fetchImpl,
  profile: REMOTE_PROFILE
});

/**
 * Run one logical mutation: the caller builds the arguments (with a single idempotency key) once; after a transport failure
 * (network error, timeout) the SAME request is replayed, which the service answers from its stored response when the first one committed.
 * HTTP responses and tool errors (for example a revision conflict) are never retried.
 */
const mutate = async (call, config, name, args) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call(config, name, args);
    } catch (error) {
      if (!isTransportError(error) || attempt >= MUTATION_TRANSPORT_RETRIES) throw error;
    }
  }
};

export const createRemoteStateClient = (config, call = callRemoteTool) => ({
  get: () => call(config, MCP_TOOL.STATE_GET, { workspace: config.workspace }),
  task: (taskId) => call(config, MCP_TOOL.TASK_GET, { workspace: config.workspace, taskId, clientProjectRoot: config.projectRoot }),
  apply: (expectedRevision, taskId, task, idempotencyKey = randomUUID()) => mutate(call, config, MCP_TOOL.STATE_APPLY, {
    workspace: config.workspace, expectedRevision, idempotencyKey, clientProjectRoot: config.projectRoot,
    leadEpoch: config.leadEpoch, ...(config.leadOwnerToken ? { leadOwnerToken: config.leadOwnerToken } : {}), command: { type: STATE_COMMAND.UPSERT_TASK, taskId, task }
  }),
  snapshot: (expectedRevision, taskId, gate, reviewText, integrationCommit, idempotencyKey = randomUUID()) => mutate(call, config, MCP_TOOL.GATE_SNAPSHOT_PUT, {
    workspace: config.workspace, expectedRevision, idempotencyKey, taskId,
    leadEpoch: config.leadEpoch, ...(config.leadOwnerToken ? { leadOwnerToken: config.leadOwnerToken } : {}), gate, reviewText, ...(integrationCommit ? { integrationCommit } : {})
  }),
  featureGet: (featureId) => call(config, MCP_TOOL.FEATURE_GET, { workspace: config.workspace, featureId }),
  featureReady: (featureId) => call(config, MCP_TOOL.FEATURE_READY, { workspace: config.workspace, featureId }),
  featureApply: (expectedRevision, feature, idempotencyKey = randomUUID()) => mutate(call, config, MCP_TOOL.FEATURE_APPLY, {
    workspace: config.workspace, expectedRevision, idempotencyKey, feature
  }),
  fleetGet: () => call(config, MCP_TOOL.FLEET_GET, { workspace: config.workspace }),
  runClaim: (expectedRevision, taskId, leaseMs, idempotencyKey = randomUUID()) => mutate(call, config, MCP_TOOL.RUN_CLAIM, {
    workspace: config.workspace, expectedRevision, idempotencyKey, taskId, leaseMs
  }),
  runRelease: (expectedRevision, taskId, epoch, idempotencyKey = randomUUID()) => mutate(call, config, MCP_TOOL.RUN_RELEASE, {
    workspace: config.workspace, expectedRevision, idempotencyKey, taskId, epoch
  })
});

export const createRemoteReviewerClient = (config, call = callRemoteTool) => ({
  get: () => call(config, MCP_TOOL.STATE_GET, { workspace: config.workspace }),
  inbox: () => call(config, MCP_TOOL.GATE_INBOX_GET, { workspace: config.workspace }),
  approve: (expectedRevision, taskId, snapshotId, source, integrationCommit, idempotencyKey = randomUUID()) => mutate(call, config, MCP_TOOL.GATE_APPROVE, {
    workspace: config.workspace, expectedRevision, idempotencyKey, taskId, snapshotId,
    source, clientProjectRoot: config.projectRoot, ...(integrationCommit ? { integrationCommit } : {})
  })
});
