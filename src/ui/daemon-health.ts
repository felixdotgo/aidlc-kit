/**
 * Loop daemon status (the singleton lock) and health (unresolved errors from the event-log sidecar).
 * Read-only; this module never starts or stops anything.
 */
import { readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { LOOP_EVENT } from "../model.js";
import { readRange } from "./files.js";
import { logIgnored } from "./log.js";
import { daemonLockPath, eventsLogPath } from "./options.js";

export interface DaemonStatus { running: boolean; pid: number | null; startedAt: string | null; host?: string }

export const pidAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
};

/**
 * Reads the singleton loop daemon lock written by `loop-daemon.mjs`. A lease whose
 * `expiresAt` has passed is stale (the daemon renews it every 15 s), so a crashed
 * daemon's reused pid is not mistaken for a live daemon. `host` names the machine
 * that holds it (a shared filesystem can show another host's daemon).
 */
export const daemonStatus = (root: string): DaemonStatus => {
  try {
    const lock = JSON.parse(readFileSync(daemonLockPath(root), "utf8")) as { pid?: unknown; startedAt?: unknown; expiresAt?: unknown; host?: unknown };
    const pid = typeof lock.pid === "number" && Number.isSafeInteger(lock.pid) && lock.pid > 0 ? lock.pid : null;
    const host = typeof lock.host === "string" && lock.host ? lock.host : undefined;
    const expired = typeof lock.expiresAt === "string" && Date.parse(lock.expiresAt) < Date.now();
    const local = !host || host === hostname();
    const running = pid !== null && !expired && (local ? pidAlive(pid) : true);
    return { running, pid, startedAt: typeof lock.startedAt === "string" ? lock.startedAt : null, ...(host ? { host } : {}) };
  } catch (error) {
    logIgnored("ui.daemon.status_unreadable", error);
    return { running: false, pid: null, startedAt: null };
  }
};

export interface DaemonError { taskId?: string; message: string; at?: string; failures?: number; retryInMs?: number }

/** How much of the event-log tail the daemon health check scans. */
const HEALTH_TAIL_BYTES = 64 * 1024;

/** Parsed health of one event log, valid while the file's identity, size and mtime stay the same. */
interface HealthMemo { key: string; errors: DaemonError[] }
const healthMemo = new Map<string, HealthMemo>();
/** Number of times a log tail was actually parsed; lets tests observe the memo. */
let healthParses = 0;
export const daemonHealthParseCount = (): number => healthParses;

const parseHealth = (text: string): DaemonError[] => {
  const turnErrors = new Map<string, DaemonError>();
  let pollError: DaemonError | null = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (!event || typeof event !== "object") continue;
    const taskId = typeof event.taskId === "string" ? event.taskId : undefined;
    const record = (): DaemonError => ({
      ...(taskId ? { taskId } : {}),
      message: typeof event.message === "string" ? event.message : "error",
      ...(typeof event.at === "string" ? { at: event.at } : {}),
      ...(typeof event.failures === "number" ? { failures: event.failures } : {}),
      ...(typeof event.retryInMs === "number" ? { retryInMs: event.retryInMs } : {}),
    });
    switch (event.type) {
      case LOOP_EVENT.DAEMON_START: turnErrors.clear(); pollError = null; break;
      case LOOP_EVENT.DAEMON_POLL_ERROR: pollError = record(); break;
      case LOOP_EVENT.DAEMON_POLL: {
        pollError = null;
        const actionable = Array.isArray(event.actionable) ? event.actionable : [];
        for (const id of [...turnErrors.keys()]) if (!actionable.includes(id)) turnErrors.delete(id);
        break;
      }
      case LOOP_EVENT.DAEMON_TURN: if (taskId) turnErrors.delete(taskId); break;
      case LOOP_EVENT.DAEMON_TURN_ERROR: if (taskId) turnErrors.set(taskId, record()); break;
      default: break;
    }
  }
  return [...(pollError ? [pollError] : []), ...turnErrors.values()];
};

/**
 * Unresolved daemon errors from the tail of the event-log sidecar: a task's
 * `daemon_turn_error` stays open until a later `daemon_turn` for that task, a
 * poll that no longer lists it as actionable, or a daemon restart; a
 * `daemon_poll_error` stays open until the next successful poll. An unchanged log
 * (same inode, size and mtime) is not read or parsed again.
 */
export const daemonHealth = (root: string): DaemonError[] => {
  const path = eventsLogPath(root);
  try {
    const stat = statSync(path);
    const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const known = healthMemo.get(path);
    if (known && known.key === key) return known.errors.map((error) => ({ ...error }));
    const start = Math.max(0, stat.size - HEALTH_TAIL_BYTES);
    let text = readRange(path, start, stat.size).toString("utf8");
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    healthParses += 1;
    const errors = parseHealth(text);
    healthMemo.set(path, { key, errors });
    return errors.map((error) => ({ ...error }));
  } catch (error) {
    healthMemo.delete(path);
    logIgnored("ui.daemon.health_unreadable", error);
    return [];
  }
};
