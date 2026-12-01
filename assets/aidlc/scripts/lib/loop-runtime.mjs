/**
 * Local loop runtime: record management, checkpointing, turn orchestration,
 * and pause/resume handling for a single lead.
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeAtomic } from "./fs-safe.mjs";
import { digestJson, sha256 } from "./util.mjs";
import { acquireTaskLease, heldTaskLease, readLiveLease, readTaskLease } from "./loop-lease.mjs";
import { resolveTaskRuntimeRead, taskRuntimePath } from "./task-runtime.mjs";
import { migrateTaskRuntime } from "./task-runtime-migrate.mjs";
import { explainHolder } from "./loop-holder.mjs";
import { addUsage, emptyTurnsUsage, isLoopProvider, LOOP_PROVIDER_LIST, totalTokens } from "./loop-drivers.mjs";
import { isLoopOperationalPath } from "./loop-git.mjs";
import { pendingFeedback, resolveLimitSet } from "./loop-shared.mjs";
import {
  EVIDENCE_KIND,
  EVIDENCE_RESULT,
  HOLDER_ACTIVITY,
  ITEM_STATUS,
  LEASE_STATE,
  LOOP_EVENT,
  LOOP_RUN_MODE,
  LOOP_LIMIT_BOUNDS,
  LOOP_LIMIT_DEFAULTS,
  LOOP_ROLE,
  LOOP_RUN_STATE,
  LOOP_RUN_STATES,
  NEXT_ACTION,
  NEXT_ACTIONS,
  PHASE,
  TASK_STATUS,
  TRANSITION_MODE,
} from "./constants/index.mjs";

export const DEFAULT_LIMITS = LOOP_LIMIT_DEFAULTS;
const states = new Set(LOOP_RUN_STATES);
const LOOP_RECORD_FILE_MODE = 0o600;
const iso = () => new Date().toISOString();

export function validateLimits(input = {}) {
  return resolveLimitSet(input, DEFAULT_LIMITS, LOOP_LIMIT_BOUNDS);
}

export function validateRoot(root) {
  const absolute = resolve(root);
  if (!existsSync(absolute) || !statSync(absolute).isDirectory()) throw new Error(`Invalid project root: ${absolute}`);
  for (const part of [".agents", ".agents/aidlc", ".agents/aidlc/scripts", ".agents/data"]) {
    const path = join(absolute, part);
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Invalid installed workflow path: ${path}`);
  }
  return absolute;
}

/** Write location of the loop run record (`.agents/data/tasks/<task>/runtime/run.json`). */
export const loopRecordPath = (root, taskId) => taskRuntimePath(root, taskId, "run.json");
/** Read location: the runtime record (a pre-runtime record is read only after it is migrated). */
export const loopRecordReadPath = (root, taskId) => resolveTaskRuntimeRead(root, taskId, "run.json");

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isCost = (value) => value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
/**
 * True for an absent (legacy) usage or a well-formed `{ inputTokens, cachedInputTokens?, outputTokens, costUsd, turns }`;
 * `cachedInputTokens` is optional so records written before cached-token accounting stay valid.
 */
function validUsage(usage) {
  if (usage === undefined) return true;
  return Boolean(usage) && typeof usage === "object" && !Array.isArray(usage)
    && isCount(usage.inputTokens) && isCount(usage.outputTokens) && isCount(usage.turns) && isCost(usage.costUsd)
    && (usage.cachedInputTokens === undefined || isCount(usage.cachedInputTokens));
}
/** The record's cumulative usage in its full shape; a record without usage (or without a newer field) reads it as zero. */
export const runUsage = (record) => addUsage(emptyTurnsUsage(), record?.usage);
/** Fold the usage of `turns` agent turns into the record (not persisted here). */
function accumulateUsage(record, usage, turns) {
  record.usage = addUsage(runUsage(record), { ...(usage ?? {}), turns });
}
/** True when the run has an optional token budget and its cumulative tokens (input, cached input, output) reached it. */
export function tokenBudgetReached(record, limits) {
  return limits.maxTotalTokens !== undefined && totalTokens(runUsage(record)) >= limits.maxTotalTokens;
}

function validateRecord(value, taskId) {
  if (!value || value.schemaVersion !== 1 || value.taskId !== taskId || typeof value.runId !== "string" || !value.runId || !isLoopProvider(value.agent) || !states.has(value.status) || !Number.isSafeInteger(value.iteration) || value.iteration < 0 || !Number.isSafeInteger(value.stallTurns) || value.stallTurns < 0 || (value.sessionId !== null && (typeof value.sessionId !== "string" || !value.sessionId)) || !value.limits || !value.updatedAt || Number.isNaN(Date.parse(value.updatedAt))) throw new Error(`Corrupt loop run record for ${taskId}`);
  if (typeof value.pausedByLoop !== "boolean" || (value.stopReason !== null && typeof value.stopReason !== "string") || (value.checkpoint !== null && (typeof value.checkpoint !== "object" || Array.isArray(value.checkpoint))) || (value.status === LOOP_RUN_STATE.PAUSED && !value.stopReason)) throw new Error(`Corrupt loop run record for ${taskId}`);
  validateLimits(value.limits);
  if (!validUsage(value.usage)) throw new Error(`Corrupt loop usage for ${taskId}`);
  if (value.lastFingerprint !== null && (typeof value.lastFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.lastFingerprint))) throw new Error(`Corrupt loop fingerprint for ${taskId}`);
  return value;
}

export function readLoopRecord(root, taskId) {
  const path = loopRecordReadPath(root, taskId);
  try { lstatSync(path); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  let value;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { throw new Error(`Corrupt loop run record for ${taskId}: ${error.message}`); }
  return validateRecord(value, taskId);
}

export function writeLoopRecord(root, record) {
  validateRecord(record, record.taskId);
  migrateTaskRuntime(root, record.taskId, { names: ["run.json"] });
  const path = loopRecordPath(root, record.taskId);
  writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`, { mode: LOOP_RECORD_FILE_MODE });
}

function cli(root, script, args) {
  return execFileSync(process.execPath, [join(root, ".agents/aidlc/scripts", script), ...args, "--root", root], { cwd: root, encoding: "utf8", timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
}
function checkAgent(agent, root) {
  try { execFileSync(agent, ["--version"], { cwd: root, encoding: "utf8", timeout: 5000, maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"] }); }
  catch (error) { throw new Error(`Agent CLI ${agent} is unavailable: ${error?.code ?? error?.message ?? "unknown error"}`); }
}
function envelope(root, script, args) {
  const result = JSON.parse(cli(root, script, args));
  if (result?.ok !== true) throw new Error(`${script} did not return a valid result`);
  return result;
}
/**
 * Read the canonical task and its nextAction through the installed `state.mjs` (two child processes).
 * Deliberately not an in-process `loadTask`/`nextAction`: the subprocess serialises through the state lock
 * (an in-process read would not see a consistent state while an agent command is mid-write), runs the
 * project's installed state code, and fails with its own error text for an unknown task.
 */
export function readCanonical(root, taskId) {
  const next = envelope(root, "state.mjs", ["task", "next", taskId]);
  const shown = envelope(root, "state.mjs", ["task", "show", taskId]);
  const task = shown.result;
  if (!task || task.id !== taskId || next.result?.id !== taskId || !next.nextAction?.classification) throw new Error(`Conflicting canonical task state for ${taskId}`);
  return { task, action: next.nextAction };
}

function safeArtifact(root, relative) {
  if (typeof relative !== "string" || !relative.startsWith(".agents/data/tasks/")) return null;
  const target = resolve(root, relative);
  if (!target.startsWith(`${root}/`)) return null;
  let cursor = root;
  for (const part of relative.split("/")) { cursor = join(cursor, part); try { if (lstatSync(cursor).isSymbolicLink()) return null; } catch (error) { if (error?.code !== "ENOENT") return null; } }
  return target;
}

function worktreeSignal(root) {
  let raw;
  try { raw = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, encoding: "buffer", timeout: 10000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return { kind: "unknown", reason: "git status unavailable or oversized" }; }
  const entries = raw.toString("utf8").split("\0").filter(Boolean);
  if (entries.length > 128) return { kind: "unknown", reason: "too many changed files" };
  const files = [];
  let bytes = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const status = entry.slice(0, 2);
    let name = entry.slice(3);
    if (/^[RC]/.test(status) || /[RC]$/.test(status)) name = entries[++i] ?? name;
    if (isLoopOperationalPath(name)) continue;
    const path = resolve(root, name);
    if (!path.startsWith(`${root}/`)) return { kind: "unknown", reason: "unsafe changed path" };
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 1024 * 1024 || bytes + stat.size > 4 * 1024 * 1024) return { kind: "unknown", reason: "changed file unreadable or oversized" };
      bytes += stat.size;
      files.push([name, status, sha256(readFileSync(path))]);
    } catch (error) {
      if (error?.code === "ENOENT") files.push([name, status, "deleted"]);
      else return { kind: "unknown", reason: "changed file unreadable" };
    }
  }
  return { kind: "known", digest: digestJson(files.sort((a, b) => a[0].localeCompare(b[0]))) };
}

export function fingerprint(root, task, action) {
  const artifacts = {};
  for (const [key, relative] of Object.entries(task.artifacts ?? {})) {
    const path = safeArtifact(root, relative);
    if (!path) { artifacts[key] = "unknown"; continue; }
    try { const stat = statSync(path); artifacts[key] = stat.size > 1024 * 1024 ? "unknown" : sha256(readFileSync(path)); }
    catch (error) { artifacts[key] = error?.code === "ENOENT" ? "missing" : "unknown"; }
  }
  const projection = { phase: task.phase, status: task.status, gate: task.gate, decisions: task.decisions, items: task.tasks, evidence: task.evidence, artifacts, action: { classification: action.classification, itemId: action.itemId, reason: action.reason } };
  const tree = worktreeSignal(root);
  return { digest: digestJson({ projection, tree: tree.kind === "known" ? tree.digest : null }), tree };
}

function checkpoint(task, action, signal, iteration, reason = null) {
  return { goal: task.title.slice(0, 500), state: `${task.phase}/${task.status}/${task.gate}`, completed: task.tasks.filter((item) => item.status === ITEM_STATUS.DONE).map((item) => item.id).slice(0, 30), observations: [`iteration ${iteration}`, `next: ${action.classification}`, `working tree: ${signal.kind}`], hypothesis: null, blockers: reason ? [reason.slice(0, 500)] : [], files: Object.values(task.artifacts ?? {}).slice(0, 10), links: [], nextAction: { classification: action.classification, phase: action.phase, gate: action.gate, itemId: action.itemId, reason: action.reason }, capturedAt: iso() };
}
export const classifyAction = (action) => {
  if (!NEXT_ACTIONS.includes(action?.classification)) throw new Error(`Unknown nextAction classification: ${action?.classification}`);
  return action.classification;
};

function approvalCount(task) { return task.evidence.filter((item) => item.kind === EVIDENCE_KIND.APPROVAL && item.result === EVIDENCE_RESULT.PASS).length; }
function outputStop(record, action, gateView) { return { taskId: record.taskId, runId: record.runId, status: record.status, iteration: record.iteration, sessionId: record.sessionId, stopReason: record.stopReason, usage: runUsage(record), nextAction: action, ...(gateView ? { gateView } : {}) }; }

/**
 * `signal` requests a graceful stop at the next turn boundary; `cancelSignal`
 * additionally cancels the in-flight agent turn. Either way the run ends as
 * `stopped` (the canonical task is NOT paused) and a later resume continues
 * from fresh canonical nextAction. A failure observed while stopping is a
 * shutdown side effect (a terminal Ctrl-C also reaches the agent child), not a
 * transport failure, so it never pauses the task.
 */
/** Next step the loop takes after a turn outcome. */
const LOOP_STEP = Object.freeze({ CONTINUE: "continue", STOP: "stop", PAUSE: "pause" });
/** What one turn (a build dispatch or a lead turn) produced. */
const TURN_OUTCOME = Object.freeze({
  BUILD_FAILED: "build_failed",
  CONTEXT_FAILED: "context_failed",
  AGENT_FAILED: "agent_failed",
  APPROVALS_CHANGED: "approvals_changed",
  COMPLETED: "completed",
});
const LEAD_PROMPT_SUFFIX = "\n\nLoop supervisor: complete the current authorized phase or item. "
  + "Use canonical lifecycle commands for evidence and gates. Never approve a human gate. Stop at a gate and report progress.";
const FEEDBACK_PROMPT_HEADER = "Human feedback (revise the current review artifact accordingly, then re-present the gate):";
const CONTEXT_FAILED_REASON = "context packet generation or validation failed; inspect context.mjs and resume after repair";
const APPROVALS_CHANGED_REASON = "Approval evidence changed during an agent turn";
const TURN_LIMIT_REASON = "turn limit reached";
const TOKEN_BUDGET_REASON = "token budget reached";
/** Agent turns one lead turn accounts for in the run usage. */
const LEAD_TURN_COUNT = 1;
/** Within one lead turn the in-turn checkpoint is written at most this often; the end-of-turn checkpoint is always written. */
export const LEAD_CHECKPOINT_DEBOUNCE_MS = 10000;

/** Persist the run record with a fresh `updatedAt`. */
function saveRecord(root, record) {
  record.updatedAt = iso();
  writeLoopRecord(root, record);
}

/**
 * Fold one observed turn into the record: bump the iteration, count a stall when the fingerprint did not
 * move, remember the new fingerprint and checkpoint, and persist. Shared by lead turns and build dispatches.
 */
function recordTurn(root, record, observed) {
  const signal = fingerprint(root, observed.task, observed.action);
  record.iteration += 1;
  record.stallTurns = signal.digest === record.lastFingerprint ? record.stallTurns + 1 : 0;
  record.lastFingerprint = signal.digest;
  record.checkpoint = checkpoint(observed.task, observed.action, signal.tree, record.iteration);
  saveRecord(root, record);
}

/** Read the canonical state after the run ended, remember its fingerprint and a checkpoint with `reason`, and persist. */
function recordStopCheckpoint(root, taskId, record, reason) {
  const stopped = readCanonical(root, taskId);
  const signal = fingerprint(root, stopped.task, stopped.action);
  record.lastFingerprint = signal.digest;
  record.checkpoint = checkpoint(stopped.task, stopped.action, signal.tree, record.iteration, reason);
  saveRecord(root, record);
  return stopped;
}

/** Record the run as stopped (the canonical task is not paused) and return the stop output. */
function stopRun({ root, taskId, record, onEvent }, reason) {
  record.status = LOOP_RUN_STATE.STOPPED;
  record.stopReason = reason;
  const stopped = recordStopCheckpoint(root, taskId, record, reason);
  onEvent({ type: LOOP_EVENT.LOOP_STOPPED, taskId, reason });
  return outputStop(record, stopped.action);
}

/** Pause the run and, when the task is still active and runnable, the canonical task; return the stop output. */
function pauseRun({ root, taskId, record }, reason) {
  const fresh = readCanonical(root, taskId);
  record.status = LOOP_RUN_STATE.PAUSED;
  record.stopReason = reason;
  if (fresh.task.status === TASK_STATUS.ACTIVE && classifyAction(fresh.action) === NEXT_ACTION.RUN_PHASE) {
    envelope(root, "state.mjs", [
      "task", "status", taskId, "--status", TASK_STATUS.PAUSED, "--mode", TRANSITION_MODE.AUDITED, "--reason", reason, "--source", `loop run ${record.runId}`,
    ]);
    record.pausedByLoop = true;
  }
  const stopped = recordStopCheckpoint(root, taskId, record, reason);
  return outputStop(record, stopped.action);
}

/**
 * Pure decision after a turn outcome: continue, stop, or pause (with the reason).
 * `stopState` is `{ stopping, cancelled }` as observed when the turn ended.
 */
export function decideNextStep({ outcome, record, limits, stopState }) {
  const stop = (reason) => ({ step: LOOP_STEP.STOP, reason });
  const pause = (reason) => ({ step: LOOP_STEP.PAUSE, reason });
  switch (outcome.type) {
    case TURN_OUTCOME.BUILD_FAILED:
      return stopState.stopping ? stop("daemon shutdown interrupted build dispatch") : pause(`build dispatch failure: ${outcome.error.message}`);
    case TURN_OUTCOME.CONTEXT_FAILED:
      // A terminal Ctrl-C also kills the context.mjs child: that is a shutdown, not a broken packet.
      // No driver has started for this turn, so it is safe to resume after repairing context.
      return stopState.stopping ? stop("daemon shutdown interrupted context generation") : pause(CONTEXT_FAILED_REASON);
    case TURN_OUTCOME.AGENT_FAILED:
      if (classifyAction(outcome.current.action) === NEXT_ACTION.AWAIT_USER) return { step: LOOP_STEP.CONTINUE };
      if (stopState.stopping) return stop(stopState.cancelled ? "daemon cancelled the in-flight turn" : "daemon shutdown interrupted the turn");
      return pause(`agent transport failure: ${outcome.error.message}`);
    case TURN_OUTCOME.APPROVALS_CHANGED:
      return pause(APPROVALS_CHANGED_REASON);
    default:
      // The loop top records `stopped` (or the reached stop) instead of a stall pause.
      if (stopState.stopping) return { step: LOOP_STEP.CONTINUE };
      if (classifyAction(outcome.current.action) === NEXT_ACTION.RUN_PHASE && record.stallTurns >= limits.maxStallTurns) {
        return pause(`${record.stallTurns} consecutive turns without observable progress`);
      }
      return { step: LOOP_STEP.CONTINUE };
  }
}

/** True when the plan still has an item the build dispatcher can start. */
function hasOpenBuildItems(task) {
  return task.phase === PHASE.BUILD && task.tasks.some((item) => item.status === ITEM_STATUS.TODO || item.status === ITEM_STATUS.IN_PROGRESS);
}

/**
 * Dispatch the build batch and fold the result into the record. Returns a turn outcome. The dispatcher reports the
 * usage of every finished worker turn through `onUsage` as it happens, whatever the job's outcome, so the usage of
 * rejected, blocked or failed jobs reaches the record too; it is persisted by recordTurn on success and by the
 * pause/stop that handles a BUILD_FAILED outcome.
 */
async function runBuildDispatch(ctx, current, dispatchBuild) {
  const { root, taskId, record } = ctx;
  const onUsage = (usage) => { record.usage = addUsage(runUsage(record), usage); };
  try {
    await dispatchBuild({ root, taskId, task: current.task, action: current.action, record, onUsage });
  } catch (error) {
    return { type: TURN_OUTCOME.BUILD_FAILED, error };
  }
  const refreshed = readCanonical(root, taskId);
  recordTurn(root, record, refreshed);
  return { type: TURN_OUTCOME.COMPLETED, current: refreshed };
}

/** The lead prompt for the current action: the context packet, or null when it could not be generated. */
function readContextPrompt(root, taskId, action) {
  try {
    const itemArgs = action.itemId ? ["--item", action.itemId] : [];
    const packet = JSON.parse(cli(root, "context.mjs", [taskId, "--phase", action.phase, ...itemArgs, "--format", "json"]));
    if (typeof packet?.content !== "string" || !packet.content.trim()) throw new Error("Context packet was empty or invalid");
    return packet.content;
  } catch {
    // Do not persist arbitrary subprocess output or malformed context in the stop reason.
    return null;
  }
}

/** Prefix the prompt with the reviewer feedback the lead has not yet consumed. */
function withFeedback(prompt, task) {
  const feedback = pendingFeedback(task);
  if (!feedback.length) return prompt;
  return `${FEEDBACK_PROMPT_HEADER}\n${feedback.map((text) => `- ${text}`).join("\n")}\n\n${prompt}`;
}

/** Live-log context: every event of a lead turn names its actor, phase, and item. */
function leadEventEmitter(taskId, action, onEvent) {
  const itemContext = typeof action.itemId === "string" && action.itemId ? { itemId: action.itemId } : {};
  const turnContext = { taskId, actor: LOOP_ROLE.LEAD, phase: action.phase, ...itemContext };
  return (event) => onEvent(event && typeof event === "object" && !Array.isArray(event) ? { ...turnContext, ...event } : event);
}

/** Run the agent driver for one lead turn, recording the session id it ran under and the turn's usage; throws when no session id was captured. */
async function driveLeadTurn(ctx, { driver, prompt, limits, cancelSignal, env, leadEvent }) {
  const { root, taskId, record, now } = ctx;
  let observedId = record.sessionId;
  let lastCheckpointAt = null;
  const adoptSession = (id) => {
    observedId = id;
    record.sessionId = id;
    saveRecord(root, record);
  };
  const result = await driver({
    agent: record.agent,
    root,
    sessionId: record.sessionId ?? undefined,
    prompt: `${prompt}${LEAD_PROMPT_SUFFIX}`,
    timeoutMs: limits.turnTimeoutMs,
    ...(cancelSignal ? { signal: cancelSignal } : {}),
    ...(env ? { env } : {}),
    onSessionId: (id) => {
      if (typeof id !== "string" || !id) throw new Error("Invalid agent session id");
      adoptSession(id);
    },
    onEvent: (event) => {
      leadEvent(event);
      if (event?.type === LOOP_EVENT.LIFECYCLE_COMMAND && (lastCheckpointAt === null || now() - lastCheckpointAt >= LEAD_CHECKPOINT_DEBOUNCE_MS)) {
        lastCheckpointAt = now();
        const observed = readCanonical(root, taskId);
        const signal = fingerprint(root, observed.task, observed.action);
        record.checkpoint = checkpoint(observed.task, observed.action, signal.tree, record.iteration);
        saveRecord(root, record);
      }
    },
  });
  if (!observedId && result?.sessionId) adoptSession(result.sessionId);
  accumulateUsage(record, result?.usage, LEAD_TURN_COUNT);
  saveRecord(root, record);
  if (!observedId) throw new Error("Agent turn ended without a resumable session id");
}

/** Perform one lead turn (context, agent, refresh, bookkeeping). Returns a turn outcome; never pauses or stops itself. */
async function runLeadTurn(ctx, current, { driver, limits, cancelSignal, env }) {
  const { root, taskId, record, onEvent } = ctx;
  const contextPrompt = readContextPrompt(root, taskId, current.action);
  if (contextPrompt === null) return { type: TURN_OUTCOME.CONTEXT_FAILED };
  const prompt = withFeedback(contextPrompt, current.task);
  const beforeApprovals = approvalCount(current.task);
  const leadEvent = leadEventEmitter(taskId, current.action, onEvent);
  leadEvent({ type: LOOP_EVENT.TURN_START, iteration: record.iteration, agent: record.agent });
  try {
    await driveLeadTurn(ctx, { driver, prompt, limits, cancelSignal, env, leadEvent });
  } catch (error) {
    return { type: TURN_OUTCOME.AGENT_FAILED, error, current: readCanonical(root, taskId) };
  }
  leadEvent({ type: LOOP_EVENT.TURN_END, iteration: record.iteration });
  const refreshed = readCanonical(root, taskId);
  if (approvalCount(refreshed.task) !== beforeApprovals) return { type: TURN_OUTCOME.APPROVALS_CHANGED };
  recordTurn(root, record, refreshed);
  return { type: TURN_OUTCOME.COMPLETED, current: refreshed };
}

/** Validate the mode, then load or create the loop record. Returns `{ record, limits }`. */
function openRunRecord({ root, taskId, agent, mode, limitInput, preflight, onEvent }) {
  let record = readLoopRecord(root, taskId);
  if (mode === LOOP_RUN_MODE.RUN) {
    if (record) throw new Error(`Loop record already exists for ${taskId}; use resume`);
    if (!isLoopProvider(agent)) throw new Error(`--agent must be ${LOOP_PROVIDER_LIST}`);
  } else if (mode === LOOP_RUN_MODE.RESUME) {
    if (!record) throw new Error(`No loop record for ${taskId}; use run`);
    if ([LOOP_RUN_STATE.COMPLETE, LOOP_RUN_STATE.TERMINAL].includes(record.status)) throw new Error(`Cannot resume ${record.status} loop`);
    if (agent && agent !== record.agent) throw new Error("Resume must use the recorded agent");
    if (record.status === LOOP_RUN_STATE.RUNNING && !record.sessionId) {
      throw new Error("Interrupted run has no captured session id; inspect canonical task state before starting a new run");
    }
  } else throw new Error(`Invalid loop mode: ${mode}`);
  const limits = validateLimits({ ...(record?.limits ?? {}), ...(limitInput ?? {}) });
  if (preflight) checkAgent(record?.agent ?? agent, root);
  if (!record) {
    record = {
      schemaVersion: 1, taskId, runId: randomUUID(), agent, status: LOOP_RUN_STATE.RUNNING, sessionId: null, iteration: 0, stallTurns: 0,
      limits, lastFingerprint: null, checkpoint: null, stopReason: null, pausedByLoop: false, usage: emptyTurnsUsage(), updatedAt: iso(),
    };
  } else {
    const prior = { iteration: record.iteration, status: record.status, stopReason: record.stopReason, limits: record.limits };
    record.limits = limits;
    record.stallTurns = 0;
    onEvent({ type: LOOP_EVENT.RESUME, prior });
  }
  return { record, limits };
}

/**
 * The task lease: shared with the supervisor that drives this run (activity flips waiting -> turn -> waiting),
 * or acquired here for a manual `loop.mjs run|resume` (activity turn). While activity is "turn",
 * `state.mjs gate approve` refuses to approve.
 */
function acquireRunLease(root, taskId, record, onEvent) {
  const shared = heldTaskLease(root, taskId);
  const lease = shared ?? acquireTaskLease(root, taskId, {
    activity: HOLDER_ACTIVITY.TURN, label: "loop runner", purpose: `loop run ${record.runId}`, onWarning: onEvent,
  });
  if (shared) {
    try {
      shared.setActivity(HOLDER_ACTIVITY.TURN);
    } catch (error) {
      try { shared.setActivity(HOLDER_ACTIVITY.WAITING); } catch { /* the next heartbeat writes the requested activity */ }
      throw error;
    }
  }
  return { lease, shared };
}

/** Give the lease back: release one acquired here, or return a shared one to "waiting". */
function releaseRunLease({ lease, shared }, onEvent) {
  if (!shared) {
    lease.release();
    return;
  }
  // Back to "waiting" so a human can approve the gate this run stopped at.
  // If the write fails (guard timeout), the requested activity is kept and
  // written by the next heartbeat; a lost lease is reported by the
  // supervisor's next assertOwned.
  try {
    shared.setActivity(HOLDER_ACTIVITY.WAITING);
  } catch (error) {
    onEvent({ type: LOOP_EVENT.DIAGNOSTIC, message: `Task lease not yet returned to waiting (retried by the next heartbeat): ${error.message}` });
  }
}

/** Refuse to run when the supervisor's recorded view of the task no longer matches the canonical task. */
function assertPrecondition(precondition, taskId, current) {
  const expectedHash = digestJson(current.task);
  const evidenceHash = digestJson(current.task.evidence);
  const changed = precondition.taskId !== taskId
    || precondition.phase !== current.task.phase
    || precondition.taskHash !== expectedHash
    || precondition.evidenceHash !== evidenceHash
    || precondition.evidenceCount !== current.task.evidence.length
    || current.task.status !== TASK_STATUS.ACTIVE
    || current.action.classification !== NEXT_ACTION.RUN_PHASE;
  if (changed) throw new Error("Supervisor precondition changed before acquiring loop lease");
}

/** On resume, re-activate a task this loop paused; returns the canonical state to continue from. */
function reconcileResume(root, taskId, mode, record, current) {
  if (mode === LOOP_RUN_MODE.RESUME && current.task.status === TASK_STATUS.PAUSED) {
    if (!record.pausedByLoop || current.task.handoff) throw new Error("Task was paused outside this loop; explicit user handling is required");
    const reread = readCanonical(root, taskId);
    if (reread.task.status !== TASK_STATUS.PAUSED) throw new Error("Task state changed during resume");
    envelope(root, "state.mjs", ["task", "status", taskId, "--status", TASK_STATUS.ACTIVE]);
    record.pausedByLoop = false;
    return readCanonical(root, taskId);
  }
  if (mode === LOOP_RUN_MODE.RESUME && record.pausedByLoop && current.task.status === TASK_STATUS.ACTIVE) {
    // A human (CLI or dashboard) already re-activated the task: the loop no
    // longer owns that pause, so a later human pause must not be auto-undone.
    record.pausedByLoop = false;
  }
  return current;
}

/** Take the opening fingerprint and checkpoint of the run and persist the record as running. */
function recordRunStart({ root, mode, record, current, onEvent }) {
  const initial = fingerprint(root, current.task, current.action);
  if (mode === LOOP_RUN_MODE.RESUME && record.lastFingerprint && record.lastFingerprint !== initial.digest) {
    onEvent({
      type: LOOP_EVENT.CONTEXT_CHANGED,
      message: "Canonical task context changed since the last checkpoint; continuing from fresh nextAction",
      previousCheckpointAt: record.checkpoint?.capturedAt ?? null,
    });
  }
  record.lastFingerprint = initial.digest;
  record.checkpoint = checkpoint(current.task, current.action, initial.tree, record.iteration);
  record.status = LOOP_RUN_STATE.RUNNING;
  record.stopReason = null;
  saveRecord(root, record);
}

/** Record a non-runnable action (gate, blocked, complete, terminal) as the run's end state and return the stop output. */
function endAtAction({ root, taskId, record }, current, kind) {
  record.status = kind === NEXT_ACTION.AWAIT_USER ? LOOP_RUN_STATE.GATE : kind;
  record.stopReason = current.action.reason ?? kind;
  saveRecord(root, record);
  const gateView = kind === NEXT_ACTION.AWAIT_USER ? cli(root, "gate-view.mjs", [taskId]).trim() : undefined;
  return outputStop(record, current.action, gateView);
}

/**
 * `signal` requests a graceful stop at the next turn boundary; `cancelSignal`
 * additionally cancels the in-flight agent turn. Either way the run ends as
 * `stopped` (the canonical task is NOT paused) and a later resume continues
 * from fresh canonical nextAction. A failure observed while stopping is a
 * shutdown side effect (a terminal Ctrl-C also reaches the agent child), not a
 * transport failure, so it never pauses the task.
 */
export async function runLoop({
  root: rootInput,
  taskId,
  agent,
  mode = LOOP_RUN_MODE.RUN,
  limits: limitInput,
  driver,
  dispatchBuild,
  onEvent = () => {},
  preflight = false,
  precondition,
  signal: stopSignal,
  cancelSignal,
  env,
  now = Date.now,
}) {
  const stopState = () => ({ stopping: Boolean(stopSignal?.aborted || cancelSignal?.aborted), cancelled: Boolean(cancelSignal?.aborted) });
  const root = validateRoot(rootInput);
  const { record, limits } = openRunRecord({ root, taskId, agent, mode, limitInput, preflight, onEvent });
  const ctx = { root, taskId, record, onEvent, now };
  const held = acquireRunLease(root, taskId, record, onEvent);
  try {
    let current = readCanonical(root, taskId);
    if (precondition) assertPrecondition(precondition, taskId, current);
    current = reconcileResume(root, taskId, mode, record, current);
    recordRunStart({ root, mode, record, current, onEvent });
    // maxTurns bounds one runLoop invocation (a supervised run), not the task's
    // lifetime: record.iteration stays a cumulative observability counter, so a
    // long multi-gate task is not permanently re-paused on every resume.
    let runTurns = 0;
    for (;;) {
      held.lease.assertOwned();
      const kind = classifyAction(current.action);
      if (kind !== NEXT_ACTION.RUN_PHASE) return endAtAction(ctx, current, kind);
      if (stopState().stopping) return stopRun(ctx, stopState().cancelled ? "daemon cancelled the run" : "daemon shutdown");
      if (runTurns >= limits.maxTurns) return pauseRun(ctx, TURN_LIMIT_REASON);
      if (tokenBudgetReached(record, limits)) return pauseRun(ctx, TOKEN_BUDGET_REASON);
      const outcome = dispatchBuild && hasOpenBuildItems(current.task)
        ? await runBuildDispatch(ctx, current, dispatchBuild)
        : await runLeadTurn(ctx, current, { driver, limits, cancelSignal, env });
      if (outcome.type === TURN_OUTCOME.COMPLETED) runTurns += 1;
      if (outcome.current) current = outcome.current;
      const decision = decideNextStep({ outcome, record, limits, stopState: stopState() });
      if (decision.step === LOOP_STEP.STOP) return stopRun(ctx, decision.reason);
      if (decision.step === LOOP_STEP.PAUSE) return pauseRun(ctx, decision.reason);
    }
  } finally {
    releaseRunLease(held, onEvent);
  }
}


export function loopStatus(rootInput, taskId) {
  const root = validateRoot(rootInput);
  const record = readLoopRecord(root, taskId);
  const current = readCanonical(root, taskId);
  const entry = readTaskLease(root, taskId);
  const lease = { state: entry.state, path: entry.path, holder: entry.holder, reason: entry.reason, ...explainHolder(entry) };
  return { record, liveLease: entry.state === LEASE_STATE.CORRUPT ? null : readLiveLease(root, taskId), lease, nextAction: current.action };
}
