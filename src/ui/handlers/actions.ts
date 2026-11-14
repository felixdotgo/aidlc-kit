/**
 * Handlers of the state-changing POST routes. The three per-task actions (resume, feedback, approve)
 * share one pipeline (`withTask`): parse fields, require a task id, look the task up, refuse a task in
 * the wrong state, run the step, and answer a failing step with 502. Each action holds only its own step.
 */
import { COMMAND_TIMEOUT_MS, ENV, LOOP_MODE, TASK_STATUS, UI_BODY_LIMIT_BYTES, type TaskState } from "../../model.js";
import { activateTask, approveGate, childError, daemonStatus, ensureDaemon, feedbackGate, intakeTask, runNode } from "../daemon.js";
import { readUiState, readUiTask } from "../data.js";
import { HTTP_STATUS, sendJson } from "../http.js";
import { loopArgs, uiMode, type UiOptions } from "../options.js";
import { fieldsOf, TEXT_BODY_LIMIT } from "../request.js";
import type { RouteContext } from "../routing.js";
import { isWaitingAtGate } from "../task-state.js";
import { gateLabel } from "../views/components.js";

type Fields = Record<string, string>;

const NOT_WAITING_AT_GATE = "Task is not waiting at a human gate";

/** A reason the task's current state does not allow the action. */
export interface Refusal {
  status: number;
  error: string;
}

/** One per-task action: which fields it needs, which states it refuses, and its step. */
export interface TaskAction {
  /** Extra required fields, checked after `taskId`: the 400 message of the first missing one. */
  validate?: (fields: Fields) => string | undefined;
  /** The state check once the task exists; a refusal is answered with its status. */
  refuse?: (task: TaskState, fields: Fields, options: UiOptions) => Refusal | undefined;
  /** The step; resolves to the 200 body. Throwing answers 502 with the child's error text. */
  run: (step: { options: UiOptions; task: TaskState; taskId: string; fields: Fields }) => Promise<unknown>;
}

const fail = (res: RouteContext["res"], status: number, error: string): void => sendJson(res, status, { ok: false, error });

/** Wraps a per-task action into a route handler (400 missing field, 404 unknown task, refusal, 502 failing step). */
export const withTask = (action: TaskAction) => async ({ options, req, res }: RouteContext): Promise<void> => {
  const fields = await fieldsOf(req);
  const taskId = fields["taskId"] ?? "";
  if (!taskId.trim()) return fail(res, HTTP_STATUS.BAD_REQUEST, "taskId is required");
  const missing = action.validate?.(fields);
  if (missing) return fail(res, HTTP_STATUS.BAD_REQUEST, missing);
  const task = readUiTask(options, taskId, await readUiState(options));
  if (!task) return fail(res, HTTP_STATUS.NOT_FOUND, `Task not found: ${taskId}`);
  const refusal = action.refuse?.(task, fields, options);
  if (refusal) return fail(res, refusal.status, refusal.error);
  try {
    sendJson(res, HTTP_STATUS.OK, await action.run({ options, task, taskId, fields }));
  } catch (error) {
    fail(res, HTTP_STATUS.BAD_GATEWAY, childError(error));
  }
};

const isFleet = (options: UiOptions): boolean => uiMode(options) === LOOP_MODE.FLEET;

/** Resumes a paused task (local: activate it; fleet: ask the loop entry). */
export const resumeAction: TaskAction = {
  refuse: (task) => {
    if (task.handoff) {
      return { status: HTTP_STATUS.CONFLICT, error: "Task is handed off; follow its handoff actions (state.mjs task next) instead of resuming" };
    }
    if (task.status === TASK_STATUS.BLOCKED_ON_USER) {
      return { status: HTTP_STATUS.CONFLICT, error: "Task is waiting at a human gate; approve it on the task detail page" };
    }
    if (task.status !== TASK_STATUS.PAUSED) {
      return { status: HTTP_STATUS.CONFLICT, error: `Only a paused task can be resumed (status: ${task.status})` };
    }
    return undefined;
  },
  run: async ({ options, taskId }) => {
    const result = isFleet(options)
      ? JSON.parse(await runNode(options.root, loopArgs(options.root, "resume-task", taskId), { timeout: COMMAND_TIMEOUT_MS })) as unknown
      : await activateTask(options.root, taskId);
    return { ok: true, result, daemon: daemonStatus(options.root) };
  },
};

const feedbackOf = (fields: Fields): string => (fields["feedback"] ?? "").trim();
const DEFAULT_FEEDBACK_SOURCE = "Dashboard feedback";

/** Sends human feedback to the loop; the task stays at its gate. Feedback never needs the fleet reviewer credential. */
export const feedbackAction: TaskAction = {
  validate: (fields) => (feedbackOf(fields) ? undefined : "feedback is required"),
  refuse: (task) => (isWaitingAtGate(task) ? undefined : { status: HTTP_STATUS.CONFLICT, error: NOT_WAITING_AT_GATE }),
  run: async ({ options, taskId, fields }) => {
    const feedback = feedbackOf(fields);
    const source = (fields["source"] ?? "").trim() || DEFAULT_FEEDBACK_SOURCE;
    const result = isFleet(options)
      ? JSON.parse(await runNode(options.root, loopArgs(options.root, "feedback", taskId), {
        input: JSON.stringify({ reason: feedback, source }),
        timeout: COMMAND_TIMEOUT_MS,
      })) as unknown
      : await feedbackGate(options.root, taskId, feedback, source);
    return { ok: true, result };
  },
};

const FLEET_APPROVAL_NEEDS_CREDENTIAL = "Fleet approval needs the reviewer credential; "
  + "restart aidlc-kit ui with AIDLC_FLEET_REVIEWER_TOKEN or --reviewer-token-file, or approve from a reviewer terminal";

/** Approves the gate the task waits at (the gate the reviewer saw must still be the current one). */
export const approveAction: TaskAction = {
  validate: (fields) => ((fields["source"] ?? "").trim() ? undefined : "source (approval note) is required"),
  refuse: (task, fields, options) => {
    if (!isWaitingAtGate(task)) return { status: HTTP_STATUS.CONFLICT, error: NOT_WAITING_AT_GATE };
    const shownGate = (fields["gate"] ?? "").trim();
    if (shownGate && shownGate !== task.gate) {
      const moved = `The task moved on: it now waits at ${gateLabel(task.gate)} (${task.gate}), not ${shownGate}. Review it again before approving.`;
      return { status: HTTP_STATUS.CONFLICT, error: moved };
    }
    if (isFleet(options) && !options.reviewerToken) return { status: HTTP_STATUS.FORBIDDEN, error: FLEET_APPROVAL_NEEDS_CREDENTIAL };
    return undefined;
  },
  run: async ({ options, task, taskId, fields }) => {
    const source = fields["source"] ?? "";
    // Fleet: the reviewer credential reaches only this single approve child process.
    const result = isFleet(options)
      ? JSON.parse(await runNode(options.root, loopArgs(options.root, "approve", taskId), {
        input: source,
        timeout: COMMAND_TIMEOUT_MS,
        env: { [ENV.AIDLC_FLEET_REVIEWER_TOKEN]: options.reviewerToken ?? "" },
      })) as unknown
      : await approveGate(options.root, taskId, task.gate, source);
    return { ok: true, result };
  },
};

/** Creates a task from a requirement and starts the loop daemon. */
export const startLoop = async ({ options, req, res }: RouteContext): Promise<void> => {
  const fields = await fieldsOf(req, TEXT_BODY_LIMIT);
  const requirement = fields["requirement"] ?? "";
  const title = (fields["title"] ?? "").trim();
  if (!requirement.trim()) return fail(res, HTTP_STATUS.BAD_REQUEST, "requirement is required");
  if (Buffer.byteLength(requirement) > UI_BODY_LIMIT_BYTES) return fail(res, HTTP_STATUS.BAD_REQUEST, "requirement exceeds 8192 bytes");
  let created: { taskId: string; title: string };
  try {
    created = await intakeTask(options.root, requirement, title || undefined);
  } catch (error) {
    return fail(res, HTTP_STATUS.CONFLICT, childError(error));
  }
  sendJson(res, HTTP_STATUS.CREATED, { ok: true, ...created, daemon: ensureDaemon(options.root) });
};
