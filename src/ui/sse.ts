/** `/api/events`: the loop event logs as a Server-Sent Events stream. */
import { lstatSync, statSync, type Stats } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readRange, SAFE_PATH_STATUS, safeTaskPath } from "./files.js";
import { HTTP_STATUS, SECURITY_HEADERS, sendJson } from "./http.js";
import { logIgnored } from "./log.js";
import { eventsLogPath, TASK_ID_PATTERN, taskEventsLogPath, type UiOptions } from "./options.js";

/** On a fresh connection the SSE stream replays at most this many lines. */
export const SSE_REPLAY_LINES = 200;
const SSE_REPLAY_BYTES = 256 * 1024;
const SSE_CHUNK_BYTES = 1024 * 1024;
/** Poll interval of the event stream, and idle polls between keep-alive comments. */
const SSE_POLL_MS = 500;
const SSE_KEEPALIVE_TICKS = 30;

/** Read position in one log file; `discarding` is set inside an oversized line that was skipped. */
interface Cursor { position: number; discarding: boolean }

/**
 * Calls `onLine(line, endOffset)` for each complete (newline-terminated) line of
 * `path` after `cursor.position`, reading at most one chunk, and advances the
 * cursor past them. A half-written last line waits for the next call; a line
 * longer than a chunk is skipped.
 */
const readLines = (path: string, size: number, cursor: Cursor, noFollow: boolean, onLine: (line: string, end: number) => void): void => {
  if (size <= cursor.position) return;
  const end = Math.min(size, cursor.position + SSE_CHUNK_BYTES);
  let buffer = readRange(path, cursor.position, end, noFollow);
  if (cursor.discarding) {
    // Drop the rest of an oversized line up to and including its newline.
    const newline = buffer.indexOf(0x0a);
    if (newline < 0) { cursor.position = end; return; }
    cursor.position += newline + 1;
    buffer = buffer.subarray(newline + 1);
    cursor.discarding = false;
  }
  const last = buffer.lastIndexOf(0x0a);
  if (last < 0) { if (buffer.length >= SSE_CHUNK_BYTES) { cursor.position = end; cursor.discarding = true; } return; }
  for (let start = 0; start <= last;) {
    const newline = buffer.indexOf(0x0a, start);
    if (newline > start) onLine(buffer.subarray(start, newline).toString("utf8"), cursor.position + newline + 1);
    start = newline + 1;
  }
  cursor.position += last + 1;
};

/** Complete lines in the last `budget` bytes of `path` (a cut-off first line is dropped) and the
 * offset just after the last newline (the window start when there is none). */
const tailLines = (path: string, size: number, budget: number, noFollow: boolean): { lines: string[]; end: number; whole: boolean } => {
  const start = Math.max(0, size - budget);
  const buffer = readRange(path, start, size, noFollow);
  const last = buffer.lastIndexOf(0x0a);
  if (last < 0) return { lines: [], end: start, whole: start === 0 };
  let lines = buffer.subarray(0, last).toString("utf8").split("\n");
  if (start > 0) lines = lines.slice(1);
  return { lines: lines.filter((line) => line.length > 0), end: start + last + 1, whole: start === 0 };
};

type Send = (line: string, id: string) => void;
type Tick = () => void;

/**
 * One poll timer per log (a project root plus an optional task id) shared by every client
 * streaming it: each subscriber's tick runs on that timer, and the timer stops with the last
 * subscriber. A subscriber keeps its own cursor (replay position, Last-Event-ID resume).
 */
interface LogPoller { timer: ReturnType<typeof setInterval>; subscribers: Set<Tick> }
const POLL_KEY_SEPARATOR = "\0";
const pollers = new Map<string, LogPoller>();
export const pollKey = (root: string, taskId: string): string => `${root}${POLL_KEY_SEPARATOR}${taskId}`;
/** Log pollers running now (one per streamed log); for tests. */
export const activeLogPollers = (): number => pollers.size;

/** Runs `tick` every SSE_POLL_MS on the shared timer for `key`; returns the (idempotent) unsubscribe. */
export const subscribeLogPoll = (key: string, tick: Tick, intervalMs: number = SSE_POLL_MS): (() => void) => {
  let poller = pollers.get(key);
  if (!poller) {
    const subscribers = new Set<Tick>();
    // Copy first: a tick may unsubscribe (connection closed mid-poll).
    const timer = setInterval(() => {
      for (const subscriber of [...subscribers]) {
        try { subscriber(); } catch (error) { logIgnored("ui.sse.subscriber_failed", error); /* one client never stops the others */ }
      }
    }, intervalMs);
    poller = { timer, subscribers };
    pollers.set(key, poller);
  }
  const owned = poller;
  owned.subscribers.add(tick);
  return () => {
    if (!owned.subscribers.delete(tick) || owned.subscribers.size > 0) return;
    clearInterval(owned.timer);
    if (pollers.get(key) === owned) pollers.delete(key);
  };
};

/**
 * The global sidecar (`ui-events.jsonl`), optionally filtered to one task id
 * (logs written before per-task files existed). Event ids are `<inode>:<offset>`.
 * A stale Last-Event-ID (rotated-away file) replays the tail like a fresh
 * connection; a rotation seen while streaming follows the new file from 0.
 */
const globalLogTicker = (root: string, taskFilter: string, lastEventId: string, send: Send): Tick => {
  const path = eventsLogPath(root);
  const resume = /^(\d+):(\d+)$/.exec(lastEventId);
  let inode: number | null = resume ? Number(resume[1]) : null;
  const cursor: Cursor = { position: resume ? Number(resume[2]) : -1, discarding: false };
  let firstTick = true;
  const matches = (line: string): boolean => {
    if (!taskFilter) return true;
    try { return (JSON.parse(line) as { taskId?: unknown }).taskId === taskFilter; } catch { return false; }
  };
  return () => {
    let stat;
    try { stat = statSync(path); } catch { return; }
    if (inode !== null && stat.ino !== inode) { cursor.position = firstTick ? -1 : 0; cursor.discarding = false; }
    firstTick = false;
    inode = stat.ino;
    const ino = stat.ino;
    if (cursor.position < 0) {
      const tail = tailLines(path, stat.size, SSE_REPLAY_BYTES, false);
      cursor.position = tail.end;
      for (const line of tail.lines.filter(matches).slice(-SSE_REPLAY_LINES)) send(line, `${ino}:${cursor.position}`);
      return;
    }
    if (stat.size < cursor.position) { cursor.position = 0; cursor.discarding = false; }
    readLines(path, stat.size, cursor, false, (line, end) => { if (matches(line)) send(line, `${ino}:${end}`); });
  };
};

/** lstat of a real directory / regular file; undefined when missing, a symlink, or another kind. */
const realDirectory = (path: string): boolean => { try { return lstatSync(path).isDirectory(); } catch { return false; } };
const regularFile = (path: string): Stats | undefined => { try { const stat = lstatSync(path); return stat.isFile() ? stat : undefined; } catch { return undefined; } };

/** The per-task log files (`runtime/events.jsonl` and its `.1` generation),
 * refusing symlinked directories or files (like the writer does). */
const taskLogFiles = (root: string, taskId: string): { path: string; rotated: string; stat: (path: string) => Stats | undefined } => {
  const runtimeDirs = (): boolean => {
    const found = safeTaskPath(root, taskId);
    return found.status === SAFE_PATH_STATUS.OK && realDirectory(found.path);
  };
  const current = taskEventsLogPath(root, taskId);
  return { path: current, rotated: `${current}.1`, stat: (file) => runtimeDirs() ? regularFile(file) : undefined };
};

/**
 * One task's own history (`events/<taskId>.jsonl`, one rotated `.1` generation).
 * Event ids are `t:<inode>:<offset>` (never confused with global-log ids). A fresh
 * connection, or a Last-Event-ID naming neither generation, sends a `reset` event
 * (the client clears its lines) and replays the tail of `.1` then the current file.
 * A Last-Event-ID inside `.1` (or a rotation seen while streaming) finishes the
 * old generation first, then follows the new file from 0.
 */
const taskLogTicker = (root: string, taskId: string, lastEventId: string, send: Send, reset: () => void): Tick => {
  const { path, rotated, stat: fileStat } = taskLogFiles(root, taskId);
  const id = (ino: number, offset: number): string => `t:${ino}:${offset}`;
  let inode: number | null = null;
  const cursor: Cursor = { position: -1, discarding: false };
  let drain: { inode: number; cursor: Cursor } | null = null;
  const resume = /^t:(\d+):(\d+)$/.exec(lastEventId);
  if (resume) {
    const ino = Number(resume[1]);
    const offset = Number(resume[2]);
    if (fileStat(path)?.ino === ino) { inode = ino; cursor.position = offset; }
    else if (fileStat(rotated)?.ino === ino) { drain = { inode: ino, cursor: { position: offset, discarding: false } }; cursor.position = 0; }
  }
  const replay = (): void => {
    const current = fileStat(path);
    let lines: string[] = [];
    let used = 0;
    let whole = true;
    inode = current ? current.ino : null;
    cursor.position = 0;
    cursor.discarding = false;
    if (current) {
      const tail = tailLines(path, current.size, SSE_REPLAY_BYTES, true);
      ({ lines, whole } = tail);
      cursor.position = tail.end;
      used = Math.min(current.size, SSE_REPLAY_BYTES);
    }
    if (whole && lines.length < SSE_REPLAY_LINES && used < SSE_REPLAY_BYTES) {
      const old = fileStat(rotated);
      if (old) lines = [...tailLines(rotated, old.size, SSE_REPLAY_BYTES - used, true).lines, ...lines];
    }
    reset();
    const at = id(inode ?? 0, cursor.position);
    for (const line of lines.slice(-SSE_REPLAY_LINES)) send(line, at);
  };
  const tick = (): void => {
    if (cursor.position < 0) { replay(); return; }
    if (drain) {
      const old = fileStat(rotated);
      const before = drain.cursor.position;
      if (old && old.ino === drain.inode && old.size > before) {
        readLines(rotated, old.size, drain.cursor, true, (line, end) => send(line, id(old.ino, end)));
        // More of the old generation next tick; a trailing partial line never completes.
        if (drain.cursor.position < old.size && drain.cursor.position !== before) return;
      }
      drain = null;
    }
    const current = fileStat(path);
    if (!current) return;
    if (inode !== null && current.ino !== inode) {
      // Rotated while streaming: finish the old generation (now `.1`) first, then the new file.
      const previous = inode;
      drain = fileStat(rotated)?.ino === previous ? { inode: previous, cursor: { ...cursor } } : null;
      inode = null;
      cursor.position = 0;
      cursor.discarding = false;
      if (drain) { tick(); return; }
    }
    inode = current.ino;
    if (current.size < cursor.position) { cursor.position = 0; cursor.discarding = false; }
    readLines(path, current.size, cursor, true, (line, end) => send(line, id(current.ino, end)));
  };
  return tick;
};

/**
 * Streams loop events as SSE. Tracks byte offsets (no full re-read per tick),
 * emits only newline-terminated lines (a half-written line waits for the next
 * tick), handles truncation and rotation (inode change), and replays only the
 * last SSE_REPLAY_LINES on a fresh connection. `?task-id=<id>` (a canonical task
 * id, else 400) reads that task's own history file when it exists, and falls
 * back to filtering the global sidecar (older logs) when it does not. Event ids
 * let EventSource reconnects (`Last-Event-ID`) resume exactly.
 */
export const streamEvents = (options: UiOptions, res: ServerResponse, req: IncomingMessage, url: URL): void => {
  const taskId = url.searchParams.get("task-id") ?? "";
  if (taskId && !TASK_ID_PATTERN.test(taskId)) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "task-id must be a canonical task id" });
  res.writeHead(HTTP_STATUS.OK, {
    ...SECURITY_HEADERS,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "connection": "keep-alive",
  });
  // Flush headers immediately (an empty log would otherwise leave the client
  // waiting for the first event) and keep idle connections alive.
  res.write(": connected\n\n");
  const lastEventId = String(req.headers["last-event-id"] ?? "");
  // Backpressure: while a write was refused (socket buffer full) the client's polls are
  // skipped until `drain`. Its cursor only advances inside a tick, so nothing is lost.
  let blocked = false;
  const write = (chunk: string): void => {
    if (!res.write(chunk) && !blocked) { blocked = true; res.once("drain", () => { blocked = false; }); }
  };
  const send: Send = (line, id) => { write(`id: ${id}\ndata: ${line}\n\n`); };
  const files = taskId ? taskLogFiles(options.root, taskId) : undefined;
  const tick = files && (files.stat(files.path) || files.stat(files.rotated))
    ? taskLogTicker(options.root, taskId, lastEventId, send, () => write("event: reset\ndata: replay\n\n"))
    : globalLogTicker(options.root, taskId, lastEventId, send);
  const emit = (): void => {
    try { tick(); } catch (error) { logIgnored("ui.sse.read_failed", error); /* transient read errors are ignored until the next poll */ }
  };
  let idleTicks = 0;
  emit();
  const unsubscribe = subscribeLogPoll(pollKey(options.root, taskId), () => {
    if (blocked) return;
    emit();
    idleTicks += 1;
    if (idleTicks >= SSE_KEEPALIVE_TICKS) { idleTicks = 0; write(": keep-alive\n\n"); }
  });
  req.on("close", unsubscribe);
  res.on("close", unsubscribe);
};
