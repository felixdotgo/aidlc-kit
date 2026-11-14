/**
 * Loop authority adapters: one interface the shared loop daemon, intake, and
 * dashboard actions use for both `local` and `fleet` modes.
 *
 *   mode                                  "local" | "fleet"
 *   listActionable()                      loop-owned tasks whose nextAction is run_phase (oldest first)
 *   runTask({ taskId, signal, cancelSignal, onEvent })
 *                                         one supervised run until a gate, block, pause, completion or stop
 *   intake({ requirement, taskId?, title? })  create a loop-owned task without running it
 *   resumeTask(taskId)                    re-activate a paused task
 *   listTasks() / getTask(id) / gate(id)  read models for the dashboard (fleet)
 *   approve({ taskId, source, reviewerToken })  fleet reviewer approval of the current snapshot
 *   feedback({ taskId, reason, source })  fleet human feedback that keeps the task at its gate
 *                                         (local dashboards call `state.mjs task status` directly)
 *
 * The adapters never approve a gate on their own and never fall back from one
 * authority to the other. Fleet credentials are scoped: the reviewer token is
 * stripped from every lead/worker environment and is passed only to the single
 * `remote-state.mjs gate approve` child of `approve`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { requireLocalAuthority } from "./authority.mjs";
import { isLoopProvider } from "./loop-drivers.mjs";
import { agentModel, loopRoster } from "./loop-env.mjs";
import { deriveTaskIdentity, prepareLoopIntake } from "./loop-intake.mjs";
import { deriveLoopIdentity } from "./loop-identity-model.mjs";
import { readLoopRecord, validateLimits } from "./loop-runtime.mjs";
import { createIsolatedLocalSupervisor } from "./loop-supervisor-run-local.mjs";
import { explainFleetConflict } from "./loop-holder.mjs";
import { loadState, loadTask, nextAction, normalizeTitle } from "./store.mjs";
import { resolveTaskRuntimeRead, taskRuntimeDir } from "./task-runtime.mjs";
import { ENV, GATE, ID_PATTERN, LOOP_MODE, LOOP_ROLE, MCP_TOOL, MIN_REVIEWER_TOKEN_LENGTH, NEXT_ACTION, PROVIDER, REQUIREMENT_MAX_BYTES, TASK_STATUS, TRANSITION_MODE } from "./constants/index.mjs";

const LEAD_CLAIM_LEASE_MS = 60000;
const byUpdatedAt = (a, b) => String(a.updatedAt ?? "").localeCompare(String(b.updatedAt ?? "")) || a.id.localeCompare(b.id);
const tasksDir = (root) => join(root, ".agents", "data", "tasks");

/** The intake record written by `prepareLoopIntake`, or null. */
export function readIntakeRecord(root, taskId) {
  if (!ID_PATTERN.test(taskId ?? "")) return null;
  const path = resolveTaskRuntimeRead(root, taskId, "intake.json");
  try { if (!lstatSync(path).isFile()) return null; return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

const stateError = (error) => {
  const stderr = String(error?.stderr ?? "").trim();
  try { const parsed = JSON.parse(stderr); if (parsed?.error?.message) return new Error(explainFleetConflict(parsed.error.message)); } catch { /* not JSON */ }
  return stderr ? new Error(explainFleetConflict(stderr.split("\n").filter(Boolean).at(-1))) : error;
};

/** Pick a unique, case-insensitive task id for an intake that did not name one. */
const uniqueTaskId = (root, slug, takenIds) => {
  const dirs = existsSync(tasksDir(root)) ? readdirSync(tasksDir(root)) : [];
  const existing = new Set([...takenIds, ...dirs].map((id) => id.toLowerCase()));
  const base = slug.slice(0, 120).replace(/-+$/, "") || "loop-task";
  let taskId = slug;
  for (let suffix = 2; existing.has(taskId.toLowerCase()); suffix += 1) taskId = `${base}-${suffix}`;
  return taskId;
};

/** The model an opencode lead would use (loop.lead.model, else AIDLC_OPENCODE_MODEL),
 * or undefined — the only input `deriveLoopIdentity` accepts, so other leads always
 * use the fallback. */
const resolveModel = (agent, env, models) => {
  if (agent !== PROVIDER.OPENCODE) return undefined;
  return agentModel({ agentId: LOOP_ROLE.LEAD, provider: agent, models, env: env ?? process.env });
};

/** Identity for an intake: the model-derived one when requested and available, else the slugify derivation. */
const intakeIdentity = async (requirement, { agent, env, deriveModel = false, models }) => {
  const modeled = deriveModel ? await deriveLoopIdentity(requirement, { model: resolveModel(agent, env, models) }) : null;
  return modeled ?? deriveTaskIdentity(requirement);
};

/** Run intake and roll back the intake files this call created when no task came into being. */
const guardedIntake = async (root, taskId, readTask, body) => {
  const files = [resolveTaskRuntimeRead(root, taskId, "intake.json"), resolveTaskRuntimeRead(root, taskId, "requirement.md")];
  const preexisting = files.map((path) => existsSync(path));
  const runtimeExisted = existsSync(taskRuntimeDir(root, taskId));
  try { return await body(); }
  catch (error) {
    if (!(await readTask(taskId))) {
      files.forEach((path, index) => { if (!preexisting[index]) { try { unlinkSync(path); } catch (cleanupError) { if (cleanupError?.code !== "ENOENT") throw cleanupError; } } });
      if (!runtimeExisted) { try { rmdirSync(taskRuntimeDir(root, taskId)); } catch { /* not empty or already gone */ } }
      try { rmdirSync(join(tasksDir(root), taskId)); } catch { /* not empty or already gone */ }
    }
    throw error;
  }
};

const validRequirement = (requirement) => {
  if (typeof requirement !== "string" || !requirement.trim() || Buffer.byteLength(requirement) > REQUIREMENT_MAX_BYTES) throw new Error("Requirement must contain 1–8192 bytes");
};

/* ---------------------------------------------------------------- local */

/** A task is loop-owned locally when it has an intake record or a loop run record. */
export function isLocalLoopOwned(root, taskId) {
  if (!ID_PATTERN.test(taskId ?? "")) return false;
  const record = readIntakeRecord(root, taskId);
  if (record) return record.authority !== LOOP_MODE.FLEET;
  return readLoopRecord(root, taskId) !== null;
}

export function createLocalAuthority({ root, agent, workers = {}, workerImages = {}, limits, pollMs, models, supervisor = createIsolatedLocalSupervisor, env = process.env } = {}) {
  requireLocalAuthority();
  const stateScript = join(root, ".agents/aidlc/scripts/state.mjs");
  const owned = (id) => { try { return isLocalLoopOwned(root, id); } catch { return true; } };
  return {
    mode: LOOP_MODE.LOCAL,
    isOwned: owned,
    async listActionable() {
      return Object.values(loadState(root).tasks).filter((task) => nextAction(task, root).classification === NEXT_ACTION.RUN_PHASE && owned(task.id)).sort(byUpdatedAt);
    },
    async runTask({ taskId, signal, cancelSignal, onEvent }) {
      const run = supervisor({ root, taskId, agent, workers, workerImages, limits, pollMs, models, signal, cancelSignal, untilStop: true, onEvent });
      return readLoopRecord(root, taskId) ? run.resume() : run.start();
    },
    /** Interactive work keeps priority: intake refuses while a non-loop task is actionable. */
    async intake({ requirement, taskId: requested, title: requestedTitle, deriveModel = false }) {
      validRequirement(requirement);
      const identity = await intakeIdentity(requirement, { agent, env, deriveModel, models });
      const state = loadState(root);
      const taskId = requested || uniqueTaskId(root, identity.slug, [...Object.keys(state.tasks), ...Object.keys(state.archive ?? {})]);
      if (!ID_PATTERN.test(taskId)) throw new Error("Valid task ID required");
      const title = typeof requestedTitle === "string" && requestedTitle.trim() ? normalizeTitle(requestedTitle) : identity.title;
      const actionableIds = (current) => Object.values(current.tasks).filter((task) => task.id !== taskId && nextAction(task, root).classification === NEXT_ACTION.RUN_PHASE).map((task) => task.id).sort();
      const interactive = actionableIds(state).filter((id) => !owned(id));
      if (interactive.length) throw new Error(`Task create is blocked while interactive work is actionable: ${interactive.join(", ")}. Finish or pause it before starting loop work`);
      const readTask = async (id) => loadTask(root, id);
      await guardedIntake(root, taskId, readTask, () => prepareLoopIntake({ root, taskId, requirement, title, authority: LOOP_MODE.LOCAL, readTask, createTask: async ({ taskId: id, title: taskTitle }) => {
        const loopOwned = actionableIds(loadState(root)).filter((other) => owned(other));
        try { execFileSync(process.execPath, [stateScript, "task", "create", id, "--title", taskTitle, ...(loopOwned.length ? ["--switch-from", loopOwned.join(",")] : []), "--root", root], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }); }
        catch (error) { throw stateError(error); }
      } }));
      return { ok: true, taskId, title, authority: LOOP_MODE.LOCAL };
    },
    async resumeTask(taskId) {
      const task = loadTask(root, taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (task.status !== TASK_STATUS.PAUSED || task.handoff) throw new Error(`Only a paused task without a handoff can be resumed (status: ${task.status})`);
      try { return JSON.parse(execFileSync(process.execPath, [stateScript, "task", "status", taskId, "--status", TASK_STATUS.ACTIVE, "--root", root], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" })); }
      catch (error) { throw stateError(error); }
    }
  };
}

/* ---------------------------------------------------------------- fleet */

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

/** Build the lead environment for fleet runs: validated service settings, the
 * configured roster, `loop.limits`/`loop.pollMs` as defaults (explicit
 * `AIDLC_FLEET_*` env wins), and no reviewer credentials. */
export function fleetLeadEnv({ root, agent, workers, limits, pollMs, env = process.env }) {
  for (const name of FLEET_REQUIRED) if (typeof env[name] !== "string" || !env[name].trim()) throw new Error(`Fleet loop requires ${name} for the configured remote authority`);
  if (env[ENV.AIDLC_FLEET_PROJECT_ROOT] && resolve(env[ENV.AIDLC_FLEET_PROJECT_ROOT]) !== root) throw new Error("AIDLC_FLEET_PROJECT_ROOT does not match the loop root; refusing to run");
  const workerIds = Object.keys(workers).join(",");
  if (env[ENV.AIDLC_FLEET_WORKER_IDS] && env[ENV.AIDLC_FLEET_WORKER_IDS].split(",").map((value) => value.trim()).filter(Boolean).join(",") !== workerIds) throw new Error("AIDLC_FLEET_WORKER_IDS does not match the configured loop workers");
  if (env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]) {
    // Compare content, not the JSON string: key order and spacing do not matter.
    let mapping; try { mapping = JSON.parse(env[ENV.AIDLC_FLEET_WORKER_PROVIDERS]); } catch { mapping = null; }
    const same = mapping && typeof mapping === "object" && !Array.isArray(mapping) && Object.keys(mapping).length === Object.keys(workers).length && Object.entries(workers).every(([id, provider]) => mapping[id] === provider);
    if (!same) throw new Error("AIDLC_FLEET_WORKER_PROVIDERS does not match the configured loop workers");
  }
  const lead = { ...env, [ENV.AIDLC_FLEET_PROJECT_ROOT]: root, [ENV.AIDLC_FLEET_WORKER_IDS]: workerIds, [ENV.AIDLC_FLEET_WORKER_PROVIDERS]: JSON.stringify(workers), [ENV.AIDLC_FLEET_AGENT]: agent };
  for (const name of REVIEWER_SECRETS) delete lead[name];
  for (const [key, name] of Object.entries(LIMIT_ENV)) if (limits?.[key] !== undefined && lead[name] === undefined) lead[name] = String(limits[key]);
  if (pollMs !== undefined && lead[ENV.AIDLC_FLEET_POLL_MS] === undefined) lead[ENV.AIDLC_FLEET_POLL_MS] = String(pollMs);
  return lead;
}

export async function createFleetAuthority({ root, agent, workers = {}, limits, pollMs, models, env = process.env, callTool: callToolOverride, runCli } = {}) {
  if (!isLoopProvider(agent)) throw new Error("Loop requires a configured lead and worker providers");
  const leadEnv = fleetLeadEnv({ root, agent, workers, limits, pollMs, env });
  const url = leadEnv[ENV.AIDLC_FLEET_URL], token = leadEnv[ENV.AIDLC_FLEET_TOKEN], workspace = leadEnv[ENV.AIDLC_FLEET_WORKSPACE];
  const remoteState = join(root, ".agents/aidlc/scripts/remote-state.mjs");
  if (!existsSync(remoteState)) throw new Error(`Remote lifecycle CLI is missing: ${remoteState}`);
  const { callRemoteTool } = await import("./remote-state-client.mjs");
  const { createFleetRemoteRepository } = await import("./loop-fleet-remote.mjs");
  const callTool = callToolOverride ?? (({ url: serviceUrl, token: serviceToken, name, args }) => callRemoteTool({ url: serviceUrl, token: serviceToken }, name, args));
  const repository = createFleetRemoteRepository({ callTool, url, token, workspace, root });
  const fleetCli = runCli ?? (await import("./loop-fleet-cli.mjs")).runFleetCli;
  const owned = (id) => readIntakeRecord(root, id)?.authority === LOOP_MODE.FLEET;
  /** Run one remote lifecycle command under a short lead claim (task create/status). */
  const withLead = async (taskId, args) => {
    const claim = await repository.claimLead({ taskId, leaseMs: LEAD_CLAIM_LEASE_MS });
    try { return JSON.parse(execFileSync(process.execPath, [remoteState, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...leadEnv, [ENV.AIDLC_FLEET_LEAD_EPOCH]: String(claim.epoch), [ENV.AIDLC_FLEET_LEAD_OWNER_TOKEN]: repository.leadOwnerToken() } })); }
    catch (error) { throw stateError(error); }
    finally { await repository.releaseLead({ taskId, epoch: claim.epoch }); }
  };
  const readTask = async (id) => { try { return (await repository.readTask({ taskId: id }))?.task ?? null; } catch (error) { if (String(error?.message ?? error).includes("task not found")) return null; throw error; } };
  return {
    mode: LOOP_MODE.FLEET,
    repository,
    isOwned: owned,
    /** Fail closed before starting: the service must answer and the integration branch must exist on the remote. */
    async preflight() {
      await callTool({ url, token, name: MCP_TOOL.FLEET_GET, args: { workspace } });
      const { readIntegrationCommit } = await import("../remote-state.mjs");
      await readIntegrationCommit({ projectRoot: root, integrationBranch: leadEnv[ENV.AIDLC_FLEET_INTEGRATION_BRANCH], gitRemote: leadEnv[ENV.AIDLC_FLEET_GIT_REMOTE] ?? "origin" });
    },
    async listActionable() {
      return (await repository.listTasks()).filter((task) => task.status === TASK_STATUS.ACTIVE && !task.handoff && owned(task.id) && nextAction(task, root).classification === NEXT_ACTION.RUN_PHASE).sort(byUpdatedAt);
    },
    /** Bounded supervised run: returns at a gate (`gate`/`waiting`) instead of waiting for the reviewer. */
    async runTask({ taskId, signal, cancelSignal, onEvent }) {
      const result = await fleetCli(["supervisor", taskId], { callTool, env: leadEnv, signal, cancelSignal, untilStop: true, onEvent });
      // The fleet supervisor already emitted its `gate` event through onEvent.
      return result && typeof result === "object" ? { ...result, gateEmitted: true } : result;
    },
    async intake({ requirement, taskId: requested, title: requestedTitle, deriveModel = false }) {
      validRequirement(requirement);
      const identity = await intakeIdentity(requirement, { agent, env, deriveModel, models });
      const taskId = requested || uniqueTaskId(root, identity.slug, (await repository.listTasks()).map((task) => task.id));
      if (!ID_PATTERN.test(taskId)) throw new Error("Valid task ID required");
      const title = typeof requestedTitle === "string" && requestedTitle.trim() ? normalizeTitle(requestedTitle) : identity.title;
      await guardedIntake(root, taskId, readTask, () => prepareLoopIntake({ root, taskId, requirement, title, authority: LOOP_MODE.FLEET, readTask, createTask: async ({ taskId: id, title: taskTitle }) => { await withLead(id, ["task", "create", id, "--title", taskTitle]); } }));
      return { ok: true, taskId, title, authority: LOOP_MODE.FLEET };
    },
    async resumeTask(taskId) {
      const task = await readTask(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (task.status !== TASK_STATUS.PAUSED || task.handoff) throw new Error(`Only a paused task without a handoff can be resumed (status: ${task.status})`);
      return withLead(taskId, ["task", "status", taskId, "--status", TASK_STATUS.ACTIVE]);
    },
    async listTasks() { return (await repository.listTasks()).map((task) => ({ ...task, loopOwned: owned(task.id) })); },
    async getTask(taskId) { const snapshot = await repository.readTask({ taskId }); return { task: snapshot?.task ?? null, nextAction: snapshot?.nextAction ?? null, revision: snapshot?.revision ?? null }; },
    /** The current review snapshot for a waiting task (lead-readable inbox + checkpoint). */
    async gate(taskId) {
      const task = await readTask(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      const checkpoint = await repository.readGateCheckpoint({ taskId });
      const inbox = await callTool({ url, token, name: MCP_TOOL.GATE_INBOX_GET, args: { workspace } });
      const snapshot = Array.isArray(inbox) ? inbox.find((entry) => entry.taskId === taskId && entry.gate === task.gate && (!checkpoint?.snapshotId || entry.id === checkpoint.snapshotId)) ?? null : null;
      return { taskId, status: task.status, gate: task.gate, checkpoint, snapshot };
    },
    /** Reviewer approval of the current snapshot. The reviewer token reaches only this child process. */
    async approve({ taskId, source, reviewerToken }) {
      if (typeof reviewerToken !== "string" || reviewerToken.length < MIN_REVIEWER_TOKEN_LENGTH) throw new Error("Fleet gate approval requires the reviewer credential (AIDLC_FLEET_REVIEWER_TOKEN)");
      if (typeof source !== "string" || !source.trim()) throw new Error("Approval source is required");
      const { snapshot, status } = await this.gate(taskId);
      if (status !== TASK_STATUS.BLOCKED_ON_USER || !snapshot) throw new Error("Task has no current gate snapshot to approve");
      try { return JSON.parse(execFileSync(process.execPath, [remoteState, "gate", "approve", taskId, "--snapshot", snapshot.id, "--source", source], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...leadEnv, [ENV.AIDLC_FLEET_REVIEWER_TOKEN]: reviewerToken } })); }
      catch (error) { throw stateError(error); }
    },
    /** Human feedback at a gate: records the `Cancelled gate wait` evidence and re-activates the task
     * so the loop revises and re-presents the same gate. Runs as the lead; never needs the reviewer credential. */
    async feedback({ taskId, reason, source }) {
      if (typeof reason !== "string" || !reason.trim()) throw new Error("Feedback reason is required");
      if (typeof source !== "string" || !source.trim()) throw new Error("Feedback source is required");
      const task = await readTask(taskId);
      if (!task) throw new Error(`Unknown task: ${taskId}`);
      if (task.status !== TASK_STATUS.BLOCKED_ON_USER || task.gate === GATE.NONE) throw new Error("Task is not waiting at a human gate");
      return withLead(taskId, ["task", "status", taskId, "--status", TASK_STATUS.ACTIVE, "--mode", TRANSITION_MODE.AUDITED, "--reason", reason, "--source", source]);
    }
  };
}

/** Create the authority for the configured loop mode; never falls back to the other mode. */
export async function createLoopAuthority({ root, config, env = process.env, ...overrides }) {
  const mode = config?.loop?.mode;
  // `loop.lead` / `loop.workers` entries are `{ provider, model? }`; loopRoster() maps them to the runtime roster.
  const { lead: agent, workers, models, problems } = loopRoster(config);
  // Fail fast on a bad roster or `loop.limits` instead of failing every task run.
  if (problems.length) throw new Error(`Loop requires a configured lead and worker providers: ${problems.join("; ")}`);
  if (!isLoopProvider(agent) || !Object.keys(workers).length || Object.keys(workers).some((id) => !ID_PATTERN.test(id))) throw new Error("Loop requires a configured lead and worker providers");
  if (config?.loop?.limits !== undefined) validateLimits(config.loop.limits);
  const options = { root, agent, workers, workerImages: config?.loop?.workerImage ?? {}, limits: config?.loop?.limits, pollMs: config?.loop?.pollMs, models, env, ...overrides };
  if (mode === LOOP_MODE.LOCAL) return createLocalAuthority(options);
  if (mode === LOOP_MODE.FLEET) return createFleetAuthority({ ...options, env });
  throw new Error("Loop mode is off; configure an enabled loop mode first");
}
