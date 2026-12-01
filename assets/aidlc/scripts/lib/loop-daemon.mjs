import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireHolder, describeHolder, LEASE_TTL_MS, readHolder } from "./loop-holder.mjs";
import { validateRoot } from "./loop-runtime.mjs";
import { migrateAllTaskRuntime } from "./task-runtime-migrate.mjs";
import { git as runGit } from "./loop-local-git.mjs";
import { createDockerCli } from "./loop-local-docker.mjs";
import { resolveWorktreesRoot } from "./loop-env.mjs";
import { sweepLocalLeftovers } from "./loop-local-sweep.mjs";
import { HOLDER_KIND, LEASE_STATE, LOOP_EVENT, LOOP_MODE, LOOP_POLL_MS, LOOP_RESULT_STATUS, LOOP_RUN_STATE } from "./constants/index.mjs";

export const DAEMON_POLL_MIN = LOOP_POLL_MS.MIN;
export const DAEMON_POLL_MAX = LOOP_POLL_MS.MAX;
export const DEFAULT_DAEMON_POLL_MS = LOOP_POLL_MS.DEFAULT;

export function validateDaemonPollMs(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < DAEMON_POLL_MIN || n > DAEMON_POLL_MAX) throw new Error(`daemon pollMs must be an integer from ${DAEMON_POLL_MIN} to ${DAEMON_POLL_MAX}`);
  return n;
}

/** Path of the singleton daemon lock (one local daemon per project root). */
export const daemonLockPath = (root) => join(root, ".agents", "data", "loop", "daemon.lock");

/** Read the daemon lease: `null` when absent, otherwise `{ pid, startedAt,
 * alive, state, holder }` where `state` is live|stale|corrupt (see
 * `loop-holder.mjs`). `pid`/`startedAt` stay top-level for the web UI. */
export function readDaemonLock(root) {
  const entry = readHolder(daemonLockPath(root), { ttlMs: LEASE_TTL_MS });
  if (entry.state === LEASE_STATE.ABSENT) return null;
  if (entry.state === LEASE_STATE.CORRUPT) return { pid: null, startedAt: null, alive: false, state: LEASE_STATE.CORRUPT, holder: null };
  const { holder } = entry;
  return { pid: holder.pid, startedAt: holder.startedAt ?? null, alive: entry.state === LEASE_STATE.LIVE, state: entry.state, holder };
}

/** Acquire the singleton daemon lease (`loop/daemon.lock`, kind lease, scope
 * daemon, 60s TTL renewed every 15s). A stale holder (expired, or its pid is
 * gone on this host) or an old corrupt file is reclaimed under the holder
 * guard; a live owner or a recent corrupt file fails closed with the holder
 * details and the `leases` command. Returns a release function. */
export function acquireDaemonLock(root, { onWarning = () => {}, onLost } = {}) {
  const path = daemonLockPath(root);
  const handle = acquireHolder({
    path, kind: HOLDER_KIND.LEASE, scope: "daemon", purpose: "loop daemon (one per project root)", onWarning, onLost,
    busyMessage: (entry) => `Loop daemon already running (pid ${entry.holder.pid}): ${describeHolder(entry)}`,
  });
  return () => handle.release();
}

/** Sweep leftovers of dead runs once, before the first poll; a failing sweep is a diagnostic, never a start failure. */
function sweepLeftoversOnStart({ root, env, onEvent, sweep }) {
  if (typeof sweep !== "function") return;
  try {
    sweep({ root, env, onEvent });
  } catch (error) {
    onEvent({ type: LOOP_EVENT.DIAGNOSTIC, message: `Leftover sweep failed: ${error instanceof Error ? error.message : String(error)}` });
  }
}

/** Move pre-runtime per-task files under `runtime/` once at daemon start; one
 * diagnostic summarises the result, nothing when there was nothing to move. */
function migrateTaskRuntimeOnStart(root, onEvent) {
  let result;
  try { result = migrateAllTaskRuntime(root); }
  catch (error) { onEvent({ type: LOOP_EVENT.DIAGNOSTIC, message: `Task runtime migration failed: ${error.message}` }); return; }
  if (result.moved || result.skipped) onEvent({ type: LOOP_EVENT.DIAGNOSTIC, message: `Task runtime migration: moved ${result.moved} file(s) under .agents/data/tasks/<id>/runtime/, skipped ${result.skipped} (run loop-entry.mjs migrate-data --dry-run --json for details)` });
}

/** The default start-up sweep of a local authority: leftover worktrees, branches, snapshots and containers of dead runs. */
export function defaultLeftoverSweep({ root, env = process.env, onEvent }) {
  return sweepLocalLeftovers({ root, worktreesRoot: resolve(resolveWorktreesRoot({ env })), git: runGit, docker: createDockerCli(), onEvent });
}

export const DAEMON_BACKOFF_MAX_MS = 600000;

/** Exponential retry delay for a task whose turn keeps throwing: the poll
 * interval doubled per consecutive failure, capped at 10 minutes. */
export function backoffDelay(pollMs, failures) {
  if (failures < 1) return 0;
  return Math.min(pollMs * 2 ** Math.min(failures - 1, 30), DAEMON_BACKOFF_MAX_MS);
}

/**
 * Shared loop daemon (local and fleet): the same singleton lock, round-robin,
 * backoff, two-stage shutdown, and taskId-stamped events over a loop authority
 * from `loop-authority.mjs` (`listActionable` + `runTask`). The authority alone
 * decides which tasks are loop-owned and how one bounded run executes.
 */
export async function runLoopDaemon({
  root: rootInput,
  authority,
  pollMs = DEFAULT_DAEMON_POLL_MS,
  signal,
  cancelSignal,
  onEvent = () => {},
  now = Date.now,
  env = process.env,
  sweep
} = {}) {
  const root = validateRoot(rootInput);
  if (!authority || typeof authority.listActionable !== "function" || typeof authority.runTask !== "function") throw new Error("Loop daemon requires a loop authority");
  const poll = validateDaemonPollMs(pollMs);
  const lost = new AbortController();
  const releaseLock = acquireDaemonLock(root, { onWarning: onEvent, onLost: (reason) => { onEvent({ type: LOOP_EVENT.DAEMON_LEASE_LOST, message: `Daemon lease lost; stopping after the current turn: ${reason}` }); lost.abort(); } });
  try {
    onEvent({ type: LOOP_EVENT.DAEMON_START, authority: authority.mode ?? "unknown", pid: process.pid });
    migrateTaskRuntimeOnStart(root, onEvent);
    sweepLeftoversOnStart({ root, env, onEvent, sweep: sweep ?? (authority.mode === LOOP_MODE.LOCAL ? defaultLeftoverSweep : null) });
    return await daemonLoop({ poll, signal: signal ? AbortSignal.any([signal, lost.signal]) : lost.signal, cancelSignal, onEvent, now, listActionable: () => authority.listActionable(), turn: ({ taskId, signal: runSignal, cancelSignal: runCancel, onEvent: runEvent }) => authority.runTask({ taskId, signal: runSignal, cancelSignal: runCancel, onEvent: runEvent }) });
  } finally { releaseLock(); }
}

/** Run results that leave the task actionable without progress; retried with backoff like errors.
 * A paused run is included: a human-paused task is never listed as actionable, so this only slows down tasks that stayed active. */
const RETRY_STATUSES = new Set([LOOP_RUN_STATE.BLOCKED, LOOP_RESULT_STATUS.RECONCILE, LOOP_RUN_STATE.PAUSED]);

/** Poll/run loop over an authority's `listActionable` and `turn`. Exported for tests (inject `now`). */
export async function daemonLoop({ poll, signal, cancelSignal, onEvent, now = Date.now, turn, listActionable }) {
  const backoff = new Map();
  let lastPollKey = null; // null forces the next successful poll to be emitted
  for (;;) {
    if (signal?.aborted) return { status: LOOP_RUN_STATE.STOPPED };
    let actionable;
    try { actionable = await listActionable(); }
    catch (error) {
      lastPollKey = null;
      // An unreachable authority (e.g. the fleet service) must not stop the daemon.
      onEvent({ type: LOOP_EVENT.DAEMON_POLL_ERROR, message: error instanceof Error ? error.message : String(error) });
      try { await sleep(poll, undefined, { signal }); } catch (sleepError) { if (sleepError?.name === "AbortError") return { status: LOOP_RUN_STATE.STOPPED }; throw sleepError; }
      continue;
    }
    // Forget backoff for tasks that are no longer actionable (e.g. a human
    // paused or approved them), so they start fresh when they come back.
    for (const id of [...backoff.keys()]) if (!actionable.some((task) => task.id === id)) backoff.delete(id);
    // Emit a poll only when it carries news: the first poll, the first poll
    // after a poll error (that clears the dashboard's poll error), or a change
    // in the actionable or backing-off sets (that clears stale turn errors).
    const pollKey = JSON.stringify([actionable.map((task) => task.id).sort(), [...backoff.keys()].sort()]);
    if (pollKey !== lastPollKey) {
      onEvent({ type: LOOP_EVENT.DAEMON_POLL, actionable: actionable.map((task) => task.id), ...(backoff.size ? { backingOff: [...backoff.keys()] } : {}) });
      lastPollKey = pollKey;
    }
    for (const task of actionable) {
      if (signal?.aborted) return { status: LOOP_RUN_STATE.STOPPED };
      const delay = backoff.get(task.id);
      if (delay && now() < delay.nextAt) continue;
      // Stamp every event of this run with its task id so the UI can filter.
      const taskEvent = (event) => onEvent(event && typeof event === "object" && !event.taskId ? { ...event, taskId: task.id } : event);
      try {
        const result = await turn({ taskId: task.id, signal, cancelSignal, onEvent: taskEvent });
        if (result?.status === LOOP_RUN_STATE.GATE && !result.gateEmitted) onEvent({ type: LOOP_EVENT.GATE, taskId: task.id, gate: result.gate, gateView: result.gateView });
        onEvent({ type: LOOP_EVENT.DAEMON_TURN, taskId: task.id, status: result?.status ?? "unknown", ...(result?.gate ? { gate: result.gate } : {}), ...(result?.reason ? { reason: result.reason } : {}) });
        if (RETRY_STATUSES.has(result?.status)) {
          const failures = (backoff.get(task.id)?.failures ?? 0) + 1;
          backoff.set(task.id, { failures, nextAt: now() + backoffDelay(poll, failures) });
        } else backoff.delete(task.id);
      } catch (error) {
        // A failing task must not take the daemon down; surface it, back off, move on.
        const failures = (backoff.get(task.id)?.failures ?? 0) + 1;
        const retryInMs = backoffDelay(poll, failures);
        backoff.set(task.id, { failures, nextAt: now() + retryInMs });
        onEvent({ type: LOOP_EVENT.DAEMON_TURN_ERROR, taskId: task.id, message: error instanceof Error ? error.message : String(error), failures, retryInMs });
      }
    }
    try { await sleep(poll, undefined, { signal }); }
    catch (error) { if (error?.name === "AbortError") return { status: LOOP_RUN_STATE.STOPPED }; throw error; }
  }
}
