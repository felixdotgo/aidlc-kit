/**
 * Code changes of one task for `/tasks/:id/changes` and `/api/tasks/:id/changes`.
 *
 * Requests carry only a task id, an optional item id, and an optional whitespace mode
 * (`ws=ignore`, validated against a fixed list). Every commit comes from a record (the
 * task's `baseCommit`/`finalCommit`, local assignments, or the fleet gate snapshot), is
 * validated as a hex SHA and resolved with `rev-parse --verify` before git ever sees it;
 * no URL value reaches git.
 *
 * One source order for every mode:
 *   1. `fleet`        — fleet mode only: the gate snapshot's integration commit;
 *   2. `assignments`  — local mode: loop assignment records, when at least one reported
 *                       or integrated attempt still resolves to a commit in this repository
 *                       (records whose commits are all gone are still shown, with notes,
 *                       when the task has no base commit to fall back to);
 *   3. `task-range`   — any mode, when the task records a `baseCommit`: one item `task`
 *                       diffing `baseCommit` against `finalCommit` (task done) or against
 *                       HEAD plus the working tree (task still open);
 *   4. `working-tree` — tracked changes against HEAD plus untracked files (old tasks
 *                       without a base commit, or a base commit that no longer resolves);
 *   5. `none`         — no git repository.
 * A source that cannot be used falls through to the next one with a payload note.
 *
 * This module is the entry point; git execution lives in ./git.ts, the `-z` parsers in
 * ./diff-parse.ts, and the source strategies in ./change-sources.ts (re-exported here).
 */
import { ID_PATTERN } from "../model.js";
import type { TaskState, WorkflowState } from "../model.js";
import { authorityOf } from "./authority-factory.js";
import {
  assignmentItems, assignmentResolves, commitItem, diffFlags, INTEGRATION_ITEM, latestAssignments, MAX_TASK_PATCH_BYTES, readAssignments, recordedSha,
  taskRangeItem, TASK_RANGE_ITEM, workingTreeItem, WORKING_TREE_ITEM, type ChangeItem, type ChangeSource,
} from "./change-sources.js";
import { readUiState, readUiTask } from "./data.js";
import { GIT_REV_PARSE_MAX_BUFFER, gitSession, resolveCommit, runGit } from "./git.js";
import { HTTP_STATUS } from "./http.js";
import type { UiOptions } from "./options.js";
import { CHANGE_SOURCE } from "./ui-constants.js";

export { ID_PATTERN };
export { SHA_PATTERN } from "./git.js";
export type { ChangedFile } from "./diff-parse.js";
export { INTEGRATION_ITEM, MAX_FILES, MAX_PATCH_BYTES, MAX_TASK_PATCH_BYTES, TASK_RANGE_ITEM, WORKING_TREE_ITEM, type ChangeItem, type ChangeSource } from "./change-sources.js";

export interface ChangesPayload { ok: true; source: ChangeSource; items: ChangeItem[]; note?: string }
export type ChangesResult =
  | { status: typeof HTTP_STATUS.OK; payload: ChangesPayload; task: TaskState; state: WorkflowState }
  | { status: typeof HTTP_STATUS.BAD_REQUEST | typeof HTTP_STATUS.NOT_FOUND; payload: { ok: false; error: string } };
/** Request options beyond the ids: `ws` is the raw `?ws=` query value (only `ignore` is accepted). */
export interface ChangesQuery { ws?: string | null }

/* ---------------------------------------------------------------------------
 * Entry point
 * ------------------------------------------------------------------------- */

/**
 * Whole-task budget: keep patches until MAX_TASK_PATCH_BYTES is spent (the focused
 * item is always kept and counted first); the rest list their files only and are
 * marked `patchOmitted` so the page can load them one at a time.
 */
export const capTaskPatch = (items: ChangeItem[], focus: string | null): ChangeItem[] => {
  let budget = MAX_TASK_PATCH_BYTES;
  const omitted = new Set<ChangeItem>();
  const order = [...items].sort((left, right) => Number(right.itemId === focus) - Number(left.itemId === focus));
  for (const item of order) {
    const size = Buffer.byteLength(item.patch);
    if (item.itemId !== focus && size > budget) omitted.add(item);
    else budget -= size;
  }
  return items.map((item) => omitted.has(item)
    ? { ...item, patch: "", patchOmitted: true }
    : item);
};

/**
 * Changes of `taskId` (optionally one item). 400 for a malformed id or `ws` value, 404 for
 * an unknown task or item; git problems are reported as notes inside a 200 payload, never
 * as a 500. `focusItem` is the page's selected item (kept in full by `capTaskPatch`).
 */
export const taskChanges = async (options: UiOptions, taskId: string, itemId: string | null, known?: WorkflowState, focusItem: string | null = null, query: ChangesQuery = {}): Promise<ChangesResult> => {
  if (!ID_PATTERN.test(taskId)) return { status: HTTP_STATUS.BAD_REQUEST, payload: { ok: false, error: "Invalid task id" } };
  if (itemId !== null && !ID_PATTERN.test(itemId)) return { status: HTTP_STATUS.BAD_REQUEST, payload: { ok: false, error: "Invalid item id" } };
  const diff = diffFlags(query.ws);
  if ("error" in diff) return { status: HTTP_STATUS.BAD_REQUEST, payload: { ok: false, error: diff.error } };
  const { flags } = diff;
  const state = known ?? await readUiState(options);
  const task = readUiTask(options, taskId, state);
  if (!task) return { status: HTTP_STATUS.NOT_FOUND, payload: { ok: false, error: `Task not found: ${taskId}` } };
  const root = options.root;
  /** Commit resolution is memoized for this request only. */
  const session = gitSession(root);
  const done = (payload: Omit<ChangesPayload, "ok">): ChangesResult => {
    if (itemId !== null && !payload.items.some((item) => item.itemId === itemId)) return { status: HTTP_STATUS.NOT_FOUND, payload: { ok: false, error: `Item not found: ${itemId}` } };
    return { status: HTTP_STATUS.OK, payload: { ok: true, ...payload }, task, state };
  };
  const joinNotes = (...parts: Array<string | undefined>): string | undefined => { const kept = parts.filter((part): part is string => Boolean(part)); return kept.length ? kept.join("; ") : undefined; };

  const repo = await runGit(root, ["rev-parse", "--is-inside-work-tree"], GIT_REV_PARSE_MAX_BUFFER);
  if (!repo.ok || repo.stdout.toString("utf8").trim() !== "true") {
    const note = repo.missing ? "git is not available" : repo.timedOut ? "git timed out" : "the project is not a git repository";
    if (itemId !== null) return { status: HTTP_STATUS.NOT_FOUND, payload: { ok: false, error: `Item not found: ${itemId}` } };
    return done({ source: CHANGE_SOURCE.NONE, items: [], note });
  }

  /** Sources 3 and 4: the task range when the task records a usable base commit, else the working tree. `reason` explains why the earlier source was skipped. */
  const rangeOrWorkingTree = async (reason: string | undefined): Promise<ChangesResult> => {
    let fallback = reason;
    if (task.baseCommit !== undefined && task.baseCommit !== "") {
      const range = await taskRangeItem(session, task, flags);
      if ("item" in range) {
        if (itemId !== null && itemId !== TASK_RANGE_ITEM) return done({ source: CHANGE_SOURCE.TASK_RANGE, items: [] });
        const note = joinNotes(fallback, fallback ? "showing the task range instead" : undefined);
        return done({ source: CHANGE_SOURCE.TASK_RANGE, items: [range.item], ...(note ? { note } : {}) });
      }
      fallback = joinNotes(fallback, range.fallback);
    }
    if (itemId !== null && itemId !== WORKING_TREE_ITEM) return done({ source: CHANGE_SOURCE.WORKING_TREE, items: [] });
    const note = joinNotes(fallback, fallback ? "showing the working tree instead" : undefined);
    return done({ source: CHANGE_SOURCE.WORKING_TREE, items: [await workingTreeItem(session, flags)], ...(note ? { note } : {}) });
  };

  const reviewSnapshotCommit = authorityOf(options).integrationCommit;
  if (reviewSnapshotCommit) {
    let recorded: unknown;
    let note = "No integration commit in the current review snapshot yet (it is recorded at the code review gate)";
    try { recorded = await reviewSnapshotCommit(taskId); }
    catch { note = "The fleet review snapshot is unavailable"; }
    const sha = recordedSha(recorded);
    if (sha.invalid) return done({ source: CHANGE_SOURCE.FLEET, items: [], note: "The snapshot's integration commit is not a valid SHA; ignored" });
    if (!sha.sha) {
      // Before the gate (or without a snapshot) the task range stands in; tasks without a base commit keep the plain note.
      if (task.baseCommit) return rangeOrWorkingTree(note);
      return done({ source: CHANGE_SOURCE.FLEET, items: [], note });
    }
    // An integration commit the local repository does not have (not fetched yet, or gone) falls to the task range too.
    if (task.baseCommit && !(await resolveCommit(session, sha.sha))) return rangeOrWorkingTree("The snapshot's integration commit is not in the local repository");
    if (itemId !== null && itemId !== INTEGRATION_ITEM) return done({ source: CHANGE_SOURCE.FLEET, items: [] });
    return done({ source: CHANGE_SOURCE.FLEET, items: [await commitItem(session, INTEGRATION_ITEM, sha.sha, flags)] });
  }

  const records = readAssignments(root, taskId);
  const latest = records && "records" in records ? latestAssignments(records.records) : [];
  const hasRange = task.baseCommit !== undefined && task.baseCommit !== "";
  let resolvable = !hasRange && latest.length > 0;
  for (const record of latest) { if (resolvable) break; resolvable = await assignmentResolves(session, record); }
  if (resolvable) {
    const wanted = itemId === null ? latest : latest.filter((record) => record.itemId === itemId);
    const items = await assignmentItems(session, wanted, flags);
    return done({ source: CHANGE_SOURCE.ASSIGNMENTS, items: itemId === null ? capTaskPatch(items, focusItem) : items });
  }
  const reason = records && "error" in records ? records.error
    : latest.length ? "No reported or integrated assignment commit of this task is in the local repository"
      : records ? "No reported or integrated assignments for this task yet"
        : undefined;
  return rangeOrWorkingTree(reason);
};
