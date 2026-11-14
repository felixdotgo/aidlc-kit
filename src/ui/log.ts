/**
 * Diagnostic log of the dashboard server: one JSON line per event on stderr (stdout stays reserved
 * for command results). Callers pass only non-secret fields; there is no helper that logs headers or bodies.
 */
import type { ServerResponse } from "node:http";

export const LOG_LEVEL = Object.freeze({ INFO: "info", WARN: "warn", ERROR: "error" } as const);
export type LogLevel = (typeof LOG_LEVEL)[keyof typeof LOG_LEVEL];

/** A repeating error (a poll loop failing every tick) is logged on first sight, then at most this often per event key. */
export const LOG_RATE_LIMIT_MS = 60_000;

export type LogSink = (line: string) => void;
const stderrSink: LogSink = (line) => { process.stderr.write(`${line}\n`); };

let sink: LogSink = stderrSink;
const lastLoggedAt = new Map<string, number>();
const responseErrors = new WeakMap<ServerResponse, unknown>();

/** Replaces the log sink (tests); call with no argument to restore stderr. Also forgets rate-limit history. */
export const setLogSink = (next?: LogSink): void => {
  sink = next ?? stderrSink;
  lastLoggedAt.clear();
};

/** Writes one JSON log line `{ time, level, event, ...fields }`. */
export const logEvent = (level: LogLevel, event: string, fields: Record<string, unknown> = {}): void => {
  sink(JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }));
};

/** `error.name` and `error.message` only (never a stack, which can embed paths or argument values). */
export const errorFields = (error: unknown): { errorName: string; errorMessage: string } => ({
  errorName: error instanceof Error ? error.name : typeof error,
  errorMessage: error instanceof Error ? error.message : String(error),
});

/** Like `logEvent`, but a repeat of the same `event` within LOG_RATE_LIMIT_MS is dropped. */
export const logEventLimited = (level: LogLevel, event: string, fields: Record<string, unknown> = {}, now: number = Date.now()): void => {
  const last = lastLoggedAt.get(event);
  if (last !== undefined && now - last < LOG_RATE_LIMIT_MS) return;
  lastLoggedAt.set(event, now);
  logEvent(level, event, fields);
};

/** Remembers the error behind a 5xx response so the response logger can name it. */
export const noteResponseError = (res: ServerResponse, error: unknown): void => { responseErrors.set(res, error); };

/** Logs a response with status >= 500 (method, path without query, status, error name and message). */
export const logServerError = (res: ServerResponse, method: string, path: string): void => {
  const failure = responseErrors.get(res);
  logEvent(LOG_LEVEL.ERROR, "ui.response.5xx", { method, path, status: res.statusCode, ...(failure === undefined ? {} : errorFields(failure)) });
};

/** Error codes that mean "nothing there" and are expected, so they are not worth a log line. */
const EXPECTED_ABSENT_CODES = new Set(["ENOENT", "ESRCH"]);

/** Logs an error a caller deliberately ignores (rate limited per `event`); a missing file or process is not logged. */
export const logIgnored = (event: string, error: unknown, fields: Record<string, unknown> = {}): void => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === "string" && EXPECTED_ABSENT_CODES.has(code)) return;
  logEventLimited(LOG_LEVEL.WARN, event, { ...fields, ...errorFields(error) });
};
