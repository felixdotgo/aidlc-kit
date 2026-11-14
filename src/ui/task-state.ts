/** Predicates over a task's lifecycle state shared by the dashboard's routes, data reads and views. */
import { GATE, TASK_STATUS } from "../model.js";

/** Whether the task is waiting at a human gate. */
export const isWaitingAtGate = (task: { status: string; gate: string }): boolean =>
  task.status === TASK_STATUS.BLOCKED_ON_USER && task.gate !== GATE.NONE;
