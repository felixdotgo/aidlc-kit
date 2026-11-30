/** The local authority: canonical state is read in-process and gates are acted on through `state.mjs`. */
import { LOOP_MODE } from "../model.js";
import type { TaskState, WorkflowState } from "../model.js";
import { checkGate, gateView, loadState, loadTask } from "../state.js";
import type { GatePayload } from "./authority.js";
import { AUTHORITY_DISPLAY, type ResolvedAuthority, type UiDaemon } from "./authority.js";
import { activateTask, approveGate, daemonHealth, daemonStatus, ensureDaemon, feedbackGate, intakeTask, loopStatusJson } from "./daemon.js";

/**
 * The daemon, intake and loop-status operations. They always act on the daemon of this machine
 * (`loop-entry.mjs` decides what is local or remote), so the fleet authority reuses them.
 */
export const localLoopOperations = (root: string): Pick<ResolvedAuthority, "daemon" | "intake" | "loopStatus"> => {
  const daemon: UiDaemon = { status: () => daemonStatus(root), health: () => daemonHealth(root), ensure: () => ensureDaemon(root) };
  return {
    daemon,
    intake: (requirement: string, title?: string) => intakeTask(root, requirement, title),
    loopStatus: (taskId: string) => loopStatusJson(root, taskId),
  };
};

/** Builds the authority over the project at `root`. */
export const createLocalAuthority = (root: string): ResolvedAuthority => ({
  mode: LOOP_MODE.LOCAL,
  label: LOOP_MODE.LOCAL,
  ...AUTHORITY_DISPLAY[LOOP_MODE.LOCAL],
  ...localLoopOperations(root),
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
