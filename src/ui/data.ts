/** Authority-neutral read model: every read goes through the dashboard's `UiAuthority` (see ./authority.ts). */
import { closeSync, constants, openSync, readFileSync } from "node:fs";
import { sep } from "node:path";
import { normalizeProjectRelative } from "../project-path.js";
import { ARTIFACTS, EVIDENCE_KIND, EVIDENCE_RESULT } from "../model.js";
import type { TaskState, WorkflowState } from "../model.js";
import { assertTaskArtifactPath, loadTask } from "../state.js";
import { isTaskDirOf } from "../task-dir.js";
import type { FleetGate, GatePayload } from "./authority.js";
import { authorityOf } from "./authority-factory.js";
import { SAFE_PATH_STATUS, walkNoSymlinks } from "./files.js";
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

/** Position of the task directory in an artifact path (`.agents/data/tasks/<task>/<file>`). */
const ARTIFACT_TASK_SEGMENT = 3;

/**
 * Text of one recorded artifact, or undefined when it cannot be served: the path must stay inside this task's own
 * directory, no component may be a symlink, and the file itself is opened without following a link. An agent that can
 * write the project therefore cannot make the dashboard serve a file from elsewhere on the machine.
 */
const readTaskArtifact = (root: string, id: string, artifactPath: string): string | undefined => {
  let parts: string[];
  try {
    assertTaskArtifactPath(id, artifactPath);
    parts = normalizeProjectRelative(artifactPath, `Invalid artifact path for ${id}: ${artifactPath}`).split(sep);
  } catch { return undefined; }
  if (!isTaskDirOf(parts[ARTIFACT_TASK_SEGMENT] ?? "", id)) return undefined;
  const target = walkNoSymlinks(root, parts);
  if (target.status !== SAFE_PATH_STATUS.OK) return undefined;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(target.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    return readFileSync(descriptor, "utf8");
  } catch { return undefined; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
};

export const artifactPayload = (root: string, id: string, name: string, task: TaskState | undefined = loadTask(root, id)): { ok: boolean; error?: string; name?: string; content?: string } => {
  if (!(ARTIFACTS as readonly string[]).includes(name)) return { ok: false, error: `Unknown artifact: ${name}` };
  if (!task) return { ok: false, error: `Task not found: ${id}` };
  const artifactPath = task.artifacts?.[name as (typeof ARTIFACTS)[number]];
  if (!artifactPath) return { ok: false, error: `Artifact ${name} not recorded for ${id}` };
  const content = readTaskArtifact(root, id, artifactPath);
  return content === undefined ? { ok: false, error: `Artifact ${name} is missing for ${id}` } : { ok: true, name, content };
};
