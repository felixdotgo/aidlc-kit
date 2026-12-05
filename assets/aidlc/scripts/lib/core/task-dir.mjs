/**
 * Responsibility: find the directory of one task under `.agents/data/tasks/` (`<id>` or `<stamp>-<id>`).
 * Reads directory names only; every path built from a task id goes through here so a task never gets a second directory.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ID_PATTERN } from "../constants/index.mjs";
import { TASK_DATA_REL, TASK_DIR_STAMP_PATTERN, TASK_RUNTIME_DIR, isTaskDirOf, taskDirName, taskIdOfDirName } from "./paths.mjs";

const ENOENT = "ENOENT";

const tasksRoot = (/** @type {string} */ root) => join(resolve(root), TASK_DATA_REL);
const entryExists = (/** @type {string} */ path) => {
  try { lstatSync(path); return true; } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error)?.code === ENOENT) return false; throw error; }
};
/** Names under the tasks directory, sorted; empty when it does not exist. */
export const taskDirNames = (/** @type {string} */ root) => {
  try {
    return readdirSync(tasksRoot(root)).sort();
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === ENOENT) return [];
    throw error;
  }
};

/** True for a real directory (a symlink never counts). */
const isRealDir = (/** @type {string} */ path) => {
  try { return lstatSync(path).isDirectory(); } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error)?.code === ENOENT) return false; throw error; }
};

/** `<stamp>-<id>` directories of `taskId`, oldest stamp first; only real directories (not symlinks) count. */
const stampedDirNames = (/** @type {string} */ root, /** @type {string[]} */ names, /** @type {string} */ taskId) => names
  .filter((/** @type {string} */ name) => TASK_DIR_STAMP_PATTERN.test(name) && taskIdOfDirName(name) === taskId && isRealDir(join(tasksRoot(root), name)))
  .sort();

/**
 * The one lookup rule: the newest `<stamp>-<id>` directory (lexicographically last), else the directory named exactly like
 * the id, else the id (nothing exists yet). `names` are the directory names under the tasks directory.
 */
const dirNameAmong = (
  /** @type {string} */ root,
  /** @type {string[]} */ names,
  /** @type {string} */ taskId
) => stampedDirNames(root, names, taskId).at(-1) ?? taskId;

/**
 * Stamped directories of `taskId` other than its recorded one and not recorded by any task (`recordedNames`): an agent or a
 * copy made them. Lookups by id would prefer the newest of them over the recorded folder, so the gate reports each.
 */
export const strayTaskDirs = (
  /** @type {string} */ root,
  /** @type {string} */ taskId,
  /** @type {string} */ recordedDir,
  /** @type {string[]} */ recordedNames = []
) => {
  const known = new Set(recordedNames);
  return stampedDirNames(root, taskDirNames(root), taskId).filter((/** @type {string} */ name) => name !== recordedDir && !known.has(name));
};

/** Directory name of `taskId`: the newest `<stamp>-<id>` one, else the one named exactly like the id, else the id (nothing exists yet). */
export const resolveTaskDirName = (/** @type {string} */ root, /** @type {string} */ taskId) => dirNameAmong(root, taskDirNames(root), taskId);
/** Absolute task directory of `taskId`. */
export const taskDirPath = (/** @type {string} */ root, /** @type {string} */ taskId) => join(tasksRoot(root), resolveTaskDirName(root, taskId));
/** Absolute path of one file in a task's runtime directory (`.agents/data/tasks/<dir>/runtime/<name>`). */
export const taskRuntimeFilePath = (
  /** @type {string} */ root,
  /** @type {string} */ taskId,
  /** @type {string} */ name
) => join(taskDirPath(root, taskId), TASK_RUNTIME_DIR, name);

/**
 * Every task directory with the task ids it can stand for, preferred id first: the stamp-stripped one, then the full name
 * (an older id that itself starts with a stamp shape). A candidate counts only when looking it up by id leads back to this
 * directory, so a second directory of the same id is ignored exactly as lookups ignore it. Directories no id maps to are left out.
 */
export const listTaskDirs = (/** @type {string} */ root) => {
  const names = taskDirNames(root);
  return names.flatMap((name) => {
    const ids = [...new Set([taskIdOfDirName(name), name])].filter((id) => ID_PATTERN.test(id) && dirNameAmong(root, names, id) === name);
    return ids.length ? [{ name, ids }] : [];
  });
};

/**
 * The directory name for a task created at `createdAt`, or `undefined` for the older plain-id name. `takenDirNames` are the
 * directories recorded by existing tasks (artifact paths). Reuses the newest unrecorded `<stamp>-<id>` directory already on
 * disk. Falls back when the stamped name is already an id or a directory, or when a directory named like the id exists
 * (an intake made it) and belongs to nobody.
 */
export const newTaskDirName = (
  /** @type {string} */ root,
  /** @type {string} */ id,
  /** @type {string | undefined} */ stamp,
  /** @type {string[]} */ takenDirNames = []
) => {
  if (!stamp) return undefined;
  const lowerTaken = new Set(takenDirNames.map((name) => name.toLowerCase()));
  const leftover = stampedDirNames(root, taskDirNames(root), id).filter((/** @type {string} */ name) => !lowerTaken.has(name.toLowerCase())).at(-1);
  if (leftover) return leftover; // a stamped directory no task records: the state record was lost, so reuse it
  const stamped = taskDirName(id, stamp);
  if (lowerTaken.has(stamped.toLowerCase()) || entryExists(join(tasksRoot(root), stamped))) return undefined;
  if (entryExists(join(tasksRoot(root), id)) && !lowerTaken.has(id.toLowerCase())) return undefined;
  return stamped;
};

/** Segments of a project-relative artifact path: `.agents`, `data`, `tasks`, `<dir>`, `<file>`. */
const ARTIFACT_PATH_SEGMENTS = 5;
const ARTIFACT_DIR_SEGMENT = 3;

/**
 * The plain `tasks/<id>/<file>` path of a file that is not this task's artifact: state records a stamped folder of the task
 * (`<stamp>-<id>`), yet a regular file sits at the plain twin. Only a real `tasks/<id>` directory (not a symlink) holding a
 * regular file (not a symlink, directory or FIFO) counts. Reads the filesystem with `lstat` and never changes it.
 * Returns the project-relative forward-slash path of the twin, or `undefined` (recorded folder is the plain one, or no twin).
 */
export const misplacedArtifactTwin = (/** @type {string} */ root, /** @type {string} */ taskId, /** @type {string} */ recordedRel) => {
  const parts = String(recordedRel).split("/");
  if (parts.length !== ARTIFACT_PATH_SEGMENTS || !recordedRel.startsWith(`${TASK_DATA_REL}/`)) return undefined;
  const [dir, file] = parts.slice(ARTIFACT_DIR_SEGMENT);
  if (dir === taskId || !isTaskDirOf(dir, taskId)) return undefined;
  try {
    if (!lstatSync(join(tasksRoot(root), taskId)).isDirectory()) return undefined;
    if (!lstatSync(join(tasksRoot(root), taskId, file)).isFile()) return undefined;
  } catch {
    return undefined; /* no twin (or unreadable): nothing to report */
  }
  return `${TASK_DATA_REL}/${taskId}/${file}`;
};
