/** Git access of the local worker batch: run git in a checkout, list changed paths, and require a clean integration checkout. */
import { execFileSync } from "node:child_process";
import { COMMAND_TIMEOUT_MS } from "./constants/index.mjs";

/** Workflow state and assignment records are lead-owned; their updates must not block integrating code-only commits. */
const WORKFLOW_DATA_PREFIX = ".agents/data/";
/** Length of the `XY ` status prefix of a porcelain v1 entry. */
const PORCELAIN_PREFIX_LENGTH = 3;

/** Run git in `root` and return stdout. */
export function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: COMMAND_TIMEOUT_MS });
}

/** Split NUL-separated git output into its non-empty entries. */
export function nulSeparated(value) {
  return value.split("\0").filter(Boolean);
}

/** Paths with working-tree changes in `root`. `--no-renames` yields one entry per path, including both sides of a rename. */
export function statusPaths(root) {
  const output = git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all");
  return nulSeparated(output).map((row) => row.slice(PORCELAIN_PREFIX_LENGTH));
}

/** Paths changed between two commits. */
export function commitPaths(root, base, head) {
  return nulSeparated(git(root, "diff", "--name-only", "-z", "--no-renames", base, head, "--"));
}

/**
 * Require a clean integration checkout outside workflow data. The dirty paths are named so an
 * `integration_blocked` event tells the operator exactly what to clean before the next dispatch retries.
 */
export function assertCleanCheckout(root) {
  const dirty = statusPaths(root).filter((path) => !path.startsWith(WORKFLOW_DATA_PREFIX));
  if (dirty.length) throw new Error(`Local integration worktree must be clean outside workflow data: ${dirty.join(", ")}`);
}
