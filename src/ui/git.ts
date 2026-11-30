/**
 * git process execution and commit resolution for the changes view. git runs via `execFile`
 * (no shell, argv arrays only) with a scrubbed environment, a timeout, and an output cap.
 * Every revision handed to git is a validated hex SHA or the fixed `HEAD`, resolved with
 * `rev-parse --verify`; no request value reaches git.
 */
import { execFile } from "node:child_process";
import { scrubbedEnv } from "./options.js";

export const SHA_PATTERN = /^[0-9a-f]{7,64}$/;
const GIT_TIMEOUT_MS = 15000;
export const STATS_MAX_BUFFER = 8 * 1024 * 1024;
export const GIT_REV_PARSE_MAX_BUFFER = 4096;

/** Variables that would point git at another repository, index, or diff program. */
const GIT_REDIRECT_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_PAGER"];
const gitEnv = (): NodeJS.ProcessEnv => {
  const env = scrubbedEnv({ GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });
  for (const name of GIT_REDIRECT_ENV) delete env[name];
  return env;
};

export interface GitResult { ok: boolean; stdout: Buffer; overflow: boolean; missing: boolean; timedOut: boolean }

export const runGit = (root: string, args: string[], maxBuffer = STATS_MAX_BUFFER): Promise<GitResult> =>
  new Promise((done) => {
    execFile("git", ["-c", "core.quotepath=off", ...args], { cwd: root, shell: false, env: gitEnv(), maxBuffer, timeout: GIT_TIMEOUT_MS, encoding: "buffer", windowsHide: true }, (error, stdout) => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const overflow = code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      done({
        ok: !error,
        stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
        overflow,
        missing: code === "ENOENT",
        timedOut: Boolean(error && !overflow && (error as { killed?: boolean }).killed),
      });
    });
  });

export const gitFailure = (result: GitResult, what: string): string =>
  result.missing ? "git is not available" : result.timedOut ? `git timed out while reading ${what}` : `git could not read ${what}`;

/**
 * One request's view of a repository: the root plus the revisions already resolved, so the
 * same ref is resolved once per request (a repeated lookup reuses the pending or settled answer).
 */
export interface GitSession { root: string; revisions: Map<string, Promise<string | undefined>> }
export const gitSession = (root: string): GitSession => ({ root, revisions: new Map() });

/** Full SHA `rev-parse --verify` resolves `revision` to, or undefined when git cannot resolve it. */
const verifyRevision = (session: GitSession, revision: string): Promise<string | undefined> => {
  const known = session.revisions.get(revision);
  if (known) return known;
  const pending = (async (): Promise<string | undefined> => {
    const result = await runGit(session.root, ["rev-parse", "--verify", "--quiet", revision], GIT_REV_PARSE_MAX_BUFFER);
    const full = result.ok ? result.stdout.toString("utf8").trim() : "";
    return SHA_PATTERN.test(full) ? full : undefined;
  })();
  session.revisions.set(revision, pending);
  return pending;
};

/** Full SHA of a recorded commit, or undefined when the value is not a SHA or the object is missing. */
export const resolveCommit = async (session: GitSession, sha: string): Promise<string | undefined> => {
  if (!SHA_PATTERN.test(sha)) return undefined;
  return verifyRevision(session, `${sha}^{commit}`);
};

/** Full SHA of HEAD (the only fixed revision used; validated like any recorded value), or undefined without commits. */
export const resolveHead = (session: GitSession): Promise<string | undefined> => verifyRevision(session, "HEAD^{commit}");

/** First parent of a resolved commit (undefined for a root commit). */
export const firstParent = (session: GitSession, full: string): Promise<string | undefined> => verifyRevision(session, `${full}^1`);
