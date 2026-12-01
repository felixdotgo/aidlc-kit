/**
 * Loop authority ports and the flows both authorities share: intake and task resume are written once over injected primitives.
 *
 * @typedef {object} LoopRunner What both `local` and `fleet` authorities do.
 * @property {string} mode The LOOP_MODE value; for display only.
 * @property {() => Promise<object[]>} listActionable Loop-owned tasks whose nextAction is run_phase (oldest first).
 * @property {(args: { taskId: string, signal?: AbortSignal, cancelSignal?: AbortSignal, onEvent?: Function }) => Promise<object>} runTask
 *   One supervised run until a gate, block, pause, completion or stop (the loop daemon's contract).
 * @property {(args: { requirement: string, taskId?: string, title?: string, deriveModel?: boolean }) => Promise<object>} intake
 *   Create a loop-owned task without running it.
 * @property {(taskId: string) => Promise<object>} resumeTask Re-activate a paused task.
 * @property {(taskId: string, options?: { onEvent?: Function }) => Promise<object>} status The printable status of one task.
 * @property {() => Promise<void>} prepare Mode-specific start-up work (local env loading, fleet preflight).
 * @property {ReviewPort} [review] Present only when the authority supports dashboard review.
 *
 * @typedef {object} ReviewPort Dashboard read models and decisions.
 * @property {() => Promise<object[]>} listTasks
 * @property {(taskId: string) => Promise<object>} getTask
 * @property {(taskId: string) => Promise<object>} gate
 * @property {(args: { taskId: string, source: string, reviewerToken: string }) => Promise<object>} approve
 * @property {(args: { taskId: string, reason: string, source: string }) => Promise<object>} feedback
 *
 * @typedef {object} IntakePrimitives What an authority supplies to the shared intake.
 * @property {(taskId: string) => Promise<object | null>} readTask
 * @property {(args: { taskId: string, title: string }) => Promise<void>} createTask
 * @property {() => Promise<string[]>} listTakenIds Task ids that a generated id must not collide with.
 * @property {(args: { taskId: string }) => void} [assertIntakeAllowed] Throws when this authority refuses a new intake.
 *
 * @typedef {object} ResumePrimitives What an authority supplies to the shared resume.
 * @property {(taskId: string) => Promise<object | null>} readTask
 * @property {(taskId: string) => Promise<object>} activate Move the task back to active.
 */
import { existsSync, lstatSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { explainFleetConflict } from "./loop-holder.mjs";
import { prepareLoopIntake } from "./loop-intake.mjs";
import { normalizeTitle } from "./store.mjs";
import { resolveTaskRuntimeRead, taskDirNames, taskDirPath, taskRuntimeDir } from "./task-runtime.mjs";
import { taskIdOfDirName } from "./core/paths.mjs";
import { ID_PATTERN, REQUIREMENT_MAX_BYTES, TASK_STATUS } from "./constants/index.mjs";

const INTAKE_FILES = ["intake.json", "requirement.md"];
const FALLBACK_TASK_ID = "loop-task";
const TASK_ID_SLUG_MAX = 120;

/** Sort order for actionable tasks: oldest `updatedAt` first, then by id. */
export const byUpdatedAt = (a, b) => String(a.updatedAt ?? "").localeCompare(String(b.updatedAt ?? "")) || a.id.localeCompare(b.id);

/** The directory holding the per-task directories of a project. */
export const tasksDir = (root) => join(root, ".agents", "data", "tasks");

/** The intake record written by `prepareLoopIntake`, or null. */
export function readIntakeRecord(root, taskId) {
  if (!ID_PATTERN.test(taskId ?? "")) return null;
  const path = resolveTaskRuntimeRead(root, taskId, "intake.json");
  try {
    if (!lstatSync(path).isFile()) return null;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/** Turn a failed lifecycle child process into an Error carrying its (explained) message. */
export const stateError = (error) => {
  const stderr = String(error?.stderr ?? "").trim();
  try {
    const parsed = JSON.parse(stderr);
    if (parsed?.error?.message) return new Error(explainFleetConflict(parsed.error.message));
  } catch {
    /* not JSON */
  }
  return stderr ? new Error(explainFleetConflict(stderr.split("\n").filter(Boolean).at(-1))) : error;
};

/** Pick a unique, case-insensitive task id for an intake that did not name one. */
const uniqueTaskId = (root, slug, takenIds) => {
  const dirs = taskDirNames(root).flatMap((name) => [name, taskIdOfDirName(name)]);
  const existing = new Set([...takenIds, ...dirs].map((id) => id.toLowerCase()));
  const base = slug.slice(0, TASK_ID_SLUG_MAX).replace(/-+$/, "") || FALLBACK_TASK_ID;
  let taskId = slug;
  for (let suffix = 2; existing.has(taskId.toLowerCase()); suffix += 1) taskId = `${base}-${suffix}`;
  return taskId;
};

/** Remove a file, ignoring only "already gone". */
const unlinkIfPresent = (path) => {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
};

/** Remove an empty directory; a non-empty or missing one is left alone. */
const rmdirQuietly = (path) => {
  try {
    rmdirSync(path);
  } catch {
    /* not empty or already gone */
  }
};

/** Run intake and roll back the intake files this call created when no task came into being. */
const guardedIntake = async (root, taskId, readTask, body) => {
  const files = INTAKE_FILES.map((name) => resolveTaskRuntimeRead(root, taskId, name));
  const preexisting = files.map((path) => existsSync(path));
  const runtimeExisted = existsSync(taskRuntimeDir(root, taskId));
  try {
    return await body();
  } catch (error) {
    if (!(await readTask(taskId))) {
      files.forEach((path, index) => {
        if (!preexisting[index]) unlinkIfPresent(path);
      });
      if (!runtimeExisted) rmdirQuietly(taskRuntimeDir(root, taskId));
      rmdirQuietly(taskDirPath(root, taskId));
    }
    throw error;
  }
};

const validRequirement = (requirement) => {
  if (typeof requirement !== "string" || !requirement.trim() || Buffer.byteLength(requirement) > REQUIREMENT_MAX_BYTES) {
    throw new Error("Requirement must contain 1–8192 bytes");
  }
};

/**
 * Create a loop-owned task without running it: the same steps for every authority.
 * @param {{ root: string, mode: string, deriveIdentity: (requirement: string, deriveModel: boolean) => Promise<{ slug: string, title: string }>,
 *   primitives: IntakePrimitives }} context
 * @param {{ requirement: string, taskId?: string, title?: string, deriveModel?: boolean }} input
 */
export async function runIntake({ root, mode, deriveIdentity, primitives }, { requirement, taskId: requested, title: requestedTitle, deriveModel = false }) {
  validRequirement(requirement);
  const identity = await deriveIdentity(requirement, deriveModel);
  const taskId = requested || uniqueTaskId(root, identity.slug, await primitives.listTakenIds());
  if (!ID_PATTERN.test(taskId)) throw new Error("Valid task ID required");
  const title = typeof requestedTitle === "string" && requestedTitle.trim() ? normalizeTitle(requestedTitle) : identity.title;
  primitives.assertIntakeAllowed?.({ taskId });
  const { readTask, createTask } = primitives;
  await guardedIntake(root, taskId, readTask, () => prepareLoopIntake({ root, taskId, requirement, title, authority: mode, readTask, createTask }));
  return { ok: true, taskId, title, authority: mode };
}

/**
 * Re-activate a paused task that has no handoff.
 * @param {string} taskId
 * @param {ResumePrimitives} primitives
 */
export async function resumeLoopTask(taskId, { readTask, activate }) {
  const task = await readTask(taskId);
  if (!task) throw new Error(`Unknown task: ${taskId}`);
  if (task.status !== TASK_STATUS.PAUSED || task.handoff) {
    throw new Error(`Only a paused task without a handoff can be resumed (status: ${task.status})`);
  }
  return activate(taskId);
}
