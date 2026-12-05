/**
 * Responsibility: where lifecycle state, locks, lesson index and memory registry live under a project root.
 * Pure path computation; no I/O.
 */
/** @typedef {import("./types.mjs").Task} Task */
/** @typedef {import("./types.mjs").State} State */
import { join, resolve } from "node:path";

/** Project-relative path of the JSON state catalog. */
export const STATE_FILE_REL = ".agents/data/state/aidlc-state.json";
/** Project-relative path of the SQLite state database. */
export const STATE_DB_REL = ".agents/data/state/aidlc.db";
/** Project-relative path of the state lock file. */
export const STATE_LOCK_REL = ".agents/data/state/.aidlc-state.lock";
/** Project-relative path of the guard file that serializes lock acquisition. */
export const STATE_LOCK_GUARD_REL = ".agents/data/state/.aidlc-state.lock.guard";
/** Project-relative path of the lesson index. */
export const LESSON_INDEX_REL = ".agents/data/lessons/index.json";
/** Project-relative path of the agentic memory registry. */
export const MEMORY_REGISTRY_REL = ".agents/data/memory/agentic-memory.json";

/** Project-relative path of the project config. */
export const PROJECT_CONFIG_REL = ".agents/config.json";
/** Project-relative directory holding one directory per task. */
export const TASK_DATA_REL = ".agents/data/tasks";
/** Name of a task's operational runtime directory inside its task directory. */
export const TASK_RUNTIME_DIR = "runtime";

/** A task directory may start with this local-time stamp (`YYYYMMDD-HHmm-`); a task id never has to. */
export const TASK_DIR_STAMP_PATTERN = /^\d{8}-\d{4}-/;
const PAD_WIDTH = 2;
const YEAR_PAD_WIDTH = 4;
const padded = (/** @type {unknown} */ value, width = PAD_WIDTH) => String(value).padStart(width, "0");

/** `YYYYMMDD-HHmm` of an ISO timestamp in the machine's local time zone; `undefined` when the timestamp is not a date. */
export const taskDirStamp = (/** @type {string} */ isoTimestamp) => {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return undefined;
  const day = `${padded(date.getFullYear(), YEAR_PAD_WIDTH)}${padded(date.getMonth() + 1)}${padded(date.getDate())}`;
  return `${day}-${padded(date.getHours())}${padded(date.getMinutes())}`;
};
/** Name of a task directory: `<stamp>-<id>`, or just the id (the older form) when there is no stamp. */
export const taskDirName = (/** @type {string} */ id, /** @type {string | undefined} */ stamp) => (stamp ? `${stamp}-${id}` : id);
/** The task id a directory name stands for: one leading stamp removed. Callers also check the unstripped name (an older id may start with a stamp shape). */
export const taskIdOfDirName = (/** @type {string} */ name) => name.replace(TASK_DIR_STAMP_PATTERN, "");
/** True when `dirName` is a directory name task `id` may have: the id itself or `<stamp>-<id>`. */
export const isTaskDirOf = (
  /** @type {string} */ dirName,
  /** @type {string} */ id
) => dirName === id || (TASK_DIR_STAMP_PATTERN.test(dirName) && taskIdOfDirName(dirName) === id);
/** Position of the task directory in a project-relative artifact path (`.agents/data/tasks/<dir>/<file>`). */
const TASK_DIR_SEGMENT = 3;
/** Task directory names recorded by the artifact paths of one task. */
export const recordedDirNamesOf = (
  /** @type {{ id: string, artifacts?: Record<string, string> }} */ task
) => /** @type {string[]} */ (Object.values(task.artifacts ?? {})
  .map((path) => (typeof path === "string" ? path.split("/")[TASK_DIR_SEGMENT] : undefined))
  .filter(Boolean));
/** Task directory names recorded by the artifact paths of the tasks in `state`, active and archived. */
export const recordedTaskDirNames = (/** @type {State} */ state) => [...Object.values(state.tasks), ...Object.values(state.archive ?? {})]
  .flatMap((existing) => recordedDirNamesOf(existing));
/** Project-relative path of one artifact of the task directory `dirName`. */
export const taskArtifactRel = (/** @type {string} */ dirName, /** @type {string} */ artifact) => `${TASK_DATA_REL}/${dirName}/${artifact}.md`;

/** Absolute path of the project config. */
export const projectConfigPath = (/** @type {string} */ root) => join(resolve(root), PROJECT_CONFIG_REL);
/** Absolute path of the state catalog. */
export const statePath = (/** @type {string} */ root) => join(resolve(root), STATE_FILE_REL);
/** Absolute path of the lesson index. */
export const lessonIndexPath = (/** @type {string} */ root) => join(resolve(root), LESSON_INDEX_REL);
/** Absolute path of the agentic memory registry. */
export const memoryRegistryPath = (/** @type {string} */ root) => join(resolve(root), MEMORY_REGISTRY_REL);
/** Absolute path of the state lock file. */
export const stateLockPath = (/** @type {string} */ root) => join(resolve(root), STATE_LOCK_REL);
/** Absolute path of the state lock guard file. */
export const stateLockGuardPath = (/** @type {string} */ root) => join(resolve(root), STATE_LOCK_GUARD_REL);
