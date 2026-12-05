/**
 * Responsibility: the opt-in small-change track: its project config, eligibility, the loop-ownership fallback and the
 * changed-file guard at Review implementation. Like `loopPartitionStrict`, it reads the environment and the project
 * config directly and fails closed. It is the only core module that runs git: read-only `git` queries with argument
 * arrays and a timeout, only for a small-track task (at `task create --small` and at Review implementation).
 */
/** @typedef {import("./types.mjs").Task} Task */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DIAGNOSTIC_CODE, DIAGNOSTIC_LEVEL, ENV, FLEET_ENABLED_FLAG, GATE, GIT_PATHSPEC_EXCLUDE, SMALL_CHANGE_FORBIDDEN_PREFIXES, SMALL_CHANGE_IGNORED_PREFIXES,
  SMALL_CHANGE_MAX_FILES, SMALL_CHANGE_MIGRATION_SEGMENTS, SMALL_CHANGE_LOCAL_PATHS, SMALL_TRACK_RISK_LEVELS, TASK_TRACK
} from "../constants/index.mjs";
import { projectConfigPath } from "./paths.mjs";
import { taskRuntimeFilePath } from "./task-dir.mjs";
import { COMMIT_PATTERN } from "./shared.mjs";

/** Keys `config.smallChange` accepts. */
const SMALL_CHANGE_KEYS = Object.freeze(["enabled", "maxFiles"]);
/** Task runtime records whose presence makes a task loop-owned (intake record, loop run record). */
const LOOP_OWNERSHIP_FILES = Object.freeze(["intake.json", "run.json"]);
/** Revision suffix that makes git peel a revision to a commit. */
const COMMIT_PEEL = "^{commit}";
/** Number of changed paths named in a creation refusal. */
const DIRTY_PATHS_SHOWN = 5;
const GIT_TIMEOUT_MS = 10000;
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const PATH_SEPARATOR = "/";
const NUL = "\0";

/** The small-change config a project gets when the key is absent, unreadable or invalid. */
export const DISABLED_SMALL_CHANGE = Object.freeze({ enabled: false, maxFiles: SMALL_CHANGE_MAX_FILES.DEFAULT });

const isPlainObject = (/** @type {any} */ value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const diagnostic = (/** @type {string} */ level, /** @type {string} */ code, /** @type {string} */ message) => ({ level, code, message });

/** Validate and normalize `config.smallChange`; `undefined` is the disabled default. Throws on an invalid value. */
export const parseSmallChangeConfig = (/** @type {any} */ value) => {
  if (value === undefined) return { ...DISABLED_SMALL_CHANGE };
  if (!isPlainObject(value) || Object.keys(value).some((key) => !SMALL_CHANGE_KEYS.includes(key))) {
    throw new Error(`config.smallChange must be an object with only ${SMALL_CHANGE_KEYS.join(" and ")}`);
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error("config.smallChange.enabled must be a boolean");
  const maxFiles = value.maxFiles ?? SMALL_CHANGE_MAX_FILES.DEFAULT;
  if (!Number.isSafeInteger(maxFiles) || maxFiles < SMALL_CHANGE_MAX_FILES.MIN || maxFiles > SMALL_CHANGE_MAX_FILES.MAX) {
    throw new Error(`config.smallChange.maxFiles must be an integer from ${SMALL_CHANGE_MAX_FILES.MIN} to ${SMALL_CHANGE_MAX_FILES.MAX}`);
  }
  return { enabled: value.enabled === true, maxFiles };
};

/** The project's small-change config; a missing, corrupt or invalid config reads as disabled (fail closed). */
export const readSmallChangeConfig = (/** @type {string} */ root) => {
  if (root === undefined) return { ...DISABLED_SMALL_CHANGE };
  try {
    const path = projectConfigPath(root);
    if (!existsSync(path)) return { ...DISABLED_SMALL_CHANGE };
    return parseSmallChangeConfig(JSON.parse(readFileSync(path, "utf8"))?.smallChange);
  } catch {
    return { ...DISABLED_SMALL_CHANGE }; /* intentional: an unreadable config never enables the small track */
  }
};

/** True when the coordination service is (or may be) the lifecycle authority. */
const isFleetAuthority = (env = process.env) => Boolean(env[ENV.AIDLC_FLEET_URL]) || env[ENV.MCP_FLEET_ENABLED] === FLEET_ENABLED_FLAG;

/** True for a task on the small track. */
export const isSmallTrack = (/** @type {Task} */ task) => task?.track === TASK_TRACK.SMALL;

/** Reasons a task with `risk` may not be (or stay) on the small track in `root`; empty when it may. */
export const smallTrackIneligibility = (/** @type {string} */ root, /** @type {string} */ risk) => {
  const reasons = [];
  if (!readSmallChangeConfig(root).enabled) reasons.push("smallChange.enabled is not true in .agents/config.json");
  if (isFleetAuthority()) reasons.push("the lifecycle authority is fleet, and the small track is local-only");
  if (!SMALL_TRACK_RISK_LEVELS.includes(risk)) reasons.push(`risk ${risk} is above ${SMALL_TRACK_RISK_LEVELS.join("/")}`);
  return reasons;
};

/**
 * True when the local loop owns the task (an intake or loop run record exists). Any doubt counts as owned, which only
 * ever falls back to the standard two-gate handling.
 */
export const isLoopOwnedTask = (/** @type {string} */ root, /** @type {string} */ id) => {
  if (root === undefined) return false;
  return LOOP_OWNERSHIP_FILES.some((name) => {
    try {
      lstatSync(taskRuntimeFilePath(root, id, name));
      return true;
    } catch (error) {
      return /** @type {NodeJS.ErrnoException} */ (error)?.code !== "ENOENT";
    }
  });
};

/** True when approving Confirm requirements also records Approve plan: a small-track task the loop does not own. */
export const combinedConfirmationApplies = (/** @type {string} */ root, /** @type {Task} */ task) => isSmallTrack(task) && !isLoopOwnedTask(root, task.id);

/** Extra Confirm requirements diagnostics of a small-track task, except the plan checks the caller adds. */
export const smallTrackConfirmDiagnostics = (/** @type {string} */ root, /** @type {Task} */ task) => {
  if (isLoopOwnedTask(root, task.id)) {
    return [diagnostic(
      DIAGNOSTIC_LEVEL.WARN,
      DIAGNOSTIC_CODE.SMALL_CHANGE_FALLBACK,
      `${task.id} is loop-owned, so the small track falls back to separate ${GATE.G0_CONFIRM} and ${GATE.G1_REVIEW} approvals`
    )];
  }
  const reasons = smallTrackIneligibility(root, task.risk);
  if (reasons.length) {
    return reasons.map((reason) => diagnostic(
      DIAGNOSTIC_LEVEL.ERROR,
      DIAGNOSTIC_CODE.SMALL_CHANGE_INELIGIBLE,
      `The small track no longer applies: ${reason}; convert the task with task track ${task.id} --standard`
    ));
  }
  return [diagnostic(
    DIAGNOSTIC_LEVEL.INFO,
    DIAGNOSTIC_CODE.SMALL_CHANGE_COMBINED,
    `Approving ${GATE.G0_CONFIRM} also records the ${GATE.G1_REVIEW} approval (small change); ${GATE.G2_CODEREVIEW} stays separate`
  )];
};

const firstLine = (/** @type {unknown} */ error) => (error instanceof Error ? error.message : String(error)).split("\n")[0];

const nulList = (/** @type {unknown} */ output) => String(output).split(NUL).filter(Boolean);

const git = (/** @type {string} */ root, /** @type {string[]} */ args) => execFileSync("git", args, {
  cwd: resolve(root), shell: false, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER_BYTES, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8"
});

const isIgnoredPath = (/** @type {string} */ path) => SMALL_CHANGE_IGNORED_PREFIXES.some((prefix) => path.startsWith(prefix));

/** True when a small change may not touch `path`: an exact forbidden prefix, or a migration directory (any letter case). */
export const isSmallChangeForbiddenPath = (/** @type {string} */ path) => {
  const directories = path.split(PATH_SEPARATOR).slice(0, -1);
  return SMALL_CHANGE_FORBIDDEN_PREFIXES.some((prefix) => path.startsWith(prefix))
    || directories.some((segment) => SMALL_CHANGE_MIGRATION_SEGMENTS.includes(segment.toLowerCase()));
};

const assertDiffInputs = (/** @type {string} */ root, /** @type {string} */ baseCommit) => {
  if (root === undefined) throw new Error("no project root");
  if (typeof baseCommit !== "string" || !COMMIT_PATTERN.test(baseCommit)) throw new Error("the task has no baseCommit");
};

/**
 * Project-relative paths that differ from `baseCommit` in the working tree below `root` (tracked changes and untracked,
 * non-ignored files), excluding lifecycle data; throws when git cannot tell. Changes outside `root` (when it is a
 * subdirectory of the repository) and inside submodules are not seen.
 */
export const smallChangePaths = (/** @type {string} */ root, /** @type {string} */ baseCommit) => {
  assertDiffInputs(root, baseCommit);
  const tracked = nulList(git(root, ["diff", "--name-only", "-z", "--no-renames", "--relative", baseCommit, "--"]));
  const untracked = nulList(git(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
  return [...new Set([...tracked, ...untracked])].filter((path) => !isIgnoredPath(path)).sort();
};

/** Every protected prefix minus the local paths, excluded in git itself so it never lists (and never buffers) them. */
export const IGNORED_LISTING_PATHSPEC = Object.freeze([
  ...SMALL_CHANGE_FORBIDDEN_PREFIXES, ...SMALL_CHANGE_LOCAL_PATHS.map((path) => `${GIT_PATHSPEC_EXCLUDE}${path}`)
]);

const modifiedAfter = (
  /** @type {string} */ root,
  /** @type {string} */ path,
  /** @type {number} */ since
) => lstatSync(join(resolve(root), path)).mtimeMs > since;

/**
 * Gitignored files under the protected prefixes, except local data (`SMALL_CHANGE_LOCAL_PATHS`), modified after `since`
 * (an ISO timestamp). git cannot diff ignored files, so this is an mtime heuristic: a file counts as changed when its own mtime (lstat,
 * symlinks not followed) is later than `since`. Throws on any error, so callers fail closed.
 */
export const changedIgnoredProtectedPaths = (/** @type {string} */ root, /** @type {string} */ since) => {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) throw new Error("the task has no valid createdAt");
  const ignored = nulList(git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...IGNORED_LISTING_PATHSPEC]));
  return ignored.filter((path) => !isIgnoredPath(path) && modifiedAfter(root, path, sinceMs)).sort();
};

const resolvesToCommit = (/** @type {string} */ root, /** @type {string} */ baseCommit) => {
  try {
    git(root, ["cat-file", "-e", `${baseCommit}${COMMIT_PEEL}`]);
    return true;
  } catch {
    return false;
  }
};

/**
 * Reasons `task create --small` must be refused for `baseCommit` in `root`; empty when it may proceed. The base commit
 * must resolve and the working tree must equal it outside lifecycle data, so every change seen at Review implementation
 * belongs to the task.
 */
export const smallTrackCreationBlockers = (/** @type {string} */ root, /** @type {string} */ baseCommit) => {
  if (root === undefined || typeof baseCommit !== "string" || !COMMIT_PATTERN.test(baseCommit)) {
    return ["the project has no base commit (not a git repository, or no commits yet)"];
  }
  if (!resolvesToCommit(root, baseCommit)) return [`base commit ${baseCommit} does not resolve to a commit`];
  let dirty;
  try {
    dirty = smallChangePaths(root, baseCommit);
  } catch (error) {
    return [`the working tree cannot be compared with the base commit (${firstLine(error)})`];
  }
  if (!dirty.length) return [];
  const shown = dirty.slice(0, DIRTY_PATHS_SHOWN).join(", ");
  const more = dirty.length > DIRTY_PATHS_SHOWN ? ` and ${dirty.length - DIRTY_PATHS_SHOWN} more` : "";
  return [`the working tree is not clean outside ${SMALL_CHANGE_IGNORED_PREFIXES.join(", ")} (${shown}${more}); commit or stash first`];
};

const exceeded = (/** @type {Task} */ task, /** @type {string} */ problem) => diagnostic(
  DIAGNOSTIC_LEVEL.ERROR,
  DIAGNOSTIC_CODE.SMALL_CHANGE_EXCEEDED,
  `The change outgrew the small track: ${problem}. Record a handoff (task handoff ${task.id} --kind structural_change ...) and run `
    + `task reopen ${task.id} --to plan; the task then follows the standard track and needs Approve plan`
);

/** Review implementation guard of a small-track task: the diff since `baseCommit` must stay small and off protected paths. */
export const smallChangeExceededDiagnostics = (/** @type {string} */ root, /** @type {Task} */ task) => {
  let paths;
  try {
    paths = [...new Set([...smallChangePaths(root, /** @type {string} */ (task.baseCommit)), ...changedIgnoredProtectedPaths(root, task.createdAt)])].sort();
  } catch (error) {
    return [exceeded(task, `the change since the base commit cannot be computed (${firstLine(error)})`)];
  }
  const { maxFiles } = readSmallChangeConfig(root);
  const problems = [];
  if (paths.length > maxFiles) problems.push(`${paths.length} files changed, more than smallChange.maxFiles ${maxFiles}`);
  const forbidden = paths.filter(isSmallChangeForbiddenPath);
  if (forbidden.length) problems.push(`protected paths changed: ${forbidden.join(", ")}`);
  return problems.length ? [exceeded(task, problems.join("; "))] : [];
};
