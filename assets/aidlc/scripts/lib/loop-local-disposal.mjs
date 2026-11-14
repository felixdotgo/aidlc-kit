/**
 * Disposal of a local worker job's on-disk leftovers: decide whether they are still needed (pure) and remove
 * the git worktree, the `aidlc/local/*` branch and the snapshot directory, never outside the worktrees root.
 */
import { realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { holdReason } from "./loop-local-outcome.mjs";
import { ENV } from "./constants/index.mjs";

/** Branch namespace of local worker worktrees; no other branch is ever deleted. */
export const BRANCH_PREFIX = "aidlc/local/";
/** A job's snapshot directory is the worktree directory name plus this suffix. */
export const SNAPSHOT_SUFFIX = "-snapshot";
const DEFAULT_WORKTREES_DIRECTORY = "aidlc-local-worktrees";
const KEPT_CLAIM_NOT_RELEASED = "claim not released";

/** The worktrees root: `AIDLC_LOCAL_WORKTREES_ROOT`, else a directory under the OS temp directory (not resolved). */
export function defaultWorktreesRoot(env = process.env) {
  return env[ENV.AIDLC_LOCAL_WORKTREES_ROOT] ?? join(tmpdir(), DEFAULT_WORKTREES_DIRECTORY);
}

/**
 * Whether a job's worktree, branch and snapshot are still needed after the batch settled.
 *
 * | job outcome                                                   | result  |
 * | ------------------------------------------------------------- | ------- |
 * | integrated into the checkout                                  | removed |
 * | rejected before reporting, container gone, claim released     | removed |
 * | never produced a commit (rejected, unreported, claim released)| removed |
 * | reported but not integrated (held or blocked integration)     | kept    |
 * | container cleanup uncertain                                   | kept    |
 * | claim release failed or not attempted                         | kept    |
 *
 * `settled` is the job's `Promise.allSettled` entry. Returns `{ keep, reason }` (`reason` is null when removed).
 */
export function jobDisposition({ integrated = false, reported = false, released = false, settled }) {
  if (integrated) return { keep: false, reason: null };
  const hold = holdReason({ reported, settled });
  if (hold) return { keep: true, reason: hold };
  if (!released) return { keep: true, reason: KEPT_CLAIM_NOT_RELEASED };
  return { keep: false, reason: null };
}

/** The real path of `child` when it is strictly inside the real path of `parent`, else null (also when either is missing). */
export function realPathInside(parent, child) {
  try {
    const realParent = realpathSync(parent);
    const realChild = realpathSync(child);
    const path = relative(realParent, realChild);
    return path && !path.startsWith("..") && !isAbsolute(path) ? realChild : null;
  } catch {
    return null;
  }
}

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Remove a job's worktree, branch and snapshot directory, each step independently and best effort.
 * The worktree and snapshot must lie strictly inside `worktreesRoot`; the branch must be in `aidlc/local/*`.
 * Returns `{ removed: string[], failures: [{ step, message }] }`; never throws.
 * `git(root, ...args)` runs git; `remove(path)` deletes a directory tree.
 */
export function removeJobArtifacts({
  git,
  root,
  worktreesRoot,
  workspace,
  branch,
  snapshot,
  remove = (path) => rmSync(path, { recursive: true, force: true })
}) {
  const removed = [];
  const failures = [];
  const attempt = (step, action) => {
    try {
      action();
      removed.push(step);
    } catch (error) {
      failures.push({ step, message: messageOf(error) });
    }
  };
  if (workspace && realPathInside(worktreesRoot, workspace)) attempt("worktree", () => git(root, "worktree", "remove", "--force", workspace));
  else if (workspace) failures.push({ step: "worktree", message: `refused: ${workspace} is not inside the worktrees root` });
  if (typeof branch === "string" && branch.startsWith(BRANCH_PREFIX)) attempt("branch", () => git(root, "branch", "-D", branch));
  else if (branch) failures.push({ step: "branch", message: `refused: ${branch} is not an ${BRANCH_PREFIX}* branch` });
  const snapshotPath = snapshot ? realPathInside(worktreesRoot, snapshot) : null;
  if (snapshotPath) attempt("snapshot", () => remove(snapshotPath));
  return { removed, failures };
}
