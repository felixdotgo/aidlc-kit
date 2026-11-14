/** The local authority: canonical state is read in-process and gates are acted on through `state.mjs`. */
import { LOOP_MODE } from "../model.js";
import type { TaskState, WorkflowState } from "../model.js";
import { checkGate, gateView, loadState, loadTask } from "../state.js";
import type { GatePayload, UiAuthority } from "./authority.js";
import { activateTask, approveGate, feedbackGate } from "./daemon.js";

/** Builds the authority over the project at `root`. */
export const createLocalAuthority = (root: string): UiAuthority => ({
  mode: LOOP_MODE.LOCAL,
  remote: false,
  liveMaxAgeMs: 0,
  canApprove: true,
  readState: async (): Promise<WorkflowState> => loadState(root),
  readTask: (id: string, state: WorkflowState): TaskState | undefined => loadTask(root, id, state),
  gate: async (task: TaskState, state: WorkflowState): Promise<GatePayload> => {
    const diagnostics = checkGate(root, state, task.id, task.gate);
    return { ok: true, gate: task.gate, view: gateView(task, diagnostics) };
  },
  approve: (taskId: string, gate: string, source: string): Promise<unknown> => approveGate(root, taskId, gate, source),
  feedback: (taskId: string, reason: string, source: string): Promise<unknown> => feedbackGate(root, taskId, reason, source),
  resume: (taskId: string): Promise<unknown> => activateTask(root, taskId),
});
