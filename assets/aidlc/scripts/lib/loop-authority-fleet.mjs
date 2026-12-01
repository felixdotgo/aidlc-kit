/**
 * The fleet loop authority: loop-owned tasks in the remote coordination service, with a ReviewPort for dashboard decisions.
 * Fleet credentials are scoped: the reviewer token is stripped from every lead/worker environment
 * and is passed only to the single `remote-state.mjs gate approve` child of `approve`.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { isLoopProvider } from "./loop-drivers.mjs";
import { byUpdatedAt, readIntakeRecord, resumeLoopTask, runIntake, stateError } from "./loop-authority-shared.mjs";
import { nextAction } from "./store.mjs";
import { ENV, GATE, LOOP_MODE, MCP_TOOL, MIN_REVIEWER_TOKEN_LENGTH, NEXT_ACTION, TASK_STATUS, TRANSITION_MODE } from "./constants/index.mjs";

const LEAD_CLAIM_LEASE_MS = 60000;
/** Head room kept between the end of a lead command and the end of its lease, so the lease is released in time. */
const LEAD_COMMAND_MARGIN_MS = 10000;
/** A lead lifecycle command that runs longer is killed; always shorter than the lead lease. */
export const LEAD_COMMAND_TIMEOUT_MS = LEAD_CLAIM_LEASE_MS - LEAD_COMMAND_MARGIN_MS;
/** HTTP timeouts an approval may legitimately use up: its reads, then the approval and one idempotent replay of it. */
const APPROVE_HTTP_ROUNDS = 3;
/** The approval child may also ask the git remote for the integration commit; `remote-state.mjs` bounds that by this. */
const APPROVE_GIT_REMOTE_MS = 20000;
/** Largest stdout/stderr a lead lifecycle command may produce (execFile's default is 1 MiB). */
const LEAD_COMMAND_MAX_BUFFER = 16 * 1024 * 1024;
const execFileAsync = promisify(execFile);
/** Run a child without an input pipe left open (execFile always creates one). */
const execLeadCommand = (file, args, options) => {
  const running = execFileAsync(file, args, options);
  running.child.stdin?.end();
  return running;
};
const REMOTE_STATE_SCRIPT = ".agents/aidlc/scripts/remote-state.mjs";
const EXEC_OPTIONS = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
const leadCommandTimeoutMessage = (args, timeoutMs) => `Lead command timed out after ${timeoutMs} ms and was killed: remote-state ${args.join(" ")}`;
const TASK_NOT_FOUND = "task not found";
/** `error.code` of a synchronous child killed by its timeout. */
const TIMED_OUT_CODE = "ETIMEDOUT";
const DEFAULT_GIT_REMOTE = "origin";
const FLEET_REQUIRED = [ENV.AIDLC_FLEET_URL, ENV.AIDLC_FLEET_WORKSPACE, ENV.AIDLC_FLEET_TOKEN, ENV.AIDLC_FLEET_INTEGRATION_BRANCH];
/** Credentials that must never reach a lead or worker process. */
const REVIEWER_SECRETS = [ENV.AIDLC_FLEET_REVIEWER_TOKEN, ENV.AIDLC_UI_REVIEWER_TOKEN_FILE];
const LIMIT_ENV = {
  maxTurns: ENV.AIDLC_FLEET_MAX_TURNS,
  turnTimeoutMs: ENV.AIDLC_FLEET_TURN_TIMEOUT_MS,
  maxStallTurns: ENV.AIDLC_FLEET_MAX_STALL_TURNS,
  maxWorkers: ENV.AIDLC_FLEET_MAX_WORKERS,
  leaseMs: ENV.AIDLC_FLEET_LEASE_MS,
  heartbeatMs: ENV.AIDLC_FLEET_HEARTBEAT_MS
};

/** The configured worker roster must match the content of `AIDLC_FLEET_WORKER_PROVIDERS`; key order and spacing do not matter. */
const sameWorkerProviders = (raw, workers) => {
  let mapping;
  try {
    mapping = JSON.parse(raw);
  } catch {
    mapping = null;
  }
  return Boolean(mapping)
    && typeof mapping === "object"
    && !Array.isArray(mapping)
    && Object.keys(mapping).length === Object.keys(workers).length
    && Object.entries(workers).every(([id, provider]) => mapping[id] === provider);
};

/** Canonical form of a worker tag map: worker IDs sorted, empty tag lists dropped. */
const canonicalWorkerTags = (tags) => Object.fromEntries(Object.entries(tags).filter(([, list]) => list.length).sort(([a], [b]) => a.localeCompare(b)));

/** The configured worker tags must match the content of `AIDLC_FLEET_WORKER_TAGS`; key order and spacing do not matter. */
const sameWorkerTags = (raw, tags) => {
  let mapping;
  try {
    mapping = JSON.parse(raw);
  } catch {
    mapping = null;
  }
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping) || Object.values(mapping).some((list) => !Array.isArray(list))) return false;
  return JSON.stringify(canonicalWorkerTags(mapping)) === JSON.stringify(canonicalWorkerTags(tags));
};

/** Build the lead environment for fleet runs: validated service settings, the
 * configured roster and worker tags, `loop.limits`/`loop.pollMs` as defaults (explicit
 * `AIDLC_FLEET_*` env wins), and no reviewer credentials. */
export function fleetLeadEnv({ root, agent, workers, workerTags = {}, limits, pollMs, env = process.env }) {
  for (const name of FLEET_REQUIRED) {
    if (typeof env[name] !== "string" || !env[name].trim()) throw new Error(`Fleet loop requires ${name} for the configured remote authority`);
  }
  if (env[ENV.AIDLC_FLEET_PROJECT_ROOT] && resolve(env[ENV.AIDLC_FLEET_PROJECT_ROOT]) !== root) {
    throw new Error("AIDLC_FLEET_PROJECT_ROOT does not match the loop root; refusing to run");
  }
  const workerIds = Object.keys(workers).join(",");
  if (env[ENV.AIDLC_FLEET_WORKER_IDS] && env[ENV.AIDLC_FLEET_WORKER_IDS].split(",").map((value) => value.trim()).filter(Boolean).join(",") !== workerIds) {
    throw new Error("AIDLC_FLEET_WORKER_IDS does not match the configured loop workers");
  }
  if (env[ENV.AIDLC_FLEET_WORKER_PROVIDERS] && !sameWorkerProviders(env[ENV.AIDLC_FLEET_WORKER_PROVIDERS], workers)) {
    throw new Error("AIDLC_FLEET_WORKER_PROVIDERS does not match the configured loop workers");
  }
  if (env[ENV.AIDLC_FLEET_WORKER_TAGS] && !sameWorkerTags(env[ENV.AIDLC_FLEET_WORKER_TAGS], workerTags)) {
    throw new Error("AIDLC_FLEET_WORKER_TAGS does not match the configured loop worker tags");
  }
  const lead = {
    ...env,
    [ENV.AIDLC_FLEET_PROJECT_ROOT]: root,
    [ENV.AIDLC_FLEET_WORKER_IDS]: workerIds,
    [ENV.AIDLC_FLEET_WORKER_PROVIDERS]: JSON.stringify(workers),
    [ENV.AIDLC_FLEET_WORKER_TAGS]: JSON.stringify(workerTags),
    [ENV.AIDLC_FLEET_AGENT]: agent
  };
  for (const name of REVIEWER_SECRETS) delete lead[name];
  for (const [key, name] of Object.entries(LIMIT_ENV)) {
    if (limits?.[key] !== undefined && lead[name] === undefined) lead[name] = String(limits[key]);
  }
  if (pollMs !== undefined && lead[ENV.AIDLC_FLEET_POLL_MS] === undefined) lead[ENV.AIDLC_FLEET_POLL_MS] = String(pollMs);
  return lead;
}

const requireText = (value, message) => {
  if (typeof value !== "string" || !value.trim()) throw new Error(message);
};

/**
 * Assemble the fleet authority (a LoopRunner whose `review` is the ReviewPort).
 * `deriveIdentity(requirement, deriveModel)` supplies the intake identity.
 */
export async function assembleFleetAuthority({
  root,
  agent,
  workers = {},
  workerTags = {},
  limits,
  pollMs,
  env = process.env,
  callTool: callToolOverride,
  runCli,
  deriveIdentity,
  execLead = execLeadCommand,
  leadCommandTimeoutMs = LEAD_COMMAND_TIMEOUT_MS,
  approveTimeoutMs: approveTimeoutOverride
} = {}) {
  if (!isLoopProvider(agent)) throw new Error("Loop requires a configured lead and worker providers");
  const leadEnv = fleetLeadEnv({ root, agent, workers, workerTags, limits, pollMs, env });
  const url = leadEnv[ENV.AIDLC_FLEET_URL];
  const token = leadEnv[ENV.AIDLC_FLEET_TOKEN];
  const workspace = leadEnv[ENV.AIDLC_FLEET_WORKSPACE];
  const remoteState = join(root, REMOTE_STATE_SCRIPT);
  if (!existsSync(remoteState)) throw new Error(`Remote lifecycle CLI is missing: ${remoteState}`);
  const { callTool: callMcpTool, REMOTE_PROFILE, resolveMcpTimeoutMs } = await import("./mcp-client.mjs");
  const { createFleetRemoteRepository, resolveRevisionRetries } = await import("./loop-fleet-remote.mjs");
  const timeoutMs = resolveMcpTimeoutMs(env);
  // An approval used to run unbounded; it is killed only after everything it may legitimately wait for has timed out itself.
  const approveTimeoutMs = approveTimeoutOverride ?? APPROVE_HTTP_ROUNDS * timeoutMs + APPROVE_GIT_REMOTE_MS + LEAD_COMMAND_MARGIN_MS;
  const revisionRetries = resolveRevisionRetries(env);
  const callTool = callToolOverride
    ?? (({ url: serviceUrl, token: serviceToken, name, args }) => {
      return callMcpTool({ url: serviceUrl, token: serviceToken, name, args, timeoutMs, profile: REMOTE_PROFILE });
    });
  const repository = createFleetRemoteRepository({ callTool, url, token, workspace, root, revisionRetries });
  const fleetCli = runCli ?? (await import("./loop-fleet-cli.mjs")).runFleetCli;
  const owned = (id) => readIntakeRecord(root, id)?.authority === LOOP_MODE.FLEET;
  /** Run one remote lifecycle command under a short lead claim (task create/status). */
  const runWithLead = async (taskId, args) => {
    const claim = await repository.claimLead({ taskId, leaseMs: LEAD_CLAIM_LEASE_MS });
    const childEnv = { ...leadEnv, [ENV.AIDLC_FLEET_LEAD_EPOCH]: String(claim.epoch), [ENV.AIDLC_FLEET_LEAD_OWNER_TOKEN]: repository.leadOwnerToken() };
    try {
      const options = { cwd: root, encoding: "utf8", env: childEnv, timeout: leadCommandTimeoutMs, killSignal: "SIGKILL", maxBuffer: LEAD_COMMAND_MAX_BUFFER };
      const { stdout } = await execLead(process.execPath, [remoteState, ...args], options);
      return JSON.parse(stdout);
    } catch (error) {
      if (error?.killed === true) throw new Error(leadCommandTimeoutMessage(args, leadCommandTimeoutMs));
      throw stateError(error);
    } finally {
      await repository.releaseLead({ taskId, epoch: claim.epoch });
    }
  };
  /** Lead commands share one owner token, so they run one at a time; a failed call never blocks the next. */
  let leadQueue = Promise.resolve();
  const withLead = (taskId, args) => {
    const result = leadQueue.then(() => runWithLead(taskId, args));
    leadQueue = result.catch(() => {});
    return result;
  };
  const readTask = async (id) => {
    try {
      return (await repository.readTask({ taskId: id }))?.task ?? null;
    } catch (error) {
      if (String(error?.message ?? error).includes(TASK_NOT_FOUND)) return null;
      throw error;
    }
  };
  const intakePrimitives = {
    readTask,
    listTakenIds: async () => (await repository.listTasks()).map((task) => task.id),
    createTask: async ({ taskId: id, title: taskTitle }) => {
      await withLead(id, ["task", "create", id, "--title", taskTitle]);
    }
  };
  const resumePrimitives = {
    readTask,
    activate: (taskId) => withLead(taskId, ["task", "status", taskId, "--status", TASK_STATUS.ACTIVE])
  };
  const getTask = async (taskId) => {
    const snapshot = await repository.readTask({ taskId });
    return { task: snapshot?.task ?? null, nextAction: snapshot?.nextAction ?? null, revision: snapshot?.revision ?? null };
  };
  /** The current review snapshot for a waiting task (lead-readable inbox + checkpoint). */
  const gate = async (taskId) => {
    const task = await readTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const checkpoint = await repository.readGateCheckpoint({ taskId });
    const inbox = await callTool({ url, token, name: MCP_TOOL.GATE_INBOX_GET, args: { workspace } });
    const matches = (entry) => entry.taskId === taskId && entry.gate === task.gate && (!checkpoint?.snapshotId || entry.id === checkpoint.snapshotId);
    const snapshot = Array.isArray(inbox) ? inbox.find(matches) ?? null : null;
    return { taskId, status: task.status, gate: task.gate, checkpoint, snapshot };
  };
  /** Reviewer approval of the current snapshot. The reviewer token reaches only this child process. */
  const approve = async ({ taskId, source, reviewerToken }) => {
    if (typeof reviewerToken !== "string" || reviewerToken.length < MIN_REVIEWER_TOKEN_LENGTH) {
      throw new Error("Fleet gate approval requires the reviewer credential (AIDLC_FLEET_REVIEWER_TOKEN)");
    }
    requireText(source, "Approval source is required");
    const { snapshot, status } = await gate(taskId);
    if (status !== TASK_STATUS.BLOCKED_ON_USER || !snapshot) throw new Error("Task has no current gate snapshot to approve");
    const args = [remoteState, "gate", "approve", taskId, "--snapshot", snapshot.id, "--source", source];
    try {
      const childEnv = { ...leadEnv, [ENV.AIDLC_FLEET_REVIEWER_TOKEN]: reviewerToken };
      return JSON.parse(execFileSync(process.execPath, args, { cwd: root, ...EXEC_OPTIONS, env: childEnv, timeout: approveTimeoutMs, killSignal: "SIGKILL" }));
    } catch (error) {
      if (error?.code === TIMED_OUT_CODE) throw new Error(leadCommandTimeoutMessage(["gate", "approve", taskId], approveTimeoutMs));
      throw stateError(error);
    }
  };
  /** Human feedback at a gate: records the `Cancelled gate wait` evidence and re-activates the task
   * so the loop revises and re-presents the same gate. Runs as the lead; never needs the reviewer credential. */
  const feedback = async ({ taskId, reason, source }) => {
    requireText(reason, "Feedback reason is required");
    requireText(source, "Feedback source is required");
    const task = await readTask(taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    if (task.status !== TASK_STATUS.BLOCKED_ON_USER || task.gate === GATE.NONE) throw new Error("Task is not waiting at a human gate");
    const args = ["task", "status", taskId, "--status", TASK_STATUS.ACTIVE, "--mode", TRANSITION_MODE.AUDITED, "--reason", reason, "--source", source];
    return withLead(taskId, args);
  };
  const review = {
    async listTasks() {
      return (await repository.listTasks()).map((task) => ({ ...task, loopOwned: owned(task.id) }));
    },
    getTask,
    gate,
    approve,
    feedback
  };
  return {
    mode: LOOP_MODE.FLEET,
    repository,
    isOwned: owned,
    review,
    /** Fail closed before starting: the service must answer and the integration branch must exist on the remote. */
    async prepare() {
      await callTool({ url, token, name: MCP_TOOL.FLEET_GET, args: { workspace } });
      const { readIntegrationCommit } = await import("../remote-state.mjs");
      await readIntegrationCommit({
        projectRoot: root,
        integrationBranch: leadEnv[ENV.AIDLC_FLEET_INTEGRATION_BRANCH],
        gitRemote: leadEnv[ENV.AIDLC_FLEET_GIT_REMOTE] ?? DEFAULT_GIT_REMOTE
      });
    },
    async listActionable() {
      return (await repository.listTasks())
        .filter((task) => task.status === TASK_STATUS.ACTIVE && !task.handoff && owned(task.id))
        .filter((task) => nextAction(task, root).classification === NEXT_ACTION.RUN_PHASE)
        .sort(byUpdatedAt);
    },
    /** Bounded supervised run: returns at a gate (`gate`/`waiting`) instead of waiting for the reviewer. */
    async runTask({ taskId, signal, cancelSignal, onEvent }) {
      const result = await fleetCli(["supervisor", taskId], { callTool, env: leadEnv, signal, cancelSignal, untilStop: true, onEvent });
      // The fleet supervisor already emitted its `gate` event through onEvent.
      return result && typeof result === "object" ? { ...result, gateEmitted: true } : result;
    },
    async intake(input) {
      return runIntake({ root, mode: LOOP_MODE.FLEET, deriveIdentity, primitives: intakePrimitives }, input);
    },
    async resumeTask(taskId) {
      return resumeLoopTask(taskId, resumePrimitives);
    },
    /** The task, its next action and the gate checkpoint, from the remote service. */
    async status(taskId) {
      const snapshot = await getTask(taskId);
      const checkpoint = await repository.readGateCheckpoint({ taskId });
      return { taskId, authority: LOOP_MODE.FLEET, task: snapshot.task, nextAction: snapshot.nextAction, checkpoint };
    }
  };
}
