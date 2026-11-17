/**
 * Responsibility: the opt-in small-change track: its project config, eligibility, the loop-ownership fallback and the
 * changed-file guard at Review implementation. Like `loopPartitionStrict`, it reads the environment and the project
 * config directly and fails closed. It is the only core module that runs git: read-only `git diff`/`git ls-files` with
 * argument arrays and a timeout, and only for a small-track task at Review implementation.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DIAGNOSTIC_CODE, DIAGNOSTIC_LEVEL, ENV, GATE, SMALL_CHANGE_FORBIDDEN_PREFIXES, SMALL_CHANGE_IGNORED_PREFIXES, SMALL_CHANGE_MAX_FILES,
  SMALL_CHANGE_MIGRATION_SEGMENTS, SMALL_TRACK_RISK_LEVELS, TASK_TRACK
} from "../constants/index.mjs";
import { COMMIT_PATTERN } from "./shared.mjs";

/** Project-relative location of the project config. */
const PROJECT_CONFIG_SEGMENTS = Object.freeze([".agents", "config.json"]);
/** Keys `config.smallChange` accepts. */
const SMALL_CHANGE_KEYS = Object.freeze(["enabled", "maxFiles"]);
/** Task runtime records whose presence makes a task loop-owned (intake record, loop run record). */
const LOOP_OWNERSHIP_FILES = Object.freeze(["intake.json", "run.json"]);
/** Value of the fleet-enabled environment flag. */
const FLEET_ENABLED_FLAG = "1";
const GIT_TIMEOUT_MS = 10000;
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const PATH_SEPARATOR = "/";
const NUL = "\0";

/** The small-change config a project gets when the key is absent, unreadable or invalid. */
export const DISABLED_SMALL_CHANGE = Object.freeze({ enabled: false, maxFiles: SMALL_CHANGE_MAX_FILES.DEFAULT });

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const diagnostic = (level, code, message) => ({ level, code, message });

/** Validate and normalize `config.smallChange`; `undefined` is the disabled default. Throws on an invalid value. */
export const parseSmallChangeConfig = (value) => {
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
export const readSmallChangeConfig = (root) => {
  if (root === undefined) return { ...DISABLED_SMALL_CHANGE };
  try {
    const path = join(resolve(root), ...PROJECT_CONFIG_SEGMENTS);
    if (!existsSync(path)) return { ...DISABLED_SMALL_CHANGE };
    return parseSmallChangeConfig(JSON.parse(readFileSync(path, "utf8"))?.smallChange);
  } catch {
    return { ...DISABLED_SMALL_CHANGE }; /* intentional: an unreadable config never enables the small track */
  }
};

/** True when the coordination service is (or may be) the lifecycle authority. */
const isFleetAuthority = (env = process.env) => Boolean(env[ENV.AIDLC_FLEET_URL]) || env[ENV.MCP_FLEET_ENABLED] === FLEET_ENABLED_FLAG;

/** True for a task on the small track. */
export const isSmallTrack = (task) => task?.track === TASK_TRACK.SMALL;

/** Reasons a task with `risk` may not be (or stay) on the small track in `root`; empty when it may. */
export const smallTrackIneligibility = (root, risk) => {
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
export const isLoopOwnedTask = (root, id) => {
  if (root === undefined) return false;
  return LOOP_OWNERSHIP_FILES.some((name) => {
    try {
      lstatSync(join(resolve(root), ".agents", "data", "tasks", id, "runtime", name));
      return true;
    } catch (error) {
      return error?.code !== "ENOENT";
    }
  });
};

/** True when approving Confirm requirements also records Approve plan: a small-track task the loop does not own. */
export const combinedConfirmationApplies = (root, task) => isSmallTrack(task) && !isLoopOwnedTask(root, task.id);

/** Extra Confirm requirements diagnostics of a small-track task, except the plan checks the caller adds. */
export const smallTrackConfirmDiagnostics = (root, task) => {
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

const nulList = (output) => String(output).split(NUL).filter(Boolean);

const git = (root, args) => execFileSync("git", args, {
  cwd: resolve(root), shell: false, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER_BYTES, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8"
});

const isIgnoredPath = (path) => SMALL_CHANGE_IGNORED_PREFIXES.some((prefix) => path.startsWith(prefix));

/** True when a small change may not touch `path`: a forbidden prefix or a migration directory. */
export const isSmallChangeForbiddenPath = (path) => {
  const directories = path.split(PATH_SEPARATOR).slice(0, -1);
  return SMALL_CHANGE_FORBIDDEN_PREFIXES.some((prefix) => path.startsWith(prefix))
    || directories.some((segment) => SMALL_CHANGE_MIGRATION_SEGMENTS.includes(segment));
};

/** Project-relative paths changed since `baseCommit` in the working tree (tracked and untracked); throws when git cannot tell. */
export const smallChangePaths = (root, baseCommit) => {
  if (root === undefined) throw new Error("no project root");
  if (typeof baseCommit !== "string" || !COMMIT_PATTERN.test(baseCommit)) throw new Error("the task has no baseCommit");
  const tracked = nulList(git(root, ["diff", "--name-only", "-z", "--no-renames", "--relative", baseCommit, "--"]));
  const untracked = nulList(git(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
  return [...new Set([...tracked, ...untracked])].filter((path) => !isIgnoredPath(path)).sort();
};

const firstLine = (error) => (error instanceof Error ? error.message : String(error)).split("\n")[0];

const exceeded = (task, problem) => diagnostic(
  DIAGNOSTIC_LEVEL.ERROR,
  DIAGNOSTIC_CODE.SMALL_CHANGE_EXCEEDED,
  `The change outgrew the small track: ${problem}. Record a handoff (task handoff ${task.id} --kind structural_change ...) and run `
    + `task reopen ${task.id} --to plan; the task then follows the standard track and needs Approve plan`
);

/** Review implementation guard of a small-track task: the diff since `baseCommit` must stay small and off protected paths. */
export const smallChangeExceededDiagnostics = (root, task) => {
  let paths;
  try {
    paths = smallChangePaths(root, task.baseCommit);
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
