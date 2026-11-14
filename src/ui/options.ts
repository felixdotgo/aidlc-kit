/** Server options, credential hygiene for child processes, and installed-workflow paths. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { DEFAULT_HOST, DEFAULT_UI_PORT, ENV, ID_PATTERN, LOOP_MODE, UI_CREDENTIAL_LENGTH } from "../model.js";
import { errorFields, LOG_LEVEL, logEventLimited } from "./log.js";
import type { UiAuthority, UiAuthorityMode } from "./authority.js";

export type { UiAuthorityMode } from "./authority.js";

export interface UiOptions {
  root: string;
  host: string;
  port: number;
  /** Loop authority the dashboard reads and acts on; defaults to `.agents/config.json` `loop.mode` (local unless fleet). */
  mode?: UiAuthorityMode;
  /** Fleet reviewer credential held server-side; passed only to the approve child process. */
  reviewerToken?: string;
  /** Random id of this dashboard process, served at `/api/instance` so `loop down` signals
   * only the dashboard it recorded (not whatever now answers on the same port). */
  instance?: string;
  /** Extra exact `Origin` values (beyond `http://<Host>`) accepted on state-changing requests; see `parseAllowedOrigins`. */
  allowedOrigins?: string[];
  /** The chosen authority implementation (set once by `startUiServer`; direct callers get one chosen on first use). */
  authority?: UiAuthority;
}

/** Credentials that never reach the daemon or read-only child processes. */
const SCRUBBED_ENV = [ENV.AIDLC_FLEET_REVIEWER_TOKEN, ENV.AIDLC_UI_REVIEWER_TOKEN_FILE];
export const scrubbedEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of SCRUBBED_ENV) delete env[name];
  return { ...env, ...extra };
};

/**
 * A credential from a file (`--reviewer-token-file`: the fleet reviewer credential the approve
 * child process receives). The file must live outside the project (agents work inside it), be a
 * regular non-symlink file, and be private to the owner (mode 600/400). With `create`, a missing
 * file is created with a random token. The credential is never passed to the daemon, lead, or
 * workers; it reaches only the single approve child process.
 */
export const readCredentialFile = (root: string, path: string, { create }: { create: boolean }): string => {
  const target = resolve(path); const project = resolve(root);
  if (target === project || target.startsWith(`${project}${sep}`)) throw new Error("Credential file must live outside the project directory");
  if (!existsSync(target)) {
    if (!create) throw new Error(`Credential file not found: ${target}`);
    const token = randomBytes(32).toString("base64url");
    writeFileSync(target, `${token}\n`, { flag: "wx", mode: 0o600 });
    return token;
  }
  const stat = lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("Credential file must be a regular file, not a symlink");
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new Error(`Credential file must be private to its owner (chmod 600 ${target})`);
  const token = readFileSync(target, "utf8").trim();
  if (token.length < UI_CREDENTIAL_LENGTH.MIN || token.length > UI_CREDENTIAL_LENGTH.MAX || /\s/.test(token)) throw new Error("Credential file must contain one token of 16–256 non-whitespace characters");
  return token;
};

/** Best-effort browser launch for `aidlc-kit ui --open`; failures are ignored (the URL is printed anyway). */
export const openBrowser = (url: string): void => {
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  const warn = (error: unknown): void => logEventLimited(LOG_LEVEL.WARN, "ui.browser.launch_failed", errorFields(error));
  try {
    const child = spawn(command as string, args as string[], { detached: true, stdio: "ignore" });
    child.on("error", warn);
    child.unref();
  } catch (error) {
    warn(error);
  }
};

/** The configured loop authority: `fleet` only when `loop.mode` says so; everything else reads local state. */
export const resolveUiMode = (root: string): UiAuthorityMode => {
  try { return (JSON.parse(readFileSync(join(root, ".agents", "config.json"), "utf8")) as { loop?: { mode?: unknown } })?.loop?.mode === LOOP_MODE.FLEET ? LOOP_MODE.FLEET : LOOP_MODE.LOCAL; }
  catch { return LOOP_MODE.LOCAL; }
};

export const loopEntryPath = (root: string): string => join(root, ".agents", "aidlc", "scripts", "loop-entry.mjs");
export const stateScriptPath = (root: string): string => join(root, ".agents", "aidlc", "scripts", "state.mjs");
export const loopDataDir = (root: string): string => join(root, ".agents", "data", "loop");
export const eventsLogPath = (root: string): string => join(loopDataDir(root), "ui-events.jsonl");
/** Canonical task id (orchestrator §Turn routing); also the only names the per-task event logs use. */
export const TASK_ID_PATTERN = ID_PATTERN;
/** `.agents/data/tasks`: one directory per task (review artifacts at its root, operational data under `runtime/`). */
export const tasksDataDir = (root: string): string => join(root, ".agents", "data", "tasks");
/** `.agents/data/tasks/<taskId>/runtime`: the task's operational files (validate with TASK_ID_PATTERN first). */
export const taskRuntimeDir = (root: string, taskId: string): string => join(tasksDataDir(root), taskId, "runtime");
/** Where aidlc-kit versions before the `runtime/` layout kept the per-task event logs (`<taskId>.jsonl`, rotated to `.1`). */
export const legacyTaskEventsDir = (root: string): string => join(loopDataDir(root), "events");
/** Per-task event log (`runtime/events.jsonl`, rotated to `events.jsonl.1`) of a canonical task id (validate with TASK_ID_PATTERN first). */
export const taskEventsLogPath = (root: string, taskId: string): string => join(taskRuntimeDir(root, taskId), "events.jsonl");
/** The same log where older versions wrote it; read as a fallback until `loop migrate-data` has run. */
export const legacyTaskEventsLogPath = (root: string, taskId: string): string => join(legacyTaskEventsDir(root), `${taskId}.jsonl`);
export const daemonLockPath = (root: string): string => join(loopDataDir(root), "daemon.lock");
export const daemonLogPath = (root: string): string => join(loopDataDir(root), "daemon.log");
export const loopArgs = (root: string, action: string, taskId = ""): string[] => [loopEntryPath(root), action, taskId, root, "", "", "", ""];

const MIN_PORT = 1;
const MAX_PORT = 65535;
/** `http(s)://host[:port]` only: no credentials, path, query, fragment or wildcard. */
const ORIGIN_PATTERN = /^https?:\/\/(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i;
const ORIGIN_SEPARATOR = ",";

const portInRange = (port: number): boolean => Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT;

/**
 * Parses `AIDLC_UI_ALLOWED_ORIGINS`: a comma-separated list of exact origins (`https://dash.example.com`).
 * Entries are lower-cased (scheme and host are case-insensitive); an invalid entry throws. Empty/unset gives `[]`.
 */
export const parseAllowedOrigins = (raw: string | undefined): string[] => {
  const origins: string[] = [];
  for (const entry of (raw ?? "").split(ORIGIN_SEPARATOR).map((part) => part.trim()).filter((part) => part.length > 0)) {
    const match = ORIGIN_PATTERN.exec(entry);
    if (!match || (match[1] !== undefined && !portInRange(Number(match[1])))) {
      throw new Error(`${ENV.AIDLC_UI_ALLOWED_ORIGINS} entry "${entry}" must be http(s)://host[:port] with no path, query, wildcard or credentials`);
    }
    origins.push(entry.toLowerCase());
  }
  return origins;
};

export interface UiSettings { host: string; port: number; allowedOrigins: string[] }

/**
 * The dashboard's port, host and allowed origins, resolved in one place for `ui` and `loop up`:
 * flag, then environment (`AIDLC_UI_PORT`, `AIDLC_UI_HOST`), then the built-in default. An empty
 * environment value counts as unset. Throws on an invalid port or origin list.
 */
export const resolveUiSettings = (flags: { port?: string | undefined; host?: string | undefined }, env: NodeJS.ProcessEnv = process.env): UiSettings => {
  let port = DEFAULT_UI_PORT;
  if (flags.port !== undefined) {
    port = Number(flags.port);
    if (!portInRange(port)) throw new Error(`--port must be an integer between ${MIN_PORT} and ${MAX_PORT}`);
  } else if (env[ENV.AIDLC_UI_PORT]) {
    port = Number(env[ENV.AIDLC_UI_PORT]);
    if (!portInRange(port)) throw new Error(`${ENV.AIDLC_UI_PORT} must be an integer between ${MIN_PORT} and ${MAX_PORT}`);
  }
  const host = flags.host ?? (env[ENV.AIDLC_UI_HOST] || DEFAULT_HOST);
  return { host, port, allowedOrigins: parseAllowedOrigins(env[ENV.AIDLC_UI_ALLOWED_ORIGINS]) };
};
