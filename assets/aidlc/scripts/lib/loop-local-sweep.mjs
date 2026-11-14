/**
 * Start-up sweep of leftovers of dead local loop runs: `aidlc/local/*` worktrees, branches and snapshot directories
 * that no live assignment claim needs (a snapshot is removed only together with a worktree or branch of this repository,
 * because the worktrees root may be shared with other projects), and stopped worker containers of this project. Conservative: when in doubt
 * it keeps the item and says why; it never deletes outside the worktrees root or branches outside `aidlc/local/*`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { BRANCH_PREFIX, realPathInside, removeJobArtifacts, SNAPSHOT_SUFFIX } from "./loop-local-disposal.mjs";
import { CONTAINER_PREFIX, PROJECT_LABEL_KEY, projectLabelValue } from "./loop-local-docker.mjs";
import { taskRuntimePath } from "./task-runtime.mjs";
import { CLAIM_STATUS, ID_PATTERN, LOOP_EVENT } from "./constants/index.mjs";

const TASKS_DIRECTORY = ".agents/data/tasks";
const ASSIGNMENTS_FILE = "assignments.json";
const WORKTREE_PREFIX = "worktree ";
const BRANCH_REF_PREFIX = "branch refs/heads/";
const RUNNING_STATES = new Set(["running", "restarting", "paused", "created"]);
const FINISHED_CLAIMS = new Set([CLAIM_STATUS.INTEGRATED, CLAIM_STATUS.RELEASED]);
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** True when an assignment record still needs its worktree: not integrated, not released, no integration commit recorded. */
export const claimIsLive = (assignment) => !FINISHED_CLAIMS.has(assignment.state) && !assignment.integrationCommit;

/**
 * Every assignment record of every task under `root`. Throws when any record file is unreadable or corrupt,
 * because an incomplete inventory must not be used to decide that something is unneeded.
 */
export function readAllAssignments(root) {
  const tasksDirectory = join(root, TASKS_DIRECTORY);
  if (!existsSync(tasksDirectory)) return [];
  const assignments = [];
  for (const taskId of readdirSync(tasksDirectory).filter((name) => ID_PATTERN.test(name))) {
    let raw;
    try {
      raw = readFileSync(taskRuntimePath(root, taskId, ASSIGNMENTS_FILE), "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    const value = JSON.parse(raw);
    if (!Array.isArray(value?.assignments)) throw new Error(`Unreadable assignments for ${taskId}`);
    assignments.push(...value.assignments);
  }
  return assignments;
}

/** The worktrees of `git worktree list --porcelain` output as `[{ path, branch }]` (`branch` null when detached). */
export function parseWorktreeList(output) {
  const entries = [];
  for (const block of String(output).split(/\n\n+/)) {
    const lines = block.split("\n");
    const path = lines.find((line) => line.startsWith(WORKTREE_PREFIX))?.slice(WORKTREE_PREFIX.length);
    if (!path) continue;
    const branch = lines.find((line) => line.startsWith(BRANCH_REF_PREFIX))?.slice(BRANCH_REF_PREFIX.length) ?? null;
    entries.push({ path, branch });
  }
  return entries;
}

const diagnostic = (onEvent, message) => onEvent({ type: LOOP_EVENT.DIAGNOSTIC, message: `Leftover sweep: ${message}` });

/** Remove unneeded `aidlc/local/*` worktrees, branches and snapshot directories. Returns the number of removed entries. */
function sweepWorktrees({ root, worktreesRoot, git, liveBranches, onEvent }) {
  let removedCount = 0;
  const listed = parseWorktreeList(git(root, "worktree", "list", "--porcelain"));
  const checkedOut = new Set(listed.map((entry) => entry.branch).filter(Boolean));
  for (const { path, branch } of listed) {
    if (!branch?.startsWith(BRANCH_PREFIX)) continue;
    if (liveBranches.has(branch)) {
      diagnostic(onEvent, `kept worktree ${path} (branch ${branch}): its assignment is still live`);
      continue;
    }
    if (!realPathInside(worktreesRoot, path) || basename(path) !== branch.slice(BRANCH_PREFIX.length)) {
      diagnostic(onEvent, `kept worktree ${path} (branch ${branch}): not a worker worktree inside ${worktreesRoot}`);
      continue;
    }
    const { removed, failures } = removeJobArtifacts({ git, root, worktreesRoot, workspace: path, branch, snapshot: `${path}${SNAPSHOT_SUFFIX}` });
    removedCount += removed.length;
    for (const failure of failures) diagnostic(onEvent, `kept ${failure.step} of ${branch}: ${failure.message}`);
  }
  const refs = git(root, "for-each-ref", "--format=%(refname:short)", `refs/heads/${BRANCH_PREFIX}`).split("\n").filter(Boolean);
  for (const branch of refs) {
    if (!branch.startsWith(BRANCH_PREFIX) || checkedOut.has(branch) || liveBranches.has(branch)) continue;
    const snapshot = join(worktreesRoot, `${branch.slice(BRANCH_PREFIX.length)}${SNAPSHOT_SUFFIX}`);
    const { removed, failures } = removeJobArtifacts({ git, root, worktreesRoot, branch, snapshot });
    removedCount += removed.length;
    for (const failure of failures) diagnostic(onEvent, `kept ${failure.step} of ${branch}: ${failure.message}`);
  }
  return removedCount;
}

/** Remove stopped worker containers carrying this project's label. Returns the number removed. */
function sweepContainers({ root, docker, onEvent }) {
  let removedCount = 0;
  const filter = `label=${PROJECT_LABEL_KEY}=${projectLabelValue(root)}`;
  const rows = docker.output("ps", "-a", "--filter", filter, "--format", "{{.Names}}\t{{.State}}").split("\n").filter(Boolean);
  for (const row of rows) {
    const [name, state] = row.split("\t");
    if (!name?.startsWith(CONTAINER_PREFIX) || !ID_PATTERN.test(name)) continue;
    if (RUNNING_STATES.has(state)) {
      diagnostic(onEvent, `kept container ${name}: state ${state}`);
      continue;
    }
    try {
      docker.run("rm", "-f", name);
      removedCount += 1;
    } catch (error) {
      diagnostic(onEvent, `kept container ${name}: ${messageOf(error)}`);
    }
  }
  return removedCount;
}

/**
 * Sweep the leftovers of dead runs once. `git(root, ...args)` returns stdout; `docker` is `{ run, output }`;
 * `readAssignments(root)` returns every assignment record. Each part is independent: a failure in one is reported as
 * a diagnostic and keeps its items. Returns `{ worktrees, containers }` (counts of removed entries); never throws.
 */
export function sweepLocalLeftovers({ root, worktreesRoot, git, docker, onEvent = () => {}, readAssignments = readAllAssignments }) {
  const counts = { worktrees: 0, containers: 0 };
  let assignments = null;
  try {
    assignments = readAssignments(root);
  } catch (error) {
    diagnostic(onEvent, `kept all worktrees and branches: assignment records are unreadable (${messageOf(error)})`);
  }
  if (assignments) {
    const live = assignments.filter(claimIsLive);
    const liveBranches = new Set(live.map((assignment) => assignment.branch).filter(Boolean));
    try {
      counts.worktrees = sweepWorktrees({ root, worktreesRoot, git, liveBranches, onEvent });
    } catch {
      /* not a git checkout (or git unavailable): there are no worktrees to sweep */
    }
  }
  try {
    counts.containers = sweepContainers({ root, docker, onEvent });
  } catch {
    /* Docker is not available: there are no containers to sweep */
  }
  const total = counts.worktrees + counts.containers;
  if (total) {
    diagnostic(onEvent, `removed ${counts.worktrees} worktree/branch/snapshot item(s) and ${counts.containers} container(s) of dead runs`);
  }
  return counts;
}
