/**
 * Responsibility: archive record location, serialized record content and the catalog summary of a terminal task.
 */
/** @typedef {import("./types.mjs").Task} Task */
import { digest } from "./shared.mjs";

/** Project-relative path of the archived record of a task. */
export const archiveRecordPath = (/** @type {string} */ id) => `.agents/data/state/archive/${id}.json`;

/** Canonical serialized form of a task record (the bytes that are digested). */
export const taskRecordContent = (/** @type {Task} */ task) => `${JSON.stringify(task, null, 2)}\n`;

/** Catalog summary of a terminal task; `content` is its serialized record. */
export const archivedSummary = (/** @type {Task} */ task, content = taskRecordContent(task)) => ({
  id: task.id,
  title: task.title,
  type: task.type,
  phase: task.phase,
  gate: task.gate,
  status: task.status,
  risk: task.risk,
  areas: task.areas,
  record: archiveRecordPath(task.id),
  digest: digest(content),
  lessonCount: task.lessons?.length ?? 0,
  predecessorTaskId: task.predecessorTaskId,
  successorTaskId: task.successorTaskId,
  createdAt: task.createdAt,
  updatedAt: task.updatedAt
});
