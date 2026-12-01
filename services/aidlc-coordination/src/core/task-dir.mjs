/**
 * Responsibility: find the directory of one task under `.agents/data/tasks/` (`<id>` or `<stamp>-<id>`).
 * Reads directory names only; every path built from a task id goes through here so a task never gets a second directory.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ID_PATTERN } from "../constants/index.mjs";
import { TASK_DATA_REL, TASK_DIR_STAMP_PATTERN, TASK_RUNTIME_DIR, taskDirName, taskIdOfDirName } from "./paths.mjs";

const ENOENT = "ENOENT";

const tasksRoot = (root) => join(resolve(root), TASK_DATA_REL);
const entryExists = (path) => {
  try { lstatSync(path); return true; } catch (error) { if (error?.code === ENOENT) return false; throw error; }
};
/** Names under the tasks directory, sorted; empty when it does not exist. */
export const taskDirNames = (root) => {
  try { return readdirSync(tasksRoot(root)).sort(); } catch (error) { if (error?.code === ENOENT) return []; throw error; }
};

const dirNameAmong = (names, taskId) => {
  if (names.includes(taskId)) return taskId;
  return names.find((name) => TASK_DIR_STAMP_PATTERN.test(name) && taskIdOfDirName(name) === taskId) ?? taskId;
};

/** Directory name of `taskId`: the one named exactly like the id, else the `<stamp>-<id>` one, else the id (nothing exists yet). */
export const resolveTaskDirName = (root, taskId) => {
  if (entryExists(join(tasksRoot(root), taskId))) return taskId;
  return dirNameAmong(taskDirNames(root), taskId);
};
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
    const ids = [...new Set([taskIdOfDirName(name), name])].filter((id) => ID_PATTERN.test(id) && dirNameAmong(names, id) === name);
    return ids.length ? [{ name, ids }] : [];
  });
};

/**
 * The directory name for a task created at `createdAt`, or `undefined` for the older plain-id name. `takenDirNames` are the
 * directories recorded by existing tasks (artifact paths). Falls back when the stamped name is already an id or a
 * directory, or when a directory named like the id exists (an intake made it) and belongs to this task.
 */
export const newTaskDirName = (root, id, stamp, takenDirNames = []) => {
  if (!stamp) return undefined;
  const stamped = taskDirName(id, stamp);
  const lowerTaken = new Set(takenDirNames.map((name) => name.toLowerCase()));
  if (lowerTaken.has(stamped.toLowerCase()) || entryExists(join(tasksRoot(root), stamped))) return undefined;
  if (entryExists(join(tasksRoot(root), id)) && !lowerTaken.has(id.toLowerCase())) return undefined;
  return stamped;
};
