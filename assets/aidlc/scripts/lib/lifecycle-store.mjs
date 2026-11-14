/**
 * Lifecycle storage port and its single factory: command handlers talk to a LifecycleStore and never to a backend.
 */
import { isFleetConfigured } from "./authority.mjs";
import { createLocalLifecycleStore } from "./lifecycle-store-local.mjs";
import { createRemoteLifecycleStore } from "./lifecycle-store-remote.mjs";
import { LOOP_MODE } from "./constants/index.mjs";

/**
 * @typedef {object} SavedTasks
 * @property {object} task the saved (canonical) primary task
 * @property {(extras?: object) => { result: object, task: object, nextAction?: object }} output
 *   the command output for the save: local `{ task, ...extras }`; remote `{ task, revision }` plus the service's next action
 */

/**
 * The lifecycle storage port.
 * @typedef {object} LifecycleStore
 * @property {{ evidenceSource: string }} policy per-backend values used by shared handlers
 * @property {() => { authority: string }} describe which authority backs the store (LOOP_MODE.LOCAL or LOOP_MODE.FLEET)
 * @property {() => ({ state: object, revision?: number } | Promise<{ state: object, revision?: number }>)} load
 *   loads the canonical state (the remote store also validates it); must run before the other operations
 * @property {(id: string) => (object | undefined)} loadTask the task by id, or undefined when unknown
 * @property {(id: string, options?: { allowFrozen?: boolean }) => { state: object, task: object | undefined }} beginUpdate
 *   the working state and task to mutate; the remote store rejects an unknown task and a task frozen at a human gate
 * @property {(task: object) => object} nextAction the follow-up for a task, formatted for this backend's CLI
 * @property {(tasks: object[], options?: { rebuildLessons?: boolean, touch?: boolean }) => (SavedTasks | Promise<SavedTasks>)} saveTasks
 *   persists the mutated tasks (local: the state under the caller's lock; remote: one revisioned apply per task)
 */

/**
 * Chooses the storage backend once: fleet when the fleet environment is configured (or `authority` says so), local otherwise.
 * @param {{ env?: object, root: string, authority?: string, client?: object, state?: object }} options
 *   `client` is the coordination client of the fleet backend; `state` an already loaded local state
 * @returns {LifecycleStore}
 */
export const createLifecycleStore = ({ env = process.env, root, authority, client, state }) => {
  const chosen = authority ?? (isFleetConfigured(env) ? LOOP_MODE.FLEET : LOOP_MODE.LOCAL);
  return chosen === LOOP_MODE.FLEET ? createRemoteLifecycleStore({ client, root }) : createLocalLifecycleStore({ root, state });
};
