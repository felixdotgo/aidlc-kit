/**
 * Remote lifecycle store: the LifecycleStore port over the fleet coordination service (revisioned, idempotent applies).
 */
import { formatRemoteCommand, nextAction, ownEntry, setOwnEntry, rewriteLocalCommandsInText, validateState } from "./store.mjs";
import { TASK_STATUS } from "./constants/index.mjs";

/** Evidence source recorded by the fleet CLI when `evidence add` gets no --source. */
const REMOTE_EVIDENCE_SOURCE = "fleet lead";
const FROZEN_AT_GATE_MESSAGE = "Task is frozen at a human gate";

const now = () => new Date().toISOString();

/** Re-render one follow-up for the fleet CLI from its descriptor; a follow-up without a descriptor (older service) is text-rewritten. */
const remoteFollowUp = (followUp) => {
  if (!followUp?.command) return followUp;
  return { ...followUp, command: followUp.action ? formatRemoteCommand(followUp.action) : rewriteLocalCommandsInText(followUp.command) };
};

/** A next action computed by the coordination service (local formatting, no root) re-rendered for the fleet CLI. */
export const remoteAction = (action) => {
  if (!action || typeof action !== "object") return action;
  const rendered = remoteFollowUp(action);
  return Array.isArray(action.actions) ? { ...rendered, actions: action.actions.map(remoteFollowUp) } : rendered;
};

/**
 * Creates the remote store over a coordination client. `load()` fetches the canonical state once; the other operations use it.
 * @param {{ client: object, root: string }} options
 * @returns {import("./lifecycle-store.mjs").LifecycleStore}
 */
export const createRemoteLifecycleStore = ({ client, root }) => {
  let current;
  return {
    policy: { evidenceSource: REMOTE_EVIDENCE_SOURCE },
    load: async () => {
      current = await client.get();
      if (!Number.isSafeInteger(current?.revision) || !current?.state?.tasks) throw new Error("Remote coordination returned invalid canonical state");
      return { state: current.state, revision: current.revision };
    },
    loadTask: (id) => ownEntry(current.state.tasks, id),
    beginUpdate: (id, { allowFrozen = false } = {}) => {
      const previous = ownEntry(current.state.tasks, id);
      if (!previous) throw new Error(`Unknown task: ${id}`);
      const task = structuredClone(previous);
      if (task.status === TASK_STATUS.BLOCKED_ON_USER && !allowFrozen) throw new Error(FROZEN_AT_GATE_MESSAGE);
      const state = structuredClone(current.state);
      state.tasks[id] = task;
      return { state, task };
    },
    nextAction: (task) => nextAction(task, root, { format: formatRemoteCommand }),
    saveTasks: async (tasks, { touch = false } = {}) => {
      const [task, ...followUps] = tasks;
      if (touch) task.updatedAt = now();
      const candidate = structuredClone(current.state);
      setOwnEntry(candidate.tasks, task.id, task);
      validateState(candidate);
      let saved = await client.apply(current.revision, task.id, task);
      const canonical = ownEntry(saved?.state?.tasks, task.id);
      if (!Number.isSafeInteger(saved?.revision) || !canonical) throw new Error("Remote coordination did not confirm the mutation");
      // Tasks that received a switch-acknowledgement diagnostic are sent after the created task, each against the newest revision.
      for (const prior of followUps) {
        saved = await client.apply(saved.revision, prior.id, prior);
        if (!Number.isSafeInteger(saved?.revision)) throw new Error("Remote coordination did not confirm the switch acknowledgement");
      }
      const revision = saved.revision;
      return {
        task: canonical,
        revision,
        output: () => ({
          result: { task: canonical, revision },
          task: canonical,
          nextAction: remoteAction(ownEntry(saved.nextActions, task.id) ?? nextAction(canonical, root))
        })
      };
    }
  };
};
