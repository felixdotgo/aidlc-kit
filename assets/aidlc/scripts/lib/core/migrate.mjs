/**
 * Responsibility: all legacy and upgrade support: schema v1-v3 to current state migration and legacy G2 wait stamping/predicates.
 * Legacy behaviour is kept exactly; this module only isolates it.
 */
/** @typedef {import("./types.mjs").ArchiveSummary} ArchiveSummary */
/** @typedef {import("./types.mjs").Task} Task */
/** @typedef {import("./types.mjs").State} State */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GATE, PHASE, SETTLED_ITEM_STATUSES, STATE_SCHEMA_VERSION, TASK_STATUS } from "../constants/index.mjs";
import { assertNoSymlinkPath, writeProjection } from "../fs-safe.mjs";
import { archivedSummary, taskRecordContent } from "./archive.mjs";
import { hasReview, hasVerification } from "./evidence.mjs";
import { rebuildLessonIndex } from "./lessons.mjs";
import { loadState, saveState } from "./persist.mjs";
import { terminal } from "./shared.mjs";
import { validateState } from "./validate.mjs";

/** `source` recorded on a legacy G2 wait marker stamped by the schema v4 migration. */
export const legacyG2WaitSource = "schema-v4-migration";

/** True when the task waits at G2 with every item settled, passing verification and a passing review. */
const waitsAtCompletedG2 = (/** @type {Task} */ task) => {
  return task.phase === PHASE.BUILD
    && task.gate === GATE.G2_CODEREVIEW
    && task.status === TASK_STATUS.BLOCKED_ON_USER
    && task.tasks.every((item) => SETTLED_ITEM_STATUSES.includes(item.status))
    && hasVerification(task)
    && hasReview(task);
};

/** Stamp a legacy G2 wait marker on every task that already waits at a completed G2; returns the stamped ids. */
export const stampLegacyG2Waits = (/** @type {State} */ state) => {
  const stamped = [];
  for (const task of Object.values(state.tasks)) {
    if (task.legacyG2Wait !== undefined) continue;
    if (!waitsAtCompletedG2(task)) continue;
    task.legacyG2Wait = { migratedAt: task.updatedAt, source: legacyG2WaitSource };
    stamped.push(task.id);
  }
  return stamped;
};

/** True for a task carrying a legacy G2 wait marker that still waits at a completed G2. */
export const isLegacyG2Wait = (/** @type {Task} */ task) => task.legacyG2Wait !== undefined && waitsAtCompletedG2(task);

/** Write the archive record files of migrated terminal tasks; an existing different record is a conflict. */
const writeMigratedRecords = (/** @type {string} */ root, /** @type {{ path: string, content: string }[]} */ records) => {
  for (const record of records) {
    assertNoSymlinkPath(root, record.path);
    const path = join(resolve(root), record.path);
    if (existsSync(path)) {
      if (readFileSync(path, "utf8") !== record.content) throw new Error(`Archived task record conflicts: ${record.path}`);
    } else {
      writeProjection(path, record.content);
    }
  }
};

/** Build the current-schema state from a legacy one; terminal tasks become archive summaries plus record contents. */
const upgradeLegacyState = (/** @type {State} */ state) => {
  const next = /** @type {Required<State>} */ ({ schemaVersion: STATE_SCHEMA_VERSION, tasks: {}, archive: {} });
  const records = /** @type {{ path: string, content: string }[]} */ ([]);
  for (const task of Object.values(state.tasks)) {
    if (!terminal(task)) {
      next.tasks[task.id] = task;
    } else {
      const content = taskRecordContent(task);
      const summary = archivedSummary(task, content);
      next.archive[task.id] = summary;
      records.push({ path: summary.record, content });
    }
  }
  for (const item of Object.values(state.archive ?? {})) next.archive[item.id] = item;
  return { next, records };
};

/** Migrate a legacy state to the current schema, persisting it and rebuilding the lesson index. */
export const migrateState = (/** @type {string} */ root, state = loadState(root)) => {
  if (state.schemaVersion === STATE_SCHEMA_VERSION) return { migrated: false, archived: [], stamped: [] };
  const { next, records } = upgradeLegacyState(state);
  const stamped = stampLegacyG2Waits(next);
  validateState(next);
  writeMigratedRecords(root, records);
  saveState(root, next);
  rebuildLessonIndex(root, next);
  return { migrated: true, archived: Object.keys(next.archive), stamped };
};
