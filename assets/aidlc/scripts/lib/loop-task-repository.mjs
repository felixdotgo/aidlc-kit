/**
 * The task port of the loop: what the supervisors and authorities need from canonical task state, with a local
 * implementation (the project's lifecycle state, read in-process under the state lock) and a remote one (a thin adapter
 * over the fleet repository). Both return the same snapshot shape: `{ task, nextAction, revision? }`.
 *
 * @typedef {object} TaskRepository
 * @property {(input: { taskId: string }) => Promise<{ task: object, nextAction: object, revision?: number } | null>} readTask `null` for an unknown task
 * @property {() => Promise<object[]>} listTasks Every active canonical task (unordered)
 * @property {(input: { taskId: string, itemId: string }) => Promise<object>} completeItem Mark one build item done
 * @property {(input: { taskId: string, status: string }) => Promise<object>} setStatus Set the task status
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { stateError } from "./loop-authority-shared.mjs";
import { acquireStateLock, loadState, loadTask, nextAction } from "./store.mjs";
import { COMMAND_TIMEOUT_MS, ITEM_STATUS } from "./constants/index.mjs";

const STATE_SCRIPT = ".agents/aidlc/scripts/state.mjs";
const COMMAND_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const COMPLETE_ITEM_EXEC = (root) => ({ cwd: root, timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BUFFER_BYTES });
const SET_STATUS_EXEC = { stdio: ["ignore", "pipe", "pipe"] };

/** What the `state.mjs` envelopes carry: plain JSON, so an in-process value matches the parsed child-process output exactly. */
const asJson = (value) => JSON.parse(JSON.stringify(value));

/** Run `fn` while holding the project's state lock, the same lock every `state.mjs` command takes. */
const underStateLock = (root, fn) => {
  const release = acquireStateLock(root);
  try {
    return fn();
  } finally {
    release();
  }
};

/**
 * One consistent canonical read under the state lock: the task (active or archived) and its nextAction, or `null` for an unknown task.
 * In-process equivalent of `state.mjs task next <id>` plus `task show <id>`.
 */
export function readCanonicalSnapshotOrNull(root, taskId) {
  return underStateLock(root, () => {
    const task = loadTask(root, taskId, loadState(root));
    return task ? asJson({ task, nextAction: nextAction(task, root) }) : null;
  });
}

/**
 * The canonical task and its nextAction as `{ task, action }`, read in-process under the state lock.
 * Throws `Unknown task: <id>` for a task that does not exist.
 */
export function readCanonicalSnapshot(root, taskId) {
  const snapshot = readCanonicalSnapshotOrNull(root, taskId);
  if (!snapshot) throw new Error(`Unknown task: ${taskId}`);
  if (snapshot.task.id !== taskId || !snapshot.nextAction?.classification) throw new Error(`Conflicting canonical task state for ${taskId}`);
  return { task: snapshot.task, action: snapshot.nextAction };
}

/** Every active task with its nextAction classification, read together under the state lock (one consistent view). */
export function listCanonicalTasks(root) {
  return underStateLock(root, () => Object.values(loadState(root).tasks).map((task) => ({ task, nextAction: nextAction(task, root) })));
}

/** Ids of every task of the project, active and archived, read under the state lock. */
export function listTakenTaskIds(root) {
  return underStateLock(root, () => {
    const state = loadState(root);
    return [...Object.keys(state.tasks), ...Object.keys(state.archive ?? {})];
  });
}

/** Run one `state.mjs` command in the project with the given exec options and return its stdout. */
const execState = (root, args, options) => execFileSync(process.execPath, [join(root, STATE_SCRIPT), ...args, "--root", root], { encoding: "utf8", ...options });

/** The local TaskRepository: in-process locked reads; writes go through the lifecycle CLI, which stays the only writer. */
export function createLocalTaskRepository({ root }) {
  return {
    async readTask({ taskId }) {
      return readCanonicalSnapshotOrNull(root, taskId);
    },
    async listTasks() {
      return underStateLock(root, () => Object.values(loadState(root).tasks));
    },
    async completeItem({ taskId, itemId }) {
      const envelope = JSON.parse(execState(root, ["task", "item", taskId, itemId, "--status", ITEM_STATUS.DONE], COMPLETE_ITEM_EXEC(root)));
      if (envelope?.ok !== true) throw new Error(`Failed to mark item ${itemId} done`);
      return envelope;
    },
    async setStatus({ taskId, status }) {
      try {
        return JSON.parse(execState(root, ["task", "status", taskId, "--status", status], SET_STATUS_EXEC));
      } catch (error) {
        throw stateError(error);
      }
    },
  };
}

/**
 * The remote TaskRepository over a fleet repository (`createFleetRemoteRepository`). Methods are looked up per call so a
 * partial repository works. The fleet repository has no plain status setter; `setStatus` uses the one supplied.
 */
export function createRemoteTaskRepository(repository, { setStatus } = {}) {
  return {
    readTask: (input) => repository.readTask(input),
    listTasks: () => repository.listTasks(),
    completeItem: (input) => repository.completeItem(input),
    async setStatus(input) {
      if (typeof setStatus !== "function") throw new Error("Remote task repository has no status setter");
      return setStatus(input);
    },
  };
}
