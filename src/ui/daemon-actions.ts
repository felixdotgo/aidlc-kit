/**
 * The thin facades that start and stop the loop daemon and spawn installed workflow scripts
 * (`loop-entry.mjs`, `state.mjs`). This module never mutates lifecycle state itself.
 */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { COMMAND_TIMEOUT_MS, TASK_STATUS, TRANSITION_MODE } from "../model.js";
import { runNode } from "./daemon-process.js";
import { daemonStatus, pidAlive, type DaemonStatus } from "./daemon-health.js";
import { logIgnored } from "./log.js";
import { daemonLogPath, eventsLogPath, loopArgs, loopDataDir, scrubbedEnv, stateScriptPath } from "./options.js";

/** Timeouts, in milliseconds, of child loop commands. */
const LOOP_STATUS_TIMEOUT_MS = 5000;
const INTAKE_TIMEOUT_MS = 120000;
/** Defaults of `stopDaemon`: overall wait, wait poll interval, and pause between shutdown signals. */
const STOP_TIMEOUT_MS = 15000;
const STOP_POLL_MS = 200;
const STOP_STAGE_DELAY_MS = 100;

/** Starts the local daemon unless a live one already holds the singleton lock.
 * The daemon's stderr goes to `daemon.log` so start-up failures are visible.
 * `extraEnv` (e.g. `AIDLC_ENV_FILE`) is added to the daemon's environment; the
 * daemon itself loads the AIDLC env file and derives provider settings. */
export const ensureDaemon = (root: string, extraEnv: Record<string, string> = {}): { pid: number | null; started: boolean } => {
  const current = daemonStatus(root);
  if (current.running) return { pid: current.pid, started: false };
  mkdirSync(loopDataDir(root), { recursive: true });
  rmSync(stopMarkerPath(root), { force: true }); // a new run starts with no stop requested
  const log = openSync(daemonLogPath(root), "a");
  try {
    const child = spawn(process.execPath, loopArgs(root, "start"), {
      cwd: root,
      detached: true,
      stdio: ["ignore", log, log],
      // The daemon (and every lead/worker it spawns) never sees UI or reviewer credentials.
      env: scrubbedEnv({ AIDLC_LOOP_EVENT_LOG: eventsLogPath(root), ...extraEnv }),
    });
    // Without a listener a spawn failure would be an unhandled 'error' event and
    // crash the UI server; the daemon's own start-up errors go to daemon.log.
    child.on("error", (error) => { logIgnored("ui.daemon.spawn_failed", error); /* also reported via daemon status on the next render */ });
    child.unref();
    return { pid: child.pid ?? null, started: true };
  } finally { closeSync(log); }
};

export interface StopResult { wasRunning: boolean; stopped: boolean; pid: number | null }

/** Shutdown stage already requested of a daemon pid: 1 = finish the turn, 2 = cancel it. */
const stopMarkerPath = (root: string): string => join(loopDataDir(root), "daemon.stop");
/** The marker belongs to one daemon run (pid + lease start), so a later daemon that reuses
 * the pid starts from stage 0. Signals sent outside `stopDaemon` (a terminal Ctrl-C on a
 * foreground `loop start`) are not counted. */
const requestedStage = (root: string, status: DaemonStatus): number => {
  try {
    const marker = JSON.parse(readFileSync(stopMarkerPath(root), "utf8")) as { pid?: unknown; startedAt?: unknown; stage?: unknown };
    return marker.pid === status.pid && marker.startedAt === status.startedAt && typeof marker.stage === "number" ? marker.stage : 0;
  } catch (error) { logIgnored("ui.daemon.stop_marker_unreadable", error); return 0; }
};

/**
 * Stops the local daemon through its staged shutdown: one SIGTERM finishes the current
 * agent turn, a second (`now`) cancels it. The daemon counts signals and exits hard on the
 * third, so the stage already requested is recorded in `daemon.stop` and repeated calls
 * (`stop`, then `stop --now`, or `stop` twice) send only the missing signals and never a
 * third. Waits up to `timeoutMs`; on Windows the signal ends the process immediately.
 */
export const stopDaemon = async (root: string, { now = false, timeoutMs = STOP_TIMEOUT_MS, pollMs = STOP_POLL_MS }: { now?: boolean; timeoutMs?: number; pollMs?: number } = {}): Promise<StopResult> => {
  const status = daemonStatus(root);
  if (!status.running || status.pid === null) { rmSync(stopMarkerPath(root), { force: true }); return { wasRunning: false, stopped: true, pid: status.pid }; }
  if (status.host && status.host !== hostname()) throw new Error(`The loop daemon runs on host ${status.host} (pid ${status.pid}); stop it there`);
  const pid = status.pid;
  const target = now ? 2 : 1;
  for (let stage = requestedStage(root, status); stage < target; stage += 1) {
    try { process.kill(pid, "SIGTERM"); } catch (error) { logIgnored("ui.daemon.signal_failed", error); break; /* already exited */ }
    writeFileSync(stopMarkerPath(root), `${JSON.stringify({ pid, startedAt: status.startedAt, stage: stage + 1, at: new Date().toISOString() })}\n`);
    if (stage + 1 < target) await new Promise((resolveWait) => setTimeout(resolveWait, STOP_STAGE_DELAY_MS));
  }
  for (let waited = 0; waited < timeoutMs && pidAlive(pid); waited += pollMs) await new Promise((resolveWait) => setTimeout(resolveWait, pollMs));
  const stopped = !pidAlive(pid);
  if (stopped) rmSync(stopMarkerPath(root), { force: true });
  return { wasRunning: true, stopped, pid };
};

/** Loop intake: creates the task from `requirement` (and starts the daemon from the
 * caller). Always asks for a model-derived title/id (`--derive-model`; the slugify
 * derivation is the fallback) and passes `title` as an explicit override when given.
 * The long timeout covers lead-model latency. */
export const intakeTask = async (root: string, requirement: string, title?: string): Promise<{ taskId: string; title: string }> => {
  const args = [...loopArgs(root, "intake"), "--derive-model", ...(typeof title === "string" && title.trim() ? ["--title", title.trim()] : [])];
  const output = await runNode(root, args, { input: requirement, timeout: INTAKE_TIMEOUT_MS });
  const parsed = JSON.parse(output) as { taskId?: unknown; title?: unknown };
  if (typeof parsed.taskId !== "string" || typeof parsed.title !== "string") throw new Error("loop intake returned no task id");
  return { taskId: parsed.taskId, title: parsed.title };
};

export const activateTask = async (root: string, taskId: string): Promise<unknown> =>
  JSON.parse(await runNode(root, [stateScriptPath(root), "task", "status", taskId, "--status", TASK_STATUS.ACTIVE, "--root", root], { timeout: COMMAND_TIMEOUT_MS })) as unknown;

export const loopStatusJson = async (root: string, taskId: string): Promise<unknown> =>
  JSON.parse(await runNode(root, loopArgs(root, "status", taskId), { timeout: LOOP_STATUS_TIMEOUT_MS })) as unknown;

export const approveGate = async (root: string, taskId: string, gate: string, source: string): Promise<unknown> =>
  JSON.parse(await runNode(root, [stateScriptPath(root), "gate", "approve", taskId, "--gate", gate, "--source", source, "--root", root], { timeout: COMMAND_TIMEOUT_MS })) as unknown;

/** Human feedback keeps the task at its current gate. The audited status cancel
 * records `Cancelled gate wait at <gate>: <feedback>` evidence and sets the task
 * `active`; the loop runtime turns that into a "revise the review artifact, then
 * re-present the gate" prompt — the same mechanism as typing feedback in the
 * trusted terminal (`loop-gate.mjs`). It never approves anything. */
export const feedbackGate = async (root: string, taskId: string, feedback: string, source: string): Promise<unknown> =>
  JSON.parse(await runNode(root, [stateScriptPath(root), "task", "status", taskId, "--status", TASK_STATUS.ACTIVE, "--mode", TRANSITION_MODE.AUDITED, "--reason", feedback, "--source", source, "--root", root], { timeout: COMMAND_TIMEOUT_MS })) as unknown;
