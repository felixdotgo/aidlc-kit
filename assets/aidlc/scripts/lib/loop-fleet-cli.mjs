/**
 * Fleet CLI entrypoint: builds the config and dependencies, then runs the one role process
 * (coordinator, feature, worker or supervisor) selected by the arguments.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { runAgentTurn } from "./loop-drivers.mjs";
import { runFleetCoordinator, runFleetWorker } from "./loop-fleet.mjs";
import { runFleetSupervisor } from "./loop-fleet-supervisor.mjs";
import { createFleetRemoteRepository, waitForChangeOrSleep } from "./loop-fleet-remote.mjs";
import { fleetConfigFromEnv, requireConfigValue } from "./loop-fleet-config.mjs";
import {
  assertDockerImageReady, createDockerRunner, nameContainerArgs, removeContainer, resolveImmutableImageId
} from "./loop-container.mjs";
import { createLeadGitHandoff, createIsolatedWorkerGitHandoff } from "./loop-git.mjs";
import { workerDockerInvocation, workerCredentialKeys } from "./loop-worker-docker.mjs";
import { openWorkerLog } from "./loop-worker-log.mjs";
import { secretValues } from "./loop-redact.mjs";
import { sleep } from "./util.mjs";
import { pendingFeedback } from "./loop-shared.mjs";
import { defaultWorkerImageTag, ensureWorkerImage, validWorkerImageTag } from "./loop-worker-image.mjs";
import {
  COMMAND_TIMEOUT_MS, ENV, FLEET_PROCESS_ROLE, LOOP_EVENT, LOOP_MODE, LOOP_RESULT_STATUS, LOOP_RUN_STATE, WAIT_SCOPE
} from "./constants/index.mjs";

/** Output cap, in bytes, of the remote phase context subprocess. */
const PHASE_CONTEXT_MAX_BUFFER = 2 * 1024 * 1024;
/** Accepted Docker image references for a worker. */
const WORKER_IMAGE_REFERENCE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
/** Statuses of a coordinator round after which the coordinator process stops looping. */
const COORDINATOR_STOP_STATUSES = Object.freeze([
  LOOP_RUN_STATE.TERMINAL, LOOP_RUN_STATE.COMPLETE, LOOP_RUN_STATE.BLOCKED, LOOP_RUN_STATE.PAUSED,
  LOOP_RESULT_STATUS.RECONCILE, LOOP_RUN_STATE.GATE, LOOP_RUN_STATE.STOPPED
]);
/** Statuses of a feature member round that leave the feature blocked. */
const FEATURE_BLOCKING_STATUSES = Object.freeze([
  LOOP_RUN_STATE.BLOCKED, LOOP_RESULT_STATUS.RECONCILE, LOOP_RUN_STATE.PAUSED, LOOP_RUN_STATE.TERMINAL
]);

/** Worker image tag: explicit AIDLC_WORKER_DOCKER_IMAGE (`requested`), else the project's
 * `.agents/config.json` `loop.workerImage[provider]`, else the default tag
 * (built from the shipped Dockerfile when missing). */
function workerImageTag({ requested, env, root, agent, onEvent }) {
  if (typeof requested === "string" && requested.trim()) return requested;
  if (!agent) throw new Error("AIDLC_WORKER_DOCKER_IMAGE is required when the worker provider is unknown; set AIDLC_FLEET_WORKER_AGENT (or this worker's AIDLC_FLEET_WORKER_PROVIDERS entry) to use the default worker image, or build one with `aidlc-kit loop worker-image --provider <provider>` and set the env var");
  const configPath = join(root, ".agents", "config.json");
  let configured;
  if (existsSync(configPath)) {
    let config;
    try { config = JSON.parse(readFileSync(configPath, "utf8")); } catch { throw new Error(`Invalid project config: ${configPath}`); }
    configured = config?.loop?.workerImage?.[agent];
    if (configured !== undefined && !validWorkerImageTag(configured)) throw new Error(`Invalid loop.workerImage.${agent} in ${configPath}`);
  }
  const image = configured ?? defaultWorkerImageTag(agent);
  return ensureWorkerImage({ root, provider: agent, image, env, onEvent });
}

// ---------------------------------------------------------------------------
// Lead roles (coordinator, feature, supervisor)
// ---------------------------------------------------------------------------

/** Runs the remote lifecycle CLI for the phase context and wraps it with feedback and fleet instructions. */
function leadPacket({ config, deps, remoteState, taskId, snapshot, leadEpoch }) {
  const fleetEnv = { ...deps.env, [ENV.AIDLC_FLEET_LEAD_EPOCH]: String(leadEpoch), [ENV.AIDLC_FLEET_LEAD_OWNER_TOKEN]: deps.repository.leadOwnerToken() };
  const raw = execFileSync(process.execPath, [remoteState, "phase", "context", taskId], {
    cwd: config.root, env: fleetEnv, encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, maxBuffer: PHASE_CONTEXT_MAX_BUFFER
  });
  const packet = JSON.parse(raw);
  if (packet?.ok !== true || typeof packet.result?.content !== "string" || !packet.result.content) throw new Error("Remote phase context is empty or invalid");
  const feedback = pendingFeedback(snapshot.task);
  const feedbackLines = feedback.map((text) => `- ${text}`).join("\n");
  const feedbackBlock = feedback.length
    ? `Human feedback (revise the current review artifact accordingly, then re-present the gate):\n${feedbackLines}\n\n`
    : "";
  const instruction = `Fleet supervisor: canonical nextAction is ${JSON.stringify(snapshot.nextAction)}. Use only remote-state.mjs for lifecycle commands. Never approve a gate.`;
  return `${feedbackBlock}${packet.result.content}\n\n${instruction}`;
}

/** Builds the per-task lead options (owner, workers, handoff, packet, driver) shared by the lead roles. */
function createLeadTaskFactory(config, deps) {
  const { env, repository, emit } = deps;
  const handoff = createLeadGitHandoff({ root: config.root, integrationBranch: config.integrationBranch, remote: config.remote, agent: config.agent });
  const remoteState = join(config.root, ".agents/aidlc/scripts/remote-state.mjs");
  if (!existsSync(remoteState)) throw new Error(`Remote lifecycle CLI is missing: ${remoteState}`);
  return (taskId) => ({
    ownerId: config.leadId,
    workerIds: config.workerIds,
    workerProviders: config.workerProviders,
    workerTags: config.workerTags,
    allowCodeOnlyRetry: config.allowCodeOnlyRetry,
    pollMs: config.pollMs,
    limits: config.limits,
    handoff,
    completeItem: repository.completeItem,
    packet: async (snapshot, leadEpoch) => leadPacket({ config, deps, remoteState, taskId, snapshot, leadEpoch }),
    driver: async ({ leadEpoch, prompt, timeoutMs, signal: turnSignal }) => {
      const turnEnv = { ...env, [ENV.AIDLC_FLEET_LEAD_EPOCH]: String(leadEpoch), [ENV.AIDLC_FLEET_LEAD_OWNER_TOKEN]: repository.leadOwnerToken() };
      return runAgentTurn({ agent: config.agent, root: config.root, prompt, timeoutMs, signal: turnSignal, env: turnEnv, onEvent: emit });
    }
  });
}

function createTaskRunner(deps, leadTaskFor) {
  return (taskId, reservedJobs = []) => runFleetCoordinator({
    repository: deps.repository, taskId, ...leadTaskFor(taskId), reservedJobs, stopSignal: deps.signal, cancelSignal: deps.cancelSignal, onEvent: deps.emit
  });
}

/** Coordinator role: runs one task until it reaches a stopping status (or once). */
async function runCoordinatorRole(config, deps) {
  const runTask = createTaskRunner(deps, createLeadTaskFactory(config, deps));
  for (;;) {
    if (deps.stopRequested()) return { status: LOOP_RUN_STATE.STOPPED };
    const result = await runTask(config.targetId);
    deps.emit(result);
    if (config.once || COORDINATOR_STOP_STATUSES.includes(result.status)) return result;
    await sleep(config.pollMs, deps.signal, deps.cancelSignal);
  }
}

const blockedTaskIdsOf = (readiness) => readiness.items.filter((item) => !item.ready && item.blockers.length).map((item) => item.taskId);

/** Runs every ready member task of a feature; returns an early result when a member stops or reaches a gate. */
async function runReadyMembers({ config, deps, runTask, readiness, ready }) {
  const results = [];
  for (const member of ready) {
    const reservedJobs = (await deps.repository.listAllJobs()).filter((job) => job.taskId !== member.taskId);
    const result = await runTask(member.taskId, reservedJobs);
    results.push(result);
    deps.emit(result);
    if (result.status === LOOP_RUN_STATE.STOPPED) return { early: { status: LOOP_RUN_STATE.STOPPED, featureId: config.targetId, results } };
    if (result.status === LOOP_RUN_STATE.GATE) {
      return { early: { status: LOOP_RUN_STATE.GATE, featureId: config.targetId, results, blockedTaskIds: blockedTaskIdsOf(readiness) } };
    }
  }
  return { results };
}

/** One feature round: reads readiness, runs the ready members, and reports the feature status. */
async function runFeatureRound(config, deps, runTask) {
  const { repository } = deps;
  const featureId = config.targetId;
  const feature = await repository.getFeature({ featureId });
  if (!feature) throw new Error(`Unknown feature ${featureId}`);
  if (feature.integrationBranch !== config.integrationBranch) throw new Error("Feature integration branch differs from configured checkout");
  const readiness = await repository.featureReady({ featureId });
  const ready = readiness.items.filter((item) => item.ready);
  if (!ready.length && readiness.items.every((item) => !item.blockers.length)) return { status: LOOP_RUN_STATE.COMPLETE, featureId };
  const { early, results } = await runReadyMembers({ config, deps, runTask, readiness, ready });
  if (early) return early;
  const stopped = results.some((entry) => FEATURE_BLOCKING_STATUSES.includes(entry.status));
  const status = !ready.length || stopped ? LOOP_RUN_STATE.BLOCKED : LOOP_RESULT_STATUS.ACTIVE;
  return { status, featureId, results, blockedTaskIds: blockedTaskIdsOf(readiness) };
}

/** Feature role: repeatedly runs the ready member tasks of one feature. */
async function runFeatureRole(config, deps) {
  const runTask = createTaskRunner(deps, createLeadTaskFactory(config, deps));
  for (;;) {
    if (deps.stopRequested()) return { status: LOOP_RUN_STATE.STOPPED };
    const result = await runFeatureRound(config, deps, runTask);
    if (result.status === LOOP_RUN_STATE.COMPLETE || result.status === LOOP_RUN_STATE.STOPPED || result.status === LOOP_RUN_STATE.GATE) return result;
    if (config.once || result.status === LOOP_RUN_STATE.BLOCKED) return result;
    await sleep(config.pollMs, deps.signal, deps.cancelSignal);
  }
}

/** Supervisor role: supervises one task through the fleet supervisor. */
async function runSupervisorRole(config, deps) {
  const leadTaskFor = createLeadTaskFactory(config, deps);
  const result = await runFleetSupervisor({
    repository: deps.repository,
    taskId: config.targetId,
    ...leadTaskFor(config.targetId),
    signal: deps.signal,
    cancelSignal: deps.cancelSignal,
    untilStop: deps.untilStop,
    onEvent: deps.emit,
    ...(deps.coordinatorOverride ? { coordinator: deps.coordinatorOverride } : {})
  });
  deps.emit(result);
  return result;
}

// ---------------------------------------------------------------------------
// Worker role
// ---------------------------------------------------------------------------

/** Resolves the worker image to an immutable ID and the non-root host uid/gid the container runs as. */
function resolveWorkerContainer(config, deps, docker) {
  const requestedImage = workerImageTag({ requested: config.requestedImage, env: deps.env, root: config.root, agent: config.workerAgent, onEvent: deps.emit });
  if (!WORKER_IMAGE_REFERENCE.test(requestedImage)) throw new Error("Invalid Docker worker image");
  const image = resolveImmutableImageId(docker, requestedImage);
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!Number.isSafeInteger(uid) || uid < 1 || !Number.isSafeInteger(gid) || gid < 1) throw new Error("Docker worker requires a non-root host uid and gid");
  return { image, uid, gid };
}

/** Builds the preflight that proves Docker, the image and the provider CLI work before a job is claimed. */
function createWorkerPreflight({ env, docker, image, uid, gid }) {
  return async (agent) => {
    const empty = mkdtempSync(join(tmpdir(), "aidlc-worker-preflight-"));
    try {
      const invocation = workerDockerInvocation({
        workspace: empty, image, command: agent, args: ["--version"], credentialEnv: workerCredentialKeys(agent, env), hostEnv: env, uid, gid
      });
      assertDockerImageReady(docker, image);
      const name = `aidlc-worker-preflight-${randomUUID()}`;
      const args = nameContainerArgs(invocation.args, name);
      let failure;
      try {
        execFileSync(invocation.command, args, { env: invocation.env, stdio: "ignore", timeout: COMMAND_TIMEOUT_MS });
      } catch (error) {
        failure = error;
      }
      if (!removeContainer(docker, name)) throw new Error("Could not confirm Docker preflight container removal");
      if (failure) throw failure;
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  };
}

/**
 * Opens the worker log of one job. Credential values (the service token and the provider credentials the worker
 * forwards to its container) are redacted from everything teed into it. Best-effort: a failure is reported once as a
 * diagnostic event and yields null.
 */
export function openFleetWorkerLog({ root, workerId, job, env, emit }) {
  const diagnostic = (error) => emit({
    type: LOOP_EVENT.DIAGNOSTIC,
    taskId: job.taskId,
    itemId: job.itemId,
    message: `Worker log unavailable for assignment ${job.assignmentId}: ${error instanceof Error ? error.message : String(error)}`
  });
  try {
    return openWorkerLog({
      root,
      taskId: job.taskId,
      assignmentId: job.assignmentId,
      itemId: job.itemId,
      workerId,
      agent: job.agent,
      mode: LOOP_MODE.FLEET,
      onError: diagnostic,
      secrets: secretValues([ENV.AIDLC_FLEET_TOKEN, ...workerCredentialKeys(job.agent, env)], env)
    });
  } catch (error) {
    diagnostic(error);
    return null;
  }
}

/** Wraps the isolated git handoff so each job gets a session (private HOME, worker log) removed when it finishes. */
function createWorkerHandoff({ config, deps, image, sessions }) {
  const { workerId, root } = config;
  const baseHandoff = createIsolatedWorkerGitHandoff({
    root, worktreesRoot: resolve(requireConfigValue(config.worktreesRoot, ENV.AIDLC_FLEET_WORKTREES_ROOT)), remote: config.remote
  });
  const dropSession = (key, current) => {
    current.log?.close();
    rmSync(current.home, { recursive: true, force: true });
    sessions.delete(key);
  };
  const cleanupSession = (workspace) => {
    const current = sessions.get(workspace.root);
    if (current) dropSession(workspace.root, current);
  };
  // Same container record and raw output tee as the local loop, written under
  // this worker checkout's .agents/data/tasks/<task>/runtime/workers (the
  // index entry carries this host's name). Best-effort: reported once, never fatal.
  const openLog = (job) => openFleetWorkerLog({ root, workerId, job, env: deps.env, emit: deps.emit });
  const handoff = {
    ...baseHandoff,
    async prepare(job) {
      const workspace = await baseHandoff.prepare(job);
      const home = mkdtempSync(join(tmpdir(), "aidlc-worker-home-"));
      chmodSync(home, 0o700);
      const labels = { "aidlc.task": job.taskId, "aidlc.item": job.itemId, "aidlc.worker": workerId, "aidlc.assignment": job.assignmentId };
      sessions.set(workspace.root, {
        home,
        agent: job.agent,
        assignmentId: job.assignmentId,
        attempt: job.attempt,
        epoch: job.epoch,
        workerId,
        image,
        sessionId: null,
        labels,
        log: openLog(job),
        turns: 0
      });
      return workspace;
    },
    async finish(args) {
      try { return await baseHandoff.finish(args); } finally { cleanupSession(args.workspace); }
    },
    async discard(args) {
      try { return await baseHandoff.discard(args); } finally { cleanupSession(args.workspace); }
    }
  };
  return { handoff, dropSession };
}

/** Builds the agent driver that runs each provider turn inside a named Docker container and removes it afterwards. */
function createIsolatedDriver({ env, docker, image, uid, gid, sessions }) {
  return async (turn) => {
    const session = sessions.get(turn.root);
    const recoverable = session && session.agent === turn.agent && !(turn.sessionId && turn.sessionId !== session.sessionId);
    if (!recoverable) throw new Error("Docker worker session is not recoverable; reconcile this assignment");
    const credentialEnv = workerCredentialKeys(turn.agent, env);
    const name = `aidlc-worker-${randomUUID()}`;
    let started = false;
    session.turns += 1;
    session.log?.turnStart(name, session.turns);
    try {
      const result = await runAgentTurn({
        ...turn,
        root: "/workspace",
        env,
        spawnProcess: (command, args, options) => {
          const invocation = workerDockerInvocation({
            workspace: turn.root, image, command, args, credentialEnv, hostEnv: env, uid, gid, sessionHome: session.home, labels: session.labels
          });
          started = true;
          const child = spawn(invocation.command, nameContainerArgs(invocation.args, name), { ...options, cwd: turn.root, env: invocation.env });
          if (session.log) {
            session.log.tee(child);
            child.once("close", (code) => session.log.turnEnd(code));
          }
          return child;
        }
      });
      session.sessionId = result.sessionId;
      return result;
    } finally {
      if (started && !removeContainer(docker, name)) throw new Error("Could not confirm isolated Docker worker removal; reconcile before continuing");
    }
  };
}

/** The agent prompt for one worker assignment. */
export function workerPacket(config, { job, snapshot }) {
  return [
    `AI-DLC worker assignment ${job.assignmentId}, attempt ${job.attempt}.`,
    `Task: ${snapshot.task.title} (${job.taskId}). Item: ${job.itemId}.`,
    `Only change these owned paths: ${job.ownedPaths.join(", ")}.`,
    `Base commit: ${job.baseCommit}. Assigned branch: ${job.branch}.`,
    `Complete the scoped item and report remaining risks. The supervisor handles the Git commit and push.`,
    ...(config.allowCodeOnlyRetry ? ["This assignment is declared code-only: perform no external side effects beyond the supervisor's Git handoff."] : [])
  ].join("\n");
}

/** Worker role: preflights Docker, then claims and runs isolated jobs until stopped (or once). */
async function runWorkerRole(config, deps) {
  const { workerId, workerAgent } = config;
  const docker = createDockerRunner({ hostPath: config.hostPath });
  const { image, uid, gid } = resolveWorkerContainer(config, deps, docker);
  const preflight = createWorkerPreflight({ env: deps.env, docker, image, uid, gid });
  if (workerAgent) await preflight(workerAgent);
  const sessions = new Map();
  const { handoff, dropSession } = createWorkerHandoff({ config, deps, image, sessions });
  const driver = createIsolatedDriver({ env: deps.env, docker, image, uid, gid, sessions });
  for (;;) {
    if (deps.stopRequested()) return { status: LOOP_RUN_STATE.STOPPED };
    let result;
    try {
      result = await runFleetWorker({
        repository: deps.repository,
        workerId,
        workerAgent,
        preflight,
        limits: config.limits,
        driver,
        handoff,
        cancelSignal: deps.cancelSignal,
        packet: async (input) => workerPacket(config, input),
        onEvent: deps.emit
      });
    } finally {
      for (const [workspace, entry] of sessions) dropSession(workspace, entry);
    }
    deps.emit(result);
    if (config.once || result.status === LOOP_RUN_STATE.STOPPED) return result;
    await waitForChangeOrSleep(deps.repository, { scope: WAIT_SCOPE.FLEET, timeoutMs: config.pollMs, signals: [deps.signal, deps.cancelSignal] });
  }
}

/** Role -> runner; each runner receives the validated config and the injected dependencies. */
const ROLE_RUNNERS = Object.freeze({
  [FLEET_PROCESS_ROLE.COORDINATOR]: runCoordinatorRole,
  [FLEET_PROCESS_ROLE.FEATURE]: runFeatureRole,
  [FLEET_PROCESS_ROLE.WORKER]: runWorkerRole,
  [FLEET_PROCESS_ROLE.SUPERVISOR]: runSupervisorRole
});

/** Package-local entrypoint. The service wrapper supplies its MCP HTTP client.
 * `signal` stops after the current turn; `cancelSignal` also aborts the
 * in-flight agent turn (result status `stopped`). `onEvent(event)` receives
 * every emitted event object instead of `out(JSON.stringify(event))`.
 * `untilStop` applies to role `supervisor` only (see runFleetSupervisor). */
export async function runFleetCli(argv, { callTool, env = process.env, out = console.log, onEvent, signal, cancelSignal, untilStop = false, coordinator: coordinatorOverride } = {}) {
  const config = fleetConfigFromEnv(env, argv);
  const repository = createFleetRemoteRepository({
    callTool,
    url: config.url,
    token: config.token,
    workspace: config.workspace,
    root: config.root,
    workerId: config.workerId,
    revisionRetries: config.revisionRetries
  });
  const emit = typeof onEvent === "function" ? (event) => onEvent(event) : (event) => out(JSON.stringify(event));
  const stopRequested = () => Boolean(signal?.aborted || cancelSignal?.aborted);
  const deps = { repository, env, emit, signal, cancelSignal, stopRequested, untilStop, coordinatorOverride };
  return ROLE_RUNNERS[config.role](config, deps);
}
