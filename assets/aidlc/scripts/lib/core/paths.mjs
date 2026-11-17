/**
 * Responsibility: where lifecycle state, locks, lesson index and memory registry live under a project root.
 * Pure path computation; no I/O.
 */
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

/** Absolute path of the project config. */
export const projectConfigPath = (root) => join(resolve(root), PROJECT_CONFIG_REL);
/** Absolute path of one file in a task's runtime directory (`.agents/data/tasks/<id>/runtime/<name>`). */
export const taskRuntimeFilePath = (root, taskId, name) => join(resolve(root), TASK_DATA_REL, taskId, TASK_RUNTIME_DIR, name);
/** Absolute path of the state catalog. */
export const statePath = (root) => join(resolve(root), STATE_FILE_REL);
/** Absolute path of the lesson index. */
export const lessonIndexPath = (root) => join(resolve(root), LESSON_INDEX_REL);
/** Absolute path of the agentic memory registry. */
export const memoryRegistryPath = (root) => join(resolve(root), MEMORY_REGISTRY_REL);
/** Absolute path of the state lock file. */
export const stateLockPath = (root) => join(resolve(root), STATE_LOCK_REL);
/** Absolute path of the state lock guard file. */
export const stateLockGuardPath = (root) => join(resolve(root), STATE_LOCK_GUARD_REL);
