/**
 * The child-process runner of the dashboard's loop facades: runs an installed workflow script with the
 * current Node binary and reports a failed child's message.
 */
import { execFile } from "node:child_process";
import { scrubbedEnv } from "./options.js";

/** The output cap of a child process. */
const CHILD_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

/** Runs an installed workflow script with the current Node binary without
 * blocking the event loop; rejects with the child's stderr attached. */
export const runNode = (root: string, args: string[], options: { input?: string; timeout: number; env?: Record<string, string> }): Promise<string> =>
  new Promise((resolveRun, rejectRun) => {
    const child = execFile(process.execPath, args, { cwd: root, encoding: "utf8", maxBuffer: CHILD_MAX_BUFFER_BYTES, timeout: options.timeout, env: scrubbedEnv(options.env) }, (error, stdout, stderr) => {
      if (error) { rejectRun(Object.assign(error, { stderr })); return; }
      resolveRun(stdout);
    });
    child.stdin?.end(options.input ?? "");
  });

/** The child's structured error message (or stderr) for a failed `runNode`. */
export const childError = (error: unknown): string => {
  if (error && typeof error === "object" && "stderr" in error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    try { const parsed = JSON.parse(stderr) as { error?: { message?: string } }; if (parsed.error?.message) return parsed.error.message; } catch { /* not JSON */ }
    if (stderr) return stderr;
  }
  return error instanceof Error ? error.message : String(error);
};
