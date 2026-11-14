/** Authority-neutral read model: every read goes through the dashboard's `UiAuthority` (see ./authority.ts). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACTS, EVIDENCE_KIND, EVIDENCE_RESULT } from "../model.js";
import type { TaskState, WorkflowState } from "../model.js";
import { assertTaskArtifactPath, loadTask } from "../state.js";
import type { FleetGate, GatePayload } from "./authority.js";
import { authorityOf } from "./authority-factory.js";
import { HUMAN_GATES } from "./gate-info.js";
import type { UiOptions } from "./options.js";
import { isWaitingAtGate } from "./task-state.js";

const FEEDBACK_DETAIL = new RegExp(`^Cancelled gate wait at (${HUMAN_GATES.join("|")}): `);

/** Feedback entries not yet followed by a passing approval of that gate
 * (mirrors `pendingFeedback` in the installed `loop-runtime.mjs`). */
export const pendingFeedback = (task: Pick<TaskState, "evidence">): Array<{ gate: string; text: string; recordedAt: string }> => {
  const pending: Array<{ gate: string; text: string; recordedAt: string }> = [];
  task.evidence.forEach((entry, index) => {
    if (entry.kind !== EVIDENCE_KIND.DIAGNOSTIC || typeof entry.detail !== "string") return;
    const match = FEEDBACK_DETAIL.exec(entry.detail);
    if (!match) return;
    const gate = match[1] ?? "";
    const approvedAfter = task.evidence.slice(index + 1).some((later) => later.kind === EVIDENCE_KIND.APPROVAL && later.result === EVIDENCE_RESULT.PASS && later.gate === gate);
    if (!approvedAfter) pending.push({ gate, text: entry.detail.slice(match[0].length), recordedAt: entry.recordedAt });
  });
  return pending;
};

/** Reads the workflow state through the dashboard's authority; `maxAgeMs` lets live polling share one recent read. */
export const readUiState = (options: UiOptions, maxAgeMs = 0): Promise<WorkflowState> => authorityOf(options).readState(maxAgeMs);
export const readUiTask = (options: UiOptions, id: string, state: WorkflowState): TaskState | undefined => authorityOf(options).readTask(id, state);

export type { FleetGate };

export const taskGatePayload = async (options: UiOptions, id: string, known?: WorkflowState, maxAgeMs = 0): Promise<GatePayload> => {
  const state = known ?? await readUiState(options, maxAgeMs);
  const task = readUiTask(options, id, state);
  if (!task) return { ok: false, error: `Task not found: ${id}` };
  if (!isWaitingAtGate(task)) return { ok: false, error: "Task is not waiting at a human gate" };
  return authorityOf(options).gate(task, state, maxAgeMs);
};

export const artifactPayload = (root: string, id: string, name: string, task: TaskState | undefined = loadTask(root, id)): { ok: boolean; error?: string; name?: string; content?: string } => {
  if (!(ARTIFACTS as readonly string[]).includes(name)) return { ok: false, error: `Unknown artifact: ${name}` };
  if (!task) return { ok: false, error: `Task not found: ${id}` };
  const artifactPath = task.artifacts?.[name as (typeof ARTIFACTS)[number]];
  if (!artifactPath) return { ok: false, error: `Artifact ${name} not recorded for ${id}` };
  assertTaskArtifactPath(id, artifactPath);
  try {
    return { ok: true, name, content: readFileSync(join(root, artifactPath), "utf8") };
  } catch {
    return { ok: false, error: `Artifact ${name} is missing for ${id}` };
  }
};
