/**
 * Local loop runtime: record management, checkpointing, turn orchestration,
 * and pause/resume handling for a single lead.
 */
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { acquireTaskLease, heldTaskLease, readLiveLease, readTaskLease } from "./loop-lease.mjs";
import { resolveTaskRuntimeRead, taskRuntimePath } from "./task-runtime.mjs";
import { migrateTaskRuntime } from "./task-runtime-migrate.mjs";
import { explainHolder } from "./loop-holder.mjs";
import { isLoopProvider, LOOP_PROVIDER_LIST } from "./loop-drivers.mjs";
import { isLoopOperationalPath } from "./loop-git.mjs";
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
const hash = (value) => createHash("sha256").update(value).digest("hex");
const iso = () => new Date().toISOString();
const bounded = (value, name, max) => { const n = Number(value); if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error(`${name} must be an integer from 1 to ${max}`); return n; };

export function validateLimits(input = {}) {
  return {
    maxTurns: bounded(input.maxTurns ?? DEFAULT_LIMITS.maxTurns, "maxTurns", LOOP_LIMIT_BOUNDS.maxTurns),
    turnTimeoutMs: bounded(input.turnTimeoutMs ?? DEFAULT_LIMITS.turnTimeoutMs, "turnTimeoutMs", LOOP_LIMIT_BOUNDS.turnTimeoutMs),
    maxStallTurns: bounded(input.maxStallTurns ?? DEFAULT_LIMITS.maxStallTurns, "maxStallTurns", LOOP_LIMIT_BOUNDS.maxStallTurns)
  };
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
/** Read location: the runtime record, else the pre-runtime `.agents/data/loop/<task>.json`. */
export const loopRecordReadPath = (root, taskId) => resolveTaskRuntimeRead(root, taskId, "run.json");

function validateRecord(value, taskId) {
  if (!value || value.schemaVersion !== 1 || value.taskId !== taskId || typeof value.runId !== "string" || !value.runId || !isLoopProvider(value.agent) || !states.has(value.status) || !Number.isSafeInteger(value.iteration) || value.iteration < 0 || !Number.isSafeInteger(value.stallTurns) || value.stallTurns < 0 || (value.sessionId !== null && (typeof value.sessionId !== "string" || !value.sessionId)) || !value.limits || !value.updatedAt || Number.isNaN(Date.parse(value.updatedAt))) throw new Error(`Corrupt loop run record for ${taskId}`);
  if (typeof value.pausedByLoop !== "boolean" || (value.stopReason !== null && typeof value.stopReason !== "string") || (value.checkpoint !== null && (typeof value.checkpoint !== "object" || Array.isArray(value.checkpoint))) || (value.status === LOOP_RUN_STATE.PAUSED && !value.stopReason)) throw new Error(`Corrupt loop run record for ${taskId}`);
  validateLimits(value.limits);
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
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  let fd;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(temporary, path);
    const dir = openSync(dirname(path), "r"); try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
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
      files.push([name, status, hash(readFileSync(path))]);
    } catch (error) {
      if (error?.code === "ENOENT") files.push([name, status, "deleted"]);
      else return { kind: "unknown", reason: "changed file unreadable" };
    }
  }
  return { kind: "known", digest: hash(JSON.stringify(files.sort((a, b) => a[0].localeCompare(b[0])))) };
}

export function fingerprint(root, task, action) {
  const artifacts = {};
  for (const [key, relative] of Object.entries(task.artifacts ?? {})) {
    const path = safeArtifact(root, relative);
    if (!path) { artifacts[key] = "unknown"; continue; }
    try { const stat = statSync(path); artifacts[key] = stat.size > 1024 * 1024 ? "unknown" : hash(readFileSync(path)); }
    catch (error) { artifacts[key] = error?.code === "ENOENT" ? "missing" : "unknown"; }
  }
  const projection = { phase: task.phase, status: task.status, gate: task.gate, decisions: task.decisions, items: task.tasks, evidence: task.evidence, artifacts, action: { classification: action.classification, itemId: action.itemId, reason: action.reason } };
  const tree = worktreeSignal(root);
  return { digest: hash(JSON.stringify({ projection, tree: tree.kind === "known" ? tree.digest : null })), tree };
}

function checkpoint(task, action, signal, iteration, reason = null) {
  return { goal: task.title.slice(0, 500), state: `${task.phase}/${task.status}/${task.gate}`, completed: task.tasks.filter((item) => item.status === ITEM_STATUS.DONE).map((item) => item.id).slice(0, 30), observations: [`iteration ${iteration}`, `next: ${action.classification}`, `working tree: ${signal.kind}`], hypothesis: null, blockers: reason ? [reason.slice(0, 500)] : [], files: Object.values(task.artifacts ?? {}).slice(0, 10), links: [], nextAction: { classification: action.classification, phase: action.phase, gate: action.gate, itemId: action.itemId, reason: action.reason }, capturedAt: iso() };
}
export const classifyAction = (action) => {
  if (!NEXT_ACTIONS.includes(action?.classification)) throw new Error(`Unknown nextAction classification: ${action?.classification}`);
  return action.classification;
};

function approvalCount(task) { return task.evidence.filter((item) => item.kind === EVIDENCE_KIND.APPROVAL && item.result === EVIDENCE_RESULT.PASS).length; }
function pendingFeedback(task) {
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
}
function outputStop(record, action, gateView) { return { taskId: record.taskId, runId: record.runId, status: record.status, iteration: record.iteration, sessionId: record.sessionId, stopReason: record.stopReason, nextAction: action, ...(gateView ? { gateView } : {}) }; }

/**
 * `signal` requests a graceful stop at the next turn boundary; `cancelSignal`
 * additionally cancels the in-flight agent turn. Either way the run ends as
 * `stopped` (the canonical task is NOT paused) and a later resume continues
 * from fresh canonical nextAction. A failure observed while stopping is a
 * shutdown side effect (a terminal Ctrl-C also reaches the agent child), not a
 * transport failure, so it never pauses the task.
 */
export async function runLoop({ root: rootInput, taskId, agent, mode = LOOP_RUN_MODE.RUN, limits: limitInput, driver, dispatchBuild, onEvent = () => {}, preflight = false, precondition, signal: stopSignal, cancelSignal, env }) {
  const stopping = () => Boolean(stopSignal?.aborted || cancelSignal?.aborted);
  const root = validateRoot(rootInput);
  // --- Validate mode and load/create the loop record -------------------------
  let record = readLoopRecord(root, taskId);
  if (mode === LOOP_RUN_MODE.RUN) {
    if (record) throw new Error(`Loop record already exists for ${taskId}; use resume`);
    if (!isLoopProvider(agent)) throw new Error(`--agent must be ${LOOP_PROVIDER_LIST}`);
  } else if (mode === LOOP_RUN_MODE.RESUME) {
    if (!record) throw new Error(`No loop record for ${taskId}; use run`);
    if ([LOOP_RUN_STATE.COMPLETE, LOOP_RUN_STATE.TERMINAL].includes(record.status)) throw new Error(`Cannot resume ${record.status} loop`);
    if (agent && agent !== record.agent) throw new Error("Resume must use the recorded agent");
    if (record.status === LOOP_RUN_STATE.RUNNING && !record.sessionId) throw new Error("Interrupted run has no captured session id; inspect canonical task state before starting a new run");
  } else throw new Error(`Invalid loop mode: ${mode}`);
  const limits = validateLimits({ ...(record?.limits ?? {}), ...(limitInput ?? {}) });
  if (preflight) checkAgent(record?.agent ?? agent, root);
  if (!record) record = { schemaVersion: 1, taskId, runId: randomUUID(), agent, status: LOOP_RUN_STATE.RUNNING, sessionId: null, iteration: 0, stallTurns: 0, limits, lastFingerprint: null, checkpoint: null, stopReason: null, pausedByLoop: false, updatedAt: iso() };
  else { const prior = { iteration: record.iteration, status: record.status, stopReason: record.stopReason, limits: record.limits }; record.limits = limits; record.stallTurns = 0; onEvent({ type: LOOP_EVENT.RESUME, prior }); }
  // The task lease: shared with the supervisor that drives this run (activity
  // flips waiting -> turn -> waiting), or acquired here for a manual
  // `loop.mjs run|resume` (activity turn). While activity is "turn",
  // `state.mjs gate approve` refuses to approve.
  const shared = heldTaskLease(root, taskId);
  const lease = shared ?? acquireTaskLease(root, taskId, { activity: HOLDER_ACTIVITY.TURN, label: "loop runner", purpose: `loop run ${record.runId}`, onWarning: onEvent });
  if (shared) {
    try { shared.setActivity(HOLDER_ACTIVITY.TURN); }
    catch (error) { try { shared.setActivity(HOLDER_ACTIVITY.WAITING); } catch { /* the next heartbeat writes the requested activity */ } throw error; }
  }
  try {
    let current = readCanonical(root, taskId);
    if (precondition) {
      const expectedHash = hash(JSON.stringify(current.task));
      const evidenceHash = hash(JSON.stringify(current.task.evidence));
      if (precondition.taskId !== taskId || precondition.phase !== current.task.phase || precondition.taskHash !== expectedHash || precondition.evidenceHash !== evidenceHash || precondition.evidenceCount !== current.task.evidence.length || current.task.status !== TASK_STATUS.ACTIVE || current.action.classification !== NEXT_ACTION.RUN_PHASE) throw new Error("Supervisor precondition changed before acquiring loop lease");
    }
    if (mode === LOOP_RUN_MODE.RESUME && current.task.status === TASK_STATUS.PAUSED) {
      if (!record.pausedByLoop || current.task.handoff) throw new Error("Task was paused outside this loop; explicit user handling is required");
      current = readCanonical(root, taskId);
      if (current.task.status !== TASK_STATUS.PAUSED) throw new Error("Task state changed during resume");
      envelope(root, "state.mjs", ["task", "status", taskId, "--status", TASK_STATUS.ACTIVE]);
      record.pausedByLoop = false;
      current = readCanonical(root, taskId);
    } else if (mode === LOOP_RUN_MODE.RESUME && record.pausedByLoop && current.task.status === TASK_STATUS.ACTIVE) {
      // A human (CLI or dashboard) already re-activated the task: the loop no
      // longer owns that pause, so a later human pause must not be auto-undone.
      record.pausedByLoop = false;
    }
    const initial = fingerprint(root, current.task, current.action);
    if (mode === LOOP_RUN_MODE.RESUME && record.lastFingerprint && record.lastFingerprint !== initial.digest) onEvent({ type: LOOP_EVENT.CONTEXT_CHANGED, message: "Canonical task context changed since the last checkpoint; continuing from fresh nextAction", previousCheckpointAt: record.checkpoint?.capturedAt ?? null });
    record.lastFingerprint = initial.digest;
    record.checkpoint = checkpoint(current.task, current.action, initial.tree, record.iteration);
    record.status = LOOP_RUN_STATE.RUNNING; record.stopReason = null; record.updatedAt = iso(); writeLoopRecord(root, record);
    // --- Main turn loop --------------------------------------------------------
    // maxTurns bounds one runLoop invocation (a supervised run), not the task's
    // lifetime: record.iteration stays a cumulative observability counter, so a
    // long multi-gate task is not permanently re-paused on every resume.
    let runTurns = 0;
  for (;;) {
      lease.assertOwned();
      const kind = classifyAction(current.action);
      if (kind !== NEXT_ACTION.RUN_PHASE) {
        record.status = kind === NEXT_ACTION.AWAIT_USER ? LOOP_RUN_STATE.GATE : kind;
        record.stopReason = current.action.reason ?? kind;
        record.updatedAt = iso(); writeLoopRecord(root, record);
        const gateView = kind === NEXT_ACTION.AWAIT_USER ? cli(root, "gate-view.mjs", [taskId]).trim() : undefined;
        return outputStop(record, current.action, gateView);
      }
      if (stopping()) return stop(cancelSignal?.aborted ? "daemon cancelled the run" : "daemon shutdown");
      if (runTurns >= limits.maxTurns) return pause("turn limit reached");
      if (dispatchBuild && current.task.phase === PHASE.BUILD && current.task.tasks.some((item) => item.status === ITEM_STATUS.TODO || item.status === ITEM_STATUS.IN_PROGRESS)) {
        try {
          await dispatchBuild({ root, taskId, task: current.task, action: current.action, record });
        } catch (error) {
          if (stopping()) return stop("daemon shutdown interrupted build dispatch");
          return pause(`build dispatch failure: ${error.message}`);
        }
        const refreshed = readCanonical(root, taskId);
        const signal = fingerprint(root, refreshed.task, refreshed.action);
        record.iteration += 1; runTurns += 1;
        record.stallTurns = signal.digest === record.lastFingerprint ? record.stallTurns + 1 : 0;
        record.lastFingerprint = signal.digest;
        record.checkpoint = checkpoint(refreshed.task, refreshed.action, signal.tree, record.iteration);
        record.updatedAt = iso(); writeLoopRecord(root, record);
        current = refreshed;
        if (stopping()) continue; // the loop top records `stopped` (or the reached stop) instead of a stall pause
        if (classifyAction(current.action) === NEXT_ACTION.RUN_PHASE && record.stallTurns >= limits.maxStallTurns) return pause(`${record.stallTurns} consecutive turns without observable progress`);
        continue;
      }
      let prompt;
      try {
        const packet = JSON.parse(cli(root, "context.mjs", [taskId, "--phase", current.action.phase, ...(current.action.itemId ? ["--item", current.action.itemId] : []), "--format", "json"]));
        if (typeof packet?.content !== "string" || !packet.content.trim()) throw new Error("Context packet was empty or invalid");
        prompt = packet.content;
      } catch {
        // A terminal Ctrl-C also kills the context.mjs child: that is a shutdown, not a broken packet.
        if (stopping()) return stop("daemon shutdown interrupted context generation");
        // No driver has started for this turn, so it is safe to resume after repairing context.
        // Do not persist arbitrary subprocess output or malformed context in the stop reason.
        return pause("context packet generation or validation failed; inspect context.mjs and resume after repair");
      }
      const feedback = pendingFeedback(current.task);
      if (feedback.length) {
        prompt = `Human feedback (revise the current review artifact accordingly, then re-present the gate):\n${feedback.map((text) => `- ${text}`).join("\n")}\n\n${prompt}`;
      }
      const beforeApprovals = approvalCount(current.task);
      // Live-log context: every event of this lead turn names its actor, phase, and item.
      const turnContext = { taskId, actor: LOOP_ROLE.LEAD, phase: current.action.phase, ...(typeof current.action.itemId === "string" && current.action.itemId ? { itemId: current.action.itemId } : {}) };
      const leadEvent = (event) => onEvent(event && typeof event === "object" && !Array.isArray(event) ? { ...turnContext, ...event } : event);
      leadEvent({ type: LOOP_EVENT.TURN_START, iteration: record.iteration, agent: record.agent });
      let observedId = record.sessionId;
      try {
        const result = await driver({ agent: record.agent, root, sessionId: record.sessionId ?? undefined, prompt: `${prompt}\n\nLoop supervisor: complete the current authorized phase or item. Use canonical lifecycle commands for evidence and gates. Never approve a human gate. Stop at a gate and report progress.`, timeoutMs: limits.turnTimeoutMs, ...(cancelSignal ? { signal: cancelSignal } : {}), ...(env ? { env } : {}), onSessionId: (id) => { if (typeof id !== "string" || !id) throw new Error("Invalid agent session id"); observedId = id; record.sessionId = id; record.updatedAt = iso(); writeLoopRecord(root, record); }, onEvent: (event) => { leadEvent(event); if (event?.type === "lifecycle_command") { const observed = readCanonical(root, taskId); const signal = fingerprint(root, observed.task, observed.action); record.checkpoint = checkpoint(observed.task, observed.action, signal.tree, record.iteration); record.updatedAt = iso(); writeLoopRecord(root, record); } } });
        if (!observedId && result?.sessionId) { observedId = result.sessionId; record.sessionId = observedId; record.updatedAt = iso(); writeLoopRecord(root, record); }
        if (!observedId) throw new Error("Agent turn ended without a resumable session id");
      } catch (error) {
        current = readCanonical(root, taskId);
        if (classifyAction(current.action) === NEXT_ACTION.AWAIT_USER) continue;
        if (stopping()) return stop(cancelSignal?.aborted ? "daemon cancelled the in-flight turn" : "daemon shutdown interrupted the turn");
        return pause(`agent transport failure: ${error.message}`);
      }
      leadEvent({ type: LOOP_EVENT.TURN_END, iteration: record.iteration });
      const refreshed = readCanonical(root, taskId);
      if (approvalCount(refreshed.task) !== beforeApprovals) return pause("Approval evidence changed during an agent turn");
      const signal = fingerprint(root, refreshed.task, refreshed.action);
      record.iteration += 1; runTurns += 1;
      record.stallTurns = signal.digest === record.lastFingerprint ? record.stallTurns + 1 : 0;
      record.lastFingerprint = signal.digest;
      record.checkpoint = checkpoint(refreshed.task, refreshed.action, signal.tree, record.iteration);
      record.updatedAt = iso(); writeLoopRecord(root, record);
      current = refreshed;
      if (stopping()) continue; // the loop top records `stopped` (or the reached stop) instead of a stall pause
      if (classifyAction(current.action) === NEXT_ACTION.RUN_PHASE && record.stallTurns >= limits.maxStallTurns) return pause(`${record.stallTurns} consecutive turns without observable progress`);
    }
    function stop(reason) {
      const stopped = readCanonical(root, taskId);
      const signal = fingerprint(root, stopped.task, stopped.action);
      record.status = LOOP_RUN_STATE.STOPPED; record.stopReason = reason;
      record.lastFingerprint = signal.digest;
      record.checkpoint = checkpoint(stopped.task, stopped.action, signal.tree, record.iteration, reason);
      record.updatedAt = iso(); writeLoopRecord(root, record);
      onEvent({ type: LOOP_EVENT.LOOP_STOPPED, taskId, reason });
      return outputStop(record, stopped.action);
    }
    function pause(reason) {
      const fresh = readCanonical(root, taskId);
      record.status = LOOP_RUN_STATE.PAUSED; record.stopReason = reason;
      if (fresh.task.status === TASK_STATUS.ACTIVE && classifyAction(fresh.action) === NEXT_ACTION.RUN_PHASE) {
        envelope(root, "state.mjs", ["task", "status", taskId, "--status", TASK_STATUS.PAUSED, "--mode", TRANSITION_MODE.AUDITED, "--reason", reason, "--source", `loop run ${record.runId}`]);
        record.pausedByLoop = true;
      }
      const stopped = readCanonical(root, taskId);
      const signal = fingerprint(root, stopped.task, stopped.action);
      record.lastFingerprint = signal.digest;
      record.checkpoint = checkpoint(stopped.task, stopped.action, signal.tree, record.iteration, reason);
      record.updatedAt = iso(); writeLoopRecord(root, record);
      return outputStop(record, stopped.action);
    }
  } finally {
    if (!shared) lease.release();
    else {
      // Back to "waiting" so a human can approve the gate this run stopped at.
      // If the write fails (guard timeout), the requested activity is kept and
      // written by the next heartbeat; a lost lease is reported by the
      // supervisor's next assertOwned.
      try { shared.setActivity(HOLDER_ACTIVITY.WAITING); } catch (error) { onEvent({ type: LOOP_EVENT.DIAGNOSTIC, message: `Task lease not yet returned to waiting (retried by the next heartbeat): ${error.message}` }); }
    }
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
