/**
 * Per-task operational data lives under the task's own directory:
 *
 *   .agents/data/tasks/<taskId>/runtime/   (the directory may be named <YYYYMMDD-HHmm>-<taskId>; see resolveTaskDir)
 *     assignments.json      local worker claims (`assignment-store.mjs`)
 *     assignments.lock      short mutex around one assignments read-modify-write
 *     events.jsonl (+ .1)   the task's event history (`loop-stream.mjs`)
 *     run.json              the loop run record (`loop-runtime.mjs`)
 *     intake.json           the loop intake record (`loop-intake.mjs`)
 *     requirement.md        the intake requirement text
 *     workers/              container index and raw output (`loop-worker-log.mjs`)
 *
 * The task directory root keeps review artifacts only; `.agents/data/loop/`
 * keeps daemon/process state (daemon lock and log, the global event sidecar,
 * task leases). The same layout serves the no-loop workflow, the local loop,
 * and fleet, so every reader finds task data without knowing which mode wrote
 * it. `runtime/` is operational: never committed, handed off, or clean-checked
 * (`isLoopOperationalPath` in loop-git.mjs).
 *
 * Older versions kept these files under `.agents/data/loop/` (assignments,
 * events, `<task>.json` run record) and at the task directory root
 * (`loop-intake.json`, `requirement.md`). `legacyTaskRuntimePath` names those
 * locations so `task-runtime-migrate.mjs` can move them once; readers never
 * consult them.
 */
import { lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { assertNoSymlinkPath } from "./fs-safe.mjs";
import { ID_PATTERN } from "./constants/index.mjs";
import { TASK_DATA_REL } from "./core/paths.mjs";
import { resolveTaskDirName, taskDirPath } from "./core/task-dir.mjs";

export { listTaskDirs, newTaskDirName, resolveTaskDirName, taskDirNames, taskDirPath } from "./core/task-dir.mjs";

/** Runtime file names and where an older aidlc-kit kept each one (relative to `.agents/data`). */
export const TASK_RUNTIME_FILES = Object.freeze({
  "assignments.json": (taskId) => ["loop", "assignments", `${taskId}.json`],
  "assignments.lock": (taskId) => ["loop", "assignments", `${taskId}.lock`],
  "events.jsonl": (taskId) => ["loop", "events", `${taskId}.jsonl`],
  "events.jsonl.1": (taskId) => ["loop", "events", `${taskId}.jsonl.1`],
  "run.json": (taskId) => ["loop", `${taskId}.json`],
  "intake.json": (taskId) => ["tasks", taskId, "loop-intake.json"],
  "requirement.md": (taskId) => ["tasks", taskId, "requirement.md"],
});

/** Runtime files that `task-runtime-migrate.mjs` moves (locks are short-lived and expire on their own). */
export const MIGRATED_TASK_RUNTIME_FILES = Object.freeze(["assignments.json", "events.jsonl", "events.jsonl.1", "run.json", "intake.json", "requirement.md"]);

export const isTaskId = (value) => typeof value === "string" && ID_PATTERN.test(value);
const safeTaskId = (taskId) => { if (!isTaskId(taskId)) throw new Error(`Invalid task id: ${taskId}`); return taskId; };
const safeName = (name) => { if (!Object.hasOwn(TASK_RUNTIME_FILES, name)) throw new Error(`Unknown task runtime file: ${name}`); return name; };

const symlinkMessage = (path) => `Task runtime path crosses symlink: ${path}`;

/** Throw when `path` exists and is a symlink (a planted link must not redirect reads or writes). */
const refuseSymlink = (path) => assertNoSymlinkPath(dirname(path), basename(path), { message: symlinkMessage });

/** Join `parts` under `root`, refusing any symlinked component. */
const safeJoin = (root, parts) => {
  const relative = join(...parts);
  assertNoSymlinkPath(root, relative, { message: symlinkMessage });
  return join(resolve(root), relative);
};

/** Project-relative task directory parts of `taskId`: `<id>` or `<stamp>-<id>`, whichever exists (see `resolveTaskDirName`). */
const taskDirParts = (root, taskId) => [...TASK_DATA_REL.split("/"), resolveTaskDirName(root, safeTaskId(taskId))];

/** Absolute directory of one task (`.agents/data/tasks/<id>` or `.../<stamp>-<id>`), every component checked for symlinks. */
export function resolveTaskDir(root, taskId) {
  const parts = taskDirParts(root, taskId);
  assertNoSymlinkPath(root, join(...parts), { message: symlinkMessage });
  return taskDirPath(root, taskId);
}

/** `<task directory>/runtime`, every component checked for symlinks. */
export function taskRuntimeDir(root, taskId) {
  return safeJoin(root, [...taskDirParts(root, taskId), "runtime"]);
}

/** The current location of one runtime file (`name` from TASK_RUNTIME_FILES). */
export function taskRuntimePath(root, taskId, name) {
  return safeJoin(root, [...taskDirParts(root, taskId), "runtime", safeName(name)]);
}

/** Where an older aidlc-kit kept the same runtime file. */
export function legacyTaskRuntimePath(root, taskId, name) {
  return safeJoin(root, [".agents", "data", ...TASK_RUNTIME_FILES[safeName(name)](safeTaskId(taskId))]);
}

/** True when `path` is a regular (non-symlink) file. */
export const isRegularFile = (path) => {
  try { const stat = lstatSync(path); return stat.isFile() && !stat.isSymbolicLink(); } catch (error) { if (error?.code === "ENOENT") return false; throw error; }
};

/** Read location of a runtime file: always the current path. Data still in a
 * pre-runtime location is invisible until `task-runtime-migrate.mjs` moves it. */
export function resolveTaskRuntimeRead(root, taskId, name) {
  return taskRuntimePath(root, taskId, name);
}

/** Create the runtime directory (0700, like the task directory an intake creates) and return it. */
export function ensureTaskRuntimeDir(root, taskId) {
  const directory = taskRuntimeDir(root, taskId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  refuseSymlink(directory);
  return directory;
}
