/**
 * Responsibility: find the directory of one task under `.agents/data/tasks/` (`<id>` or `<stamp>-<id>`).
 * Reads directory names only; every path built from a task id goes through here so a task never gets a second directory.
 */
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ID_PATTERN } from "../constants/index.mjs";
import { TASK_DATA_REL, TASK_DIR_STAMP_PATTERN, TASK_RUNTIME_DIR, isTaskDirOf, taskDirName, taskIdOfDirName } from "./paths.mjs";

const ENOENT = "ENOENT";

const tasksRoot = (root) => join(resolve(root), TASK_DATA_REL);
const entryExists = (path) => {
  try { lstatSync(path); return true; } catch (error) { if (error?.code === ENOENT) return false; throw error; }
};
/** Names under the tasks directory, sorted; empty when it does not exist. */
export const taskDirNames = (root) => {
  try { return readdirSync(tasksRoot(root)).sort(); } catch (error) { if (error?.code === ENOENT) return []; throw error; }
};

/** True for a real directory (a symlink never counts). */
const isRealDir = (path) => {
  try { return lstatSync(path).isDirectory(); } catch (error) { if (error?.code === ENOENT) return false; throw error; }
};

/** `<stamp>-<id>` directories of `taskId`, oldest stamp first; only real directories (not symlinks) count. */
const stampedDirNames = (root, names, taskId) => names
  .filter((name) => TASK_DIR_STAMP_PATTERN.test(name) && taskIdOfDirName(name) === taskId && isRealDir(join(tasksRoot(root), name)))
  .sort();

/**
 * The one lookup rule: the newest `<stamp>-<id>` directory (lexicographically last), else the directory named exactly like
 * the id, else the id (nothing exists yet). `names` are the directory names under the tasks directory.
 */
const dirNameAmong = (root, names, taskId) => stampedDirNames(root, names, taskId).at(-1) ?? taskId;

/** Directory name of `taskId`: the newest `<stamp>-<id>` one, else the one named exactly like the id, else the id (nothing exists yet). */
export const resolveTaskDirName = (root, taskId) => dirNameAmong(root, taskDirNames(root), taskId);
/** Absolute task directory of `taskId`. */
export const taskDirPath = (root, taskId) => join(tasksRoot(root), resolveTaskDirName(root, taskId));
/** Absolute path of one file in a task's runtime directory (`.agents/data/tasks/<dir>/runtime/<name>`). */
export const taskRuntimeFilePath = (root, taskId, name) => join(taskDirPath(root, taskId), TASK_RUNTIME_DIR, name);

/**
 * Every task directory with the task ids it can stand for, preferred id first: the stamp-stripped one, then the full name
 * (an older id that itself starts with a stamp shape). A candidate counts only when looking it up by id leads back to this
 * directory, so a second directory of the same id is ignored exactly as lookups ignore it. Directories no id maps to are left out.
 */
export const listTaskDirs = (root) => {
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
export const newTaskDirName = (root, id, stamp, takenDirNames = []) => {
  if (!stamp) return undefined;
  const lowerTaken = new Set(takenDirNames.map((name) => name.toLowerCase()));
  const leftover = stampedDirNames(root, taskDirNames(root), id).filter((name) => !lowerTaken.has(name.toLowerCase())).at(-1);
  if (leftover) return leftover; // a stamped directory no task records: the state record was lost, so reuse it
  const stamped = taskDirName(id, stamp);
  if (lowerTaken.has(stamped.toLowerCase()) || entryExists(join(tasksRoot(root), stamped))) return undefined;
  if (entryExists(join(tasksRoot(root), id)) && !lowerTaken.has(id.toLowerCase())) return undefined;
  return stamped;
};

/** Segments of a project-relative artifact path: `.agents`, `data`, `tasks`, `<dir>`, `<file>`. */
const ARTIFACT_PATH_SEGMENTS = 5;
const ARTIFACT_DIR_SEGMENT = 3;

/** Outcome of {@link adoptMisplacedArtifact} when nothing happened. */
export const ADOPT_NOTHING = Object.freeze({ moved: false, stray: false });
const relOf = (taskId, file) => `${TASK_DATA_REL}/${taskId}/${file}`;

/**
 * An agent that builds an artifact path from the task id, as it could before folders carried a time prefix, writes into
 * `tasks/<id>/` although state records `tasks/<stamp>-<id>/`. That plain folder is an inbox: the twin moves to the recorded
 * place when the recorded file is missing, or replaces it when the twin is not older (atomic rename); an older twin is left
 * alone and reported as stray. The plain folder is removed when a move leaves it empty; nothing else is ever deleted.
 * `assertSafe(recordedRel)` is the gate's symlink check and throws for an unsafe path; then nothing happens at all.
 * Returns `{ moved: true, from, to }`, `{ stray: true, plain, recorded }` or {@link ADOPT_NOTHING}.
 */
export const adoptMisplacedArtifact = (root, taskId, recordedRel, assertSafe) => {
  const parts = String(recordedRel).split("/");
  if (parts.length !== ARTIFACT_PATH_SEGMENTS || !recordedRel.startsWith(`${TASK_DATA_REL}/`)) return ADOPT_NOTHING;
  const [dir, file] = parts.slice(ARTIFACT_DIR_SEGMENT);
  if (dir === taskId || !isTaskDirOf(dir, taskId)) return ADOPT_NOTHING;
  const recorded = join(tasksRoot(root), dir, file);
  const plainDir = join(tasksRoot(root), taskId);
  const twin = join(plainDir, file);
  try {
    assertSafe(recordedRel);
    if (!lstatSync(plainDir).isDirectory()) return ADOPT_NOTHING;
    const twinStat = lstatSync(twin);
    if (!twinStat.isFile()) return ADOPT_NOTHING;
    const recordedStat = entryExists(recorded) ? lstatSync(recorded) : undefined;
    if (recordedStat && !recordedStat.isFile()) return ADOPT_NOTHING;
    if (recordedStat && twinStat.mtimeMs < recordedStat.mtimeMs) {
      return { moved: false, stray: true, plain: relOf(taskId, file), recorded: recordedRel };
    }
    mkdirSync(dirname(recorded), { recursive: true });
    renameSync(twin, recorded);
  } catch {
    return ADOPT_NOTHING; /* nothing to adopt, unsafe, or it cannot be moved: the gate reports the artifact as missing or unsafe */
  }
  try { rmdirSync(plainDir); } catch { /* still holds other files */ }
  return { moved: true, stray: false, from: relOf(taskId, file), to: recordedRel };
};
