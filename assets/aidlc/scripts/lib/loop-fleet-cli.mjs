import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { isLoopProvider, LOOP_PROVIDER_LIST, runAgentTurn } from "./loop-drivers.mjs";
import { runFleetCoordinator, runFleetWorker, validateFleetLimits } from "./loop-fleet.mjs";
import { runFleetSupervisor } from "./loop-fleet-supervisor.mjs";
import { createFleetRemoteRepository } from "./loop-fleet-remote.mjs";
import { createLeadGitHandoff, createIsolatedWorkerGitHandoff } from "./loop-git.mjs";
import { workerDockerInvocation, workerCredentialKeys } from "./loop-worker-docker.mjs";
import { openWorkerLog } from "./loop-worker-log.mjs";
import { defaultWorkerImageTag, ensureWorkerImage, validWorkerImageTag } from "./loop-worker-image.mjs";
import {
  COMPLETION_MARKER, ENV, EVIDENCE_KIND, EVIDENCE_RESULT, FLEET_PROCESS_ROLE, LOOP_MODE, LOOP_POLL_MS, LOOP_RUN_STATE, PROVIDER,
} from "./constants/index.mjs";

/** Result statuses of the fleet CLI loops that have no shared constant. */
const FLEET_CLI_STATUS = Object.freeze({ RECONCILE: "reconcile", ACTIVE: "active" });
/** Accepted values of the code-only retry switch. */
const CODE_ONLY_RETRY = Object.freeze({ OFF: "0", ON: "1" });
/** Timeout, in milliseconds, of a docker or remote-state subprocess call. */
const SUBPROCESS_TIMEOUT_MS = 30000;
/** Output cap, in bytes, of the remote phase context subprocess. */
const PHASE_CONTEXT_MAX_BUFFER = 2 * 1024 * 1024;

const required = (env, name) => { const value = env[name]; if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`); return value; };
/** Sleep `ms`, resolving early once any given signal aborts. */
const pause = (ms, ...signals) => new Promise((resolve) => {
  const live = signals.filter(Boolean);
  if (live.some((signal) => signal.aborted)) return resolve();
  const done = () => { clearTimeout(timer); for (const signal of live) signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  for (const signal of live) signal.addEventListener("abort", done, { once: true });
});
const provider = (value, name) => { if (!isLoopProvider(value)) throw new Error(`${name} must be ${LOOP_PROVIDER_LIST}`); return value; };
const pendingFeedback = (task) => {
  const evidence = Array.isArray(task?.evidence) ? task.evidence : [];
  const pending = [];
  for (let i = 0; i < evidence.length; i++) {
    const entry = evidence[i];
    if (entry?.kind !== EVIDENCE_KIND.DIAGNOSTIC || typeof entry.detail !== "string") continue;
    const match = entry.detail.match(/^Cancelled gate wait at (G0_confirm|G1_review|G2_codereview): /);
    if (!match) continue;
    const approvedAfter = evidence.slice(i + 1).some((later) => later?.kind === EVIDENCE_KIND.APPROVAL && later.result === EVIDENCE_RESULT.PASS && later.gate === match[1]);
    if (!approvedAfter) pending.push(entry.detail);
  }
  return pending;
};
function workerMapping(env, workerIds, defaultAgent) {
  if (!env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]) return Object.fromEntries(workerIds.map((id) => [id, defaultAgent]));
  let mapping;
  try { mapping = JSON.parse(env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]); } catch { throw new Error("AIDLC_FLEET_WORKER_PROVIDERS must be a JSON object"); }
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping) || Object.keys(mapping).length !== workerIds.length || workerIds.some((id) => !Object.hasOwn(mapping, id) || !isLoopProvider(mapping[id])) || Object.keys(mapping).some((id) => !workerIds.includes(id))) throw new Error(`AIDLC_FLEET_WORKER_PROVIDERS must map every configured worker ID to ${LOOP_PROVIDER_LIST}`);
  return mapping;
}
/** This worker's provider: AIDLC_FLEET_WORKER_AGENT, else its entry in
 * AIDLC_FLEET_WORKER_PROVIDERS (keyed by worker ID), else AIDLC_FLEET_AGENT
 * (the lead's provider — only a last resort, so a copied lead env cannot
 * override this worker's own mapping), else undefined. */
function workerProvider(env, workerId) {
  if (env[ENV.AIDLC_FLEET_WORKER_AGENT] !== undefined) return provider(env[ENV.AIDLC_FLEET_WORKER_AGENT], ENV.AIDLC_FLEET_WORKER_AGENT);
  if (env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]) {
    let mapping;
    try { mapping = JSON.parse(env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]); } catch { throw new Error("AIDLC_FLEET_WORKER_PROVIDERS must be a JSON object"); }
    if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) throw new Error("AIDLC_FLEET_WORKER_PROVIDERS must be a JSON object");
    if (Object.hasOwn(mapping, workerId)) return provider(mapping[workerId], `AIDLC_FLEET_WORKER_PROVIDERS["${workerId}"]`);
  }
  return env[ENV.AIDLC_FLEET_AGENT] === undefined ? undefined : provider(env[ENV.AIDLC_FLEET_AGENT], ENV.AIDLC_FLEET_AGENT);
}

/** Worker image tag: explicit AIDLC_WORKER_DOCKER_IMAGE, else the project's
 * `.agents/config.json` `loop.workerImage[provider]`, else the default tag
 * (built from the shipped Dockerfile when missing). */
function workerImageTag({ env, root, agent, onEvent }) {
  const requested = env[ENV.AIDLC_WORKER_DOCKER_IMAGE];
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

/** Package-local entrypoint. The service wrapper supplies its MCP HTTP client.
 * `signal` stops after the current turn; `cancelSignal` also aborts the
 * in-flight agent turn (result status `stopped`). `onEvent(event)` receives
 * every emitted event object instead of `out(JSON.stringify(event))`.
 * `untilStop` applies to role `supervisor` only (see runFleetSupervisor). */
export async function runFleetCli(argv, { callTool, env = process.env, out = console.log, onEvent, signal, cancelSignal, untilStop = false, coordinator: coordinatorOverride } = {}) {
  const [role, targetId, ...flags] = argv;
  if (!Object.values(FLEET_PROCESS_ROLE).includes(role) || ((role === FLEET_PROCESS_ROLE.COORDINATOR || role === FLEET_PROCESS_ROLE.FEATURE || role === FLEET_PROCESS_ROLE.SUPERVISOR) && !targetId) || flags.some((arg) => arg !== "--once") || (role === FLEET_PROCESS_ROLE.SUPERVISOR && flags.length) || (role === FLEET_PROCESS_ROLE.WORKER && targetId && targetId !== "--once")) throw new Error("Usage: aidlc-fleet coordinator <task-id> [--once] | feature <feature-id> [--once] | supervisor <task-id> | worker [--once]");
  const once = flags.includes("--once") || (role === FLEET_PROCESS_ROLE.WORKER && targetId === "--once");
  if (role === FLEET_PROCESS_ROLE.WORKER && targetId && targetId !== "--once") throw new Error("worker accepts no task ID");
  const root = resolve(required(env, ENV.AIDLC_FLEET_PROJECT_ROOT));
  const url = required(env, ENV.AIDLC_FLEET_URL);
  const token = required(env, ENV.AIDLC_FLEET_TOKEN);
  const workspace = required(env, ENV.AIDLC_FLEET_WORKSPACE);
  const remote = env[ENV.AIDLC_FLEET_GIT_REMOTE] ?? "origin";
  const limits = validateFleetLimits({
    ...(env[ENV.AIDLC_FLEET_MAX_TURNS] ? { maxTurns: Number(env[ENV.AIDLC_FLEET_MAX_TURNS]) } : {}),
    ...(env[ENV.AIDLC_FLEET_TURN_TIMEOUT_MS] ? { turnTimeoutMs: Number(env[ENV.AIDLC_FLEET_TURN_TIMEOUT_MS]) } : {}),
    ...(env[ENV.AIDLC_FLEET_MAX_STALL_TURNS] ? { maxStallTurns: Number(env[ENV.AIDLC_FLEET_MAX_STALL_TURNS]) } : {}),
    ...(env[ENV.AIDLC_FLEET_MAX_WORKERS] ? { maxWorkers: Number(env[ENV.AIDLC_FLEET_MAX_WORKERS]) } : {}),
    ...(env[ENV.AIDLC_FLEET_LEASE_MS] ? { leaseMs: Number(env[ENV.AIDLC_FLEET_LEASE_MS]) } : {}),
    ...(env[ENV.AIDLC_FLEET_HEARTBEAT_MS] ? { heartbeatMs: Number(env[ENV.AIDLC_FLEET_HEARTBEAT_MS]) } : {})
  });
  const repository = createFleetRemoteRepository({ callTool, url, token, workspace, root, workerId: env[ENV.AIDLC_FLEET_WORKER_ID] });
  const pollMs = env[ENV.AIDLC_FLEET_POLL_MS] ? Number(env[ENV.AIDLC_FLEET_POLL_MS]) : LOOP_POLL_MS.DEFAULT;
  if (!Number.isSafeInteger(pollMs) || pollMs < LOOP_POLL_MS.MIN || pollMs > LOOP_POLL_MS.MAX) throw new Error("AIDLC_FLEET_POLL_MS must be 1000..300000");
  if (env[ENV.AIDLC_FLEET_CODE_ONLY_RETRY] && ![CODE_ONLY_RETRY.OFF, CODE_ONLY_RETRY.ON].includes(env[ENV.AIDLC_FLEET_CODE_ONLY_RETRY])) throw new Error("AIDLC_FLEET_CODE_ONLY_RETRY must be 0 or 1");
  const emit = typeof onEvent === "function" ? (event) => onEvent(event) : (event) => out(JSON.stringify(event));
  const stopRequested = () => Boolean(signal?.aborted || cancelSignal?.aborted);
  if (role === FLEET_PROCESS_ROLE.WORKER) {
    const workerId = required(env, ENV.AIDLC_FLEET_WORKER_ID);
    const workerAgent = workerProvider(env, workerId);
    const requestedImage = workerImageTag({ env, root, agent: workerAgent, onEvent: emit });
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(requestedImage)) throw new Error("Invalid Docker worker image");
    const image = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", requestedImage], {env:{PATH:env.PATH ?? "/usr/bin:/bin"},encoding:"utf8",timeout:SUBPROCESS_TIMEOUT_MS,stdio:["ignore","pipe","ignore"]}).trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error("Docker worker image lacks immutable image ID");
    const uid = process.getuid?.(), gid = process.getgid?.();
    if (!Number.isSafeInteger(uid) || uid < 1 || !Number.isSafeInteger(gid) || gid < 1) throw new Error("Docker worker requires a non-root host uid and gid");
    const preflight = async (agent) => {
      const empty = mkdtempSync(join(tmpdir(), "aidlc-worker-preflight-"));
      try {
        const invocation = workerDockerInvocation({workspace:empty,image,command:agent,args:["--version"],credentialEnv:workerCredentialKeys(agent, env),hostEnv:env,uid,gid});
        execFileSync("docker", ["info"], {env:{PATH:invocation.env.PATH},stdio:"ignore",timeout:SUBPROCESS_TIMEOUT_MS});
        execFileSync("docker", ["image","inspect",image], {env:{PATH:invocation.env.PATH},stdio:"ignore",timeout:SUBPROCESS_TIMEOUT_MS});
        const name = `aidlc-worker-preflight-${randomUUID()}`;
        const args = invocation.args.filter((arg,index) => !(index===1 && arg==="--rm"));
        args.splice(1,0,"--name",name);
        let failure;
        try { execFileSync(invocation.command, args, {env:invocation.env,stdio:"ignore",timeout:SUBPROCESS_TIMEOUT_MS}); }
        catch (error) { failure = error; }
        try { execFileSync("docker",["rm","--force",name],{env:{PATH:invocation.env.PATH},stdio:"ignore",timeout:SUBPROCESS_TIMEOUT_MS}); }
        catch { throw new Error("Could not confirm Docker preflight container removal"); }
        if (failure) throw failure;
      } finally { rmSync(empty,{recursive:true,force:true}); }
    };
    if (workerAgent) await preflight(workerAgent);
    const baseHandoff = createIsolatedWorkerGitHandoff({ root, worktreesRoot: resolve(required(env, ENV.AIDLC_FLEET_WORKTREES_ROOT)), remote });
    const sessions = new Map();
    const dropSession = (key, current) => { current.log?.close(); rmSync(current.home,{recursive:true,force:true}); sessions.delete(key); };
    const cleanupSession = (workspace) => { const current=sessions.get(workspace.root); if(current) dropSession(workspace.root, current); };
    // Same container record and raw output tee as the local loop, written under
    // this worker checkout's .agents/data/tasks/<task>/runtime/workers (the
    // index entry carries this host's name). Best-effort: reported once, never fatal.
    const openLog = (job) => {
      const diagnostic = (error) => emit({ type: "diagnostic", taskId: job.taskId, itemId: job.itemId, message: `Worker log unavailable for assignment ${job.assignmentId}: ${error instanceof Error ? error.message : String(error)}` });
      try { return openWorkerLog({ root, taskId: job.taskId, assignmentId: job.assignmentId, itemId: job.itemId, workerId, agent: job.agent, mode: LOOP_MODE.FLEET, onError: diagnostic }); }
      catch (error) { diagnostic(error); return null; }
    };
    const handoff = {
      ...baseHandoff,
      async prepare(job) {
        const workspace=await baseHandoff.prepare(job);
        const home=mkdtempSync(join(tmpdir(),"aidlc-worker-home-")); chmodSync(home,0o700);
        const labels = { "aidlc.task": job.taskId, "aidlc.item": job.itemId, "aidlc.worker": workerId, "aidlc.assignment": job.assignmentId };
        sessions.set(workspace.root,{home,agent:job.agent,assignmentId:job.assignmentId,attempt:job.attempt,epoch:job.epoch,workerId,image,sessionId:null,labels,log:openLog(job),turns:0});
        return workspace;
      },
      async finish(args) { try { return await baseHandoff.finish(args); } finally { cleanupSession(args.workspace); } },
      async discard(args) { try { return await baseHandoff.discard(args); } finally { cleanupSession(args.workspace); } }
    };
    const isolatedDriver = async (turn) => {
      const session=sessions.get(turn.root);
      if (!session || session.agent !== turn.agent || (turn.sessionId && turn.sessionId !== session.sessionId)) throw new Error("Docker worker session is not recoverable; reconcile this assignment");
      const credentialEnv = workerCredentialKeys(turn.agent, env);
      const name = `aidlc-worker-${randomUUID()}`;
      let started = false;
      session.turns += 1;
      session.log?.turnStart(name, session.turns);
      try {
        const result = await runAgentTurn({...turn, root:"/workspace", env, spawnProcess: (command,args,options) => {
          const invocation=workerDockerInvocation({workspace:turn.root,image,command,args,credentialEnv,hostEnv:env,uid,gid,sessionHome:session.home,labels:session.labels});
          const dockerArgs=invocation.args.filter((arg,index) => !(index===1 && arg==="--rm"));
          dockerArgs.splice(1,0,"--name",name);
          started = true;
          const child = spawn(invocation.command,dockerArgs,{...options,cwd:turn.root,env:invocation.env});
          if (session.log) { session.log.tee(child); child.once("close", (code) => session.log.turnEnd(code)); }
          return child;
        }});
        session.sessionId=result.sessionId;
        return result;
      } finally {
        if (started) {
          try { execFileSync("docker",["rm","--force",name],{env:{PATH:env.PATH ?? "/usr/bin:/bin"},stdio:"ignore",timeout:SUBPROCESS_TIMEOUT_MS}); }
          catch { throw new Error("Could not confirm isolated Docker worker removal; reconcile before continuing"); }
        }
      }
    };
    for (;;) {
      if (stopRequested()) return { status: LOOP_RUN_STATE.STOPPED };
      let result;
      try { result = await runFleetWorker({ repository, workerId, workerAgent, preflight, limits, driver: isolatedDriver, handoff, cancelSignal, packet: async ({ job, snapshot }) => [
        `AI-DLC worker assignment ${job.assignmentId}, attempt ${job.attempt}.`,
        `Task: ${snapshot.task.title} (${job.taskId}). Item: ${job.itemId}.`,
        `Only change these owned paths: ${job.ownedPaths.join(", ")}.`,
        `Base commit: ${job.baseCommit}. Assigned branch: ${job.branch}.`,
        `Complete the scoped item and report remaining risks. The supervisor handles the Git commit and push. End the final answer with a Conventional Commits message on its own line as AI-DLC-COMMIT: type(scope): subject (for example AI-DLC-COMMIT: docs(ui): add web UI improvement proposal), followed by ${COMPLETION_MARKER} on its own line.`,
        ...(env[ENV.AIDLC_FLEET_CODE_ONLY_RETRY] === CODE_ONLY_RETRY.ON ? ["This assignment is declared code-only: perform no external side effects beyond the supervisor's Git handoff."] : [])
      ].join("\n"), onEvent: emit }); }
      finally { for (const [workspace, entry] of sessions) dropSession(workspace, entry); }
      emit(result);
      if (once || result.status === LOOP_RUN_STATE.STOPPED) return result;
      await pause(pollMs, signal, cancelSignal);
    }
  }
  const workerIds = required(env, ENV.AIDLC_FLEET_WORKER_IDS).split(",").map((value) => value.trim()).filter(Boolean);
  const agent = provider(env[ENV.AIDLC_FLEET_AGENT] ?? PROVIDER.CODEX, ENV.AIDLC_FLEET_AGENT);
  const workerProviders = workerMapping(env, workerIds, agent);
  const handoff = createLeadGitHandoff({ root, integrationBranch: required(env, ENV.AIDLC_FLEET_INTEGRATION_BRANCH), remote, agent });
  const remoteState = join(root, ".agents/aidlc/scripts/remote-state.mjs");
  if (!existsSync(remoteState)) throw new Error(`Remote lifecycle CLI is missing: ${remoteState}`);
  const leadTaskFor = (taskId) => ({ ownerId: env[ENV.AIDLC_FLEET_LEAD_ID] ?? "lead", workerIds, workerProviders, allowCodeOnlyRetry: env[ENV.AIDLC_FLEET_CODE_ONLY_RETRY] === CODE_ONLY_RETRY.ON, pollMs, limits, handoff, completeItem: repository.completeItem,
      packet: async (snapshot, leadEpoch) => {
        const fleetEnv = { ...env, [ENV.AIDLC_FLEET_LEAD_EPOCH]: String(leadEpoch), [ENV.AIDLC_FLEET_LEAD_OWNER_TOKEN]: repository.leadOwnerToken() };
        const raw = execFileSync(process.execPath, [remoteState, "phase", "context", taskId], { cwd: root, env: fleetEnv, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: PHASE_CONTEXT_MAX_BUFFER });
        const packet = JSON.parse(raw);
        if (packet?.ok !== true || typeof packet.result?.content !== "string" || !packet.result.content) throw new Error("Remote phase context is empty or invalid");
        const feedback = pendingFeedback(snapshot.task);
        const feedbackBlock = feedback.length ? `Human feedback (revise the current review artifact accordingly, then re-present the gate):\n${feedback.map((text) => `- ${text}`).join("\n")}\n\n` : "";
        return `${feedbackBlock}${packet.result.content}\n\nFleet supervisor: canonical nextAction is ${JSON.stringify(snapshot.nextAction)}. Use only remote-state.mjs for lifecycle commands. Never approve a gate.`;
      },
      driver: async ({ leadEpoch, prompt, timeoutMs, signal: turnSignal }) => {
        return runAgentTurn({ agent, root, prompt, timeoutMs, signal: turnSignal, env: { ...env, [ENV.AIDLC_FLEET_LEAD_EPOCH]: String(leadEpoch), [ENV.AIDLC_FLEET_LEAD_OWNER_TOKEN]: repository.leadOwnerToken() }, onEvent: emit });
      } });
  const runTask = async (taskId, reservedJobs = []) => runFleetCoordinator({ repository, taskId, ...leadTaskFor(taskId), reservedJobs, stopSignal: signal, cancelSignal, onEvent: emit });
  if (role === FLEET_PROCESS_ROLE.SUPERVISOR) {
    const result = await runFleetSupervisor({ repository, taskId: targetId, ...leadTaskFor(targetId), signal, cancelSignal, untilStop, onEvent: emit, ...(coordinatorOverride ? { coordinator: coordinatorOverride } : {}) });
    emit(result);
    return result;
  }
  for (;;) {
    if (stopRequested()) return { status: LOOP_RUN_STATE.STOPPED };
    if (role === FLEET_PROCESS_ROLE.FEATURE) {
      const feature = await repository.getFeature({ featureId: targetId });
      if (!feature) throw new Error(`Unknown feature ${targetId}`);
      if (feature.integrationBranch !== env[ENV.AIDLC_FLEET_INTEGRATION_BRANCH]) throw new Error("Feature integration branch differs from configured checkout");
      const readiness = await repository.featureReady({ featureId: targetId });
      const ready = readiness.items.filter((item) => item.ready);
      if (!ready.length && readiness.items.every((item) => !item.blockers.length)) return { status: LOOP_RUN_STATE.COMPLETE, featureId: targetId };
      const results = [];
      for (const member of ready) {
        const reservedJobs = (await repository.listAllJobs()).filter((job) => job.taskId !== member.taskId);
        const result = await runTask(member.taskId, reservedJobs);
        results.push(result); emit(result);
        if (result.status === LOOP_RUN_STATE.STOPPED) return { status: LOOP_RUN_STATE.STOPPED, featureId: targetId, results };
        if (result.status === LOOP_RUN_STATE.GATE) return { status: LOOP_RUN_STATE.GATE, featureId: targetId, results, blockedTaskIds: readiness.items.filter((item) => !item.ready && item.blockers.length).map((item) => item.taskId) };
      }
      const stopped = results.some((entry) => [LOOP_RUN_STATE.BLOCKED, FLEET_CLI_STATUS.RECONCILE, LOOP_RUN_STATE.PAUSED, LOOP_RUN_STATE.TERMINAL].includes(entry.status));
      const result = { status: !ready.length || stopped ? LOOP_RUN_STATE.BLOCKED : FLEET_CLI_STATUS.ACTIVE, featureId: targetId, results, blockedTaskIds: readiness.items.filter((member) => !member.ready && member.blockers.length).map((member) => member.taskId) };
      if (once || result.status === LOOP_RUN_STATE.BLOCKED) return result;
      await pause(pollMs, signal, cancelSignal);
      continue;
    }
    const result = await runTask(targetId);
    emit(result);
    if (once || [LOOP_RUN_STATE.TERMINAL, LOOP_RUN_STATE.COMPLETE, LOOP_RUN_STATE.BLOCKED, LOOP_RUN_STATE.PAUSED, FLEET_CLI_STATUS.RECONCILE, LOOP_RUN_STATE.GATE, LOOP_RUN_STATE.STOPPED].includes(result.status)) return result;
    await pause(pollMs, signal, cancelSignal);
  }
}
