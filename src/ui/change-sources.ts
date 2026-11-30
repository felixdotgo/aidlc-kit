/**
 * The change sources behind `taskChanges`: diff collection and the per-source strategies
 * (recorded commits, loop assignment records, the task range, the working tree). Every commit
 * comes from a record, is validated as a hex SHA, and is resolved by ./git.ts before git sees it.
 */
import { readFileSync } from "node:fs";
import { CLAIM_STATUS, ID_PATTERN } from "../model.js";
import type { TaskState } from "../model.js";
import { cutAtFileBoundary, parseNameStatus, parseNumstat, parseUntracked, type ChangedFile } from "./diff-parse.js";
import { SAFE_PATH_STATUS, safeTaskPath, type SafePathResult } from "./files.js";
import { firstParent, gitFailure, resolveCommit, resolveHead, runGit, SHA_PATTERN, type GitResult, type GitSession } from "./git.js";
import { CHANGE_FILE_STATUS, CHANGE_SOURCE, DIFF_WHITESPACE } from "./ui-constants.js";

export const MAX_FILES = 300;
export const MAX_PATCH_BYTES = 1024 * 1024;
/** Total patch bytes the whole-task view renders; further items list files only. */
export const MAX_TASK_PATCH_BYTES = 4 * 1024 * 1024;
/** Diffs between two resolved commits kept for later requests (never a working-tree diff). */
export const DIFF_CACHE_MAX_ENTRIES = 32;
/** Assignment items diffed at the same time within one request. */
export const ITEM_CONCURRENCY = 4;

/** Pseudo item ids for sources without per-item records. */
export const WORKING_TREE_ITEM = "working-tree";
export const INTEGRATION_ITEM = "integration";
export const TASK_RANGE_ITEM = "task";

/** Where a changes payload came from. */
export type ChangeSource = (typeof CHANGE_SOURCE)[keyof typeof CHANGE_SOURCE];
/** `workingTree`: the diff ends at the working tree (uncommitted tracked changes and untracked files included) rather than at `commit`. */
export interface ChangeItem { itemId: string; workerId?: string; commit: string; base?: string; files: ChangedFile[]; patch: string; truncated: boolean; note?: string; patchOmitted?: boolean; workingTree?: true }

/* ---------------------------------------------------------------------------
 * Diff collection
 * ------------------------------------------------------------------------- */

const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "-M"];
/** `?ws=ignore` adds `-w` (`--ignore-all-space`) for that request only. */
const IGNORE_WS_FLAGS = [...DIFF_FLAGS, "-w"];

/** Diff flags for a request, or an error for any `ws` value other than empty or `ignore`. */
export const diffFlags = (ws: string | null | undefined): { flags: string[] } | { error: string } =>
  ws === undefined || ws === null || ws === "" ? { flags: DIFF_FLAGS }
    : ws === DIFF_WHITESPACE.IGNORE ? { flags: IGNORE_WS_FLAGS }
      : { error: "Invalid ws parameter (expected `ignore`)" };

/** A git diff invocation; `cacheKey` is set only when both ends are resolved commits (never for the working tree). */
interface DiffCommand { build: (output: string[]) => string[]; cacheKey?: string }
const CACHE_KEY_SEPARATOR = "\0";
const rangeCacheKey = (root: string, base: string, commit: string, flags: string[]): string => [root, base, commit, ...flags].join(CACHE_KEY_SEPARATOR);
/** `git diff <base> <commit>` between two resolved commits. */
const rangeDiff = (root: string, base: string, commit: string, flags: string[]): DiffCommand => ({
  build: (output) => ["diff", ...flags, ...output, base, commit, "--"],
  cacheKey: rangeCacheKey(root, base, commit, flags),
});
/** A root commit against the empty tree. */
const rootDiff = (root: string, commit: string, flags: string[]): DiffCommand => ({
  build: (output) => ["diff-tree", "-r", "--root", "--no-commit-id", ...flags, ...output, commit, "--"],
  cacheKey: rangeCacheKey(root, "", commit, flags),
});
/** Tracked working-tree changes against a resolved commit (HEAD, or a task's base commit): not cacheable. */
const treeDiff = (commit: string, flags: string[]): DiffCommand => ({ build: (output) => ["diff", ...flags, ...output, commit, "--"] });

interface Collected { files: ChangedFile[]; patch: string; truncated: boolean; note?: string }

/** Least recently used entries of `diffCache` go first once it holds DIFF_CACHE_MAX_ENTRIES. */
const diffCache = new Map<string, Collected>();
const cachedDiff = (key: string): Collected | undefined => {
  const hit = diffCache.get(key);
  if (!hit) return undefined;
  diffCache.delete(key);
  diffCache.set(key, hit);
  return { ...hit, files: [...hit.files] };
};
const rememberDiff = (key: string, collected: Collected): void => {
  diffCache.delete(key);
  diffCache.set(key, collected);
  while (diffCache.size > DIFF_CACHE_MAX_ENTRIES) {
    const oldest = diffCache.keys().next();
    if (oldest.done) break;
    diffCache.delete(oldest.value);
  }
};
/** Test hook: forgets every cached diff. */
export const clearDiffCache = (): void => { diffCache.clear(); };

const collectDiffUncached = async (root: string, command: DiffCommand, extra: ChangedFile[]): Promise<Collected> => {
  const [numstat, names] = await Promise.all([runGit(root, command.build(["--numstat", "-z"])), runGit(root, command.build(["--name-status", "-z"]))]);
  if (!numstat.ok && !numstat.overflow) return { files: [], patch: "", truncated: false, note: gitFailure(numstat, "the diff") };
  if (!names.ok && !names.overflow) return { files: [], patch: "", truncated: false, note: gitFailure(names, "the diff") };
  // Paired by path, not by index: with `-w`, numstat (like the patch) skips files whose
  // only changes are whitespace while name-status still lists them.
  const stats = new Map(parseNumstat(numstat.stdout.toString("utf8")).map((stat) => [stat.path, stat]));
  const tracked: ChangedFile[] = [];
  let withPatch = 0;
  for (const entry of parseNameStatus(names.stdout.toString("utf8"))) {
    const stat = stats.get(entry.path);
    if (stat) withPatch++;
    tracked.push({
      path: entry.path, ...(entry.oldPath !== undefined ? { oldPath: entry.oldPath } : {}), status: entry.status,
      added: stat?.added ?? 0, removed: stat?.removed ?? 0, binary: stat?.binary ?? false, ...(stat ? {} : { whitespaceOnly: true }),
    });
  }
  const all = [...tracked, ...extra];
  let truncated = numstat.overflow || names.overflow || all.length > MAX_FILES;
  const files = all.slice(0, MAX_FILES);
  if (truncated || !withPatch) return { files, patch: "", truncated };
  const patch: GitResult = await runGit(root, command.build(["--patch"]), MAX_PATCH_BYTES);
  if (patch.overflow) { truncated = true; return { files, patch: cutAtFileBoundary(patch.stdout), truncated }; }
  if (!patch.ok) return { files, patch: "", truncated, note: gitFailure(patch, "the patch") };
  return { files, patch: patch.stdout.toString("utf8"), truncated };
};

/**
 * File list (numstat + name-status) and patch, within the file and byte caps. A diff between
 * two resolved commits is remembered (bounded LRU) and answered without running git again;
 * working-tree diffs and failed reads are never cached.
 */
const collectDiff = async (session: GitSession, command: DiffCommand, extra: ChangedFile[] = []): Promise<Collected> => {
  const key = extra.length === 0 ? command.cacheKey : undefined;
  if (key !== undefined) {
    const hit = cachedDiff(key);
    if (hit) return hit;
  }
  const collected = await collectDiffUncached(session.root, command, extra);
  if (key !== undefined && collected.note === undefined) rememberDiff(key, { ...collected, files: [...collected.files] });
  return collected;
};

const MISSING_NOTE = "commit not available in the local repository";

/** One recorded commit diffed against its first parent (empty tree for a root commit). */
export const commitItem = async (session: GitSession, itemId: string, recorded: string, flags: string[], extra: Partial<ChangeItem> = {}): Promise<ChangeItem> => {
  const full = await resolveCommit(session, recorded);
  if (!full) return { itemId, ...extra, commit: recorded, files: [], patch: "", truncated: false, note: MISSING_NOTE };
  const parent = await firstParent(session, full);
  const collected = await collectDiff(session, parent ? rangeDiff(session.root, parent, full, flags) : rootDiff(session.root, full, flags));
  return { itemId, ...extra, commit: full, ...(parent ? { base: parent } : {}), ...collected };
};

/** Runs `work` over `values` with at most `limit` in flight; results keep the input order. */
export const mapBounded = async <T, R>(values: readonly T[], limit: number, work: (value: T) => Promise<R>): Promise<R[]> => {
  const results = new Array<R>(values.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < values.length) {
      const index = next++;
      results[index] = await work(values[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, lane));
  return results;
};

/* ---------------------------------------------------------------------------
 * Sources
 * ------------------------------------------------------------------------- */

export interface AssignmentRecord { itemId?: unknown; workerId?: unknown; state?: unknown; attempt?: unknown; commit?: unknown; baseCommit?: unknown; integrationCommit?: unknown }

const SYMLINK_NOTE = "Assignment records path crosses a symlink; ignored";
const UNREADABLE_NOTE = "Assignment records are unreadable";

/** Maps a symlink-refusing walk to a usable path, a note, or `undefined` when a component is missing. */
const assignmentFile = (found: SafePathResult): { path: string } | { error: string } | undefined => {
  if (found.status === SAFE_PATH_STATUS.OK) return { path: found.path };
  if (found.status === SAFE_PATH_STATUS.MISSING || found.status === SAFE_PATH_STATUS.INVALID_ID) return undefined;
  return { error: found.status === SAFE_PATH_STATUS.SYMLINK ? SYMLINK_NOTE : UNREADABLE_NOTE };
};

/** Local assignment records (read-only): the task's `runtime/assignments.json`.
 * Refuses symlinked path components like `assignmentPath`. */
export const readAssignments = (root: string, taskId: string): { records: AssignmentRecord[] } | { error: string } | undefined => {
  const found = assignmentFile(safeTaskPath(root, taskId, "assignments.json"));
  if (!found) return undefined;
  if ("error" in found) return found;
  const { path } = found;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as { taskId?: unknown; assignments?: unknown };
    if (value?.taskId !== taskId || !Array.isArray(value.assignments)) return { error: "Assignment records are malformed" };
    return { records: value.assignments.filter((entry): entry is AssignmentRecord => entry !== null && typeof entry === "object") };
  } catch {
    return { error: "Assignment records are unreadable" };
  }
};

/** Latest reported or integrated attempt per item, in first-seen order. */
export const latestAssignments = (records: AssignmentRecord[]): AssignmentRecord[] => {
  const latest = new Map<string, AssignmentRecord>();
  for (const record of records) {
    if (typeof record.itemId !== "string" || !ID_PATTERN.test(record.itemId)) continue;
    if (record.state !== CLAIM_STATUS.REPORTED && record.state !== CLAIM_STATUS.INTEGRATED) continue;
    const attempt = (value: AssignmentRecord | undefined): number => Number.isSafeInteger(value?.attempt) ? value!.attempt as number : 0;
    const previous = latest.get(record.itemId);
    if (!previous || attempt(record) >= attempt(previous)) latest.set(record.itemId, record);
  }
  return [...latest.values()];
};

/** A recorded SHA field: absent, a valid hex SHA, or invalid (never passed to git). */
export const recordedSha = (value: unknown): { sha?: string; invalid: boolean } =>
  value === undefined || value === null || value === "" ? { invalid: false }
    : typeof value === "string" && SHA_PATTERN.test(value) ? { sha: value, invalid: false }
      : { invalid: true };

/**
 * Whether an attempt's recorded commits exist in this repository (cheap `rev-parse`s,
 * no diff). When no attempt resolves (worker commits gone after a rewrite) and the task
 * records a base commit, the task range is shown instead of a list of missing commits.
 */
export const assignmentResolves = async (session: GitSession, record: AssignmentRecord): Promise<boolean> => {
  const integration = recordedSha(record.integrationCommit);
  if (integration.sha && await resolveCommit(session, integration.sha)) return true;
  const commit = recordedSha(record.commit);
  const base = recordedSha(record.baseCommit);
  if (!commit.sha || base.invalid || !await resolveCommit(session, commit.sha)) return false;
  return !base.sha || Boolean(await resolveCommit(session, base.sha));
};

export const assignmentItem = async (session: GitSession, record: AssignmentRecord, flags: string[]): Promise<ChangeItem> => {
  const itemId = record.itemId as string;
  const extra: Partial<ChangeItem> = typeof record.workerId === "string" && ID_PATTERN.test(record.workerId) ? { workerId: record.workerId } : {};
  const integration = recordedSha(record.integrationCommit);
  const commit = recordedSha(record.commit);
  const base = recordedSha(record.baseCommit);
  const empty = (note: string, fields: Partial<ChangeItem> = {}): ChangeItem => ({ itemId, ...extra, commit: "", files: [], patch: "", truncated: false, ...fields, note });
  let integrationMissing = false;
  if (integration.sha) {
    const integrated = await commitItem(session, itemId, integration.sha, flags, extra);
    // A rewritten integration branch can drop the recorded commit: fall back to the worker commit.
    if (integrated.note !== MISSING_NOTE || !commit.sha) return integrated;
    integrationMissing = true;
  }
  // An invalid integration commit is ignored (never passed to git); the worker commit is shown instead.
  const fallbackNote = integrationMissing ? "recorded integration commit is not in the local repository; showing the worker commit" : "recorded integration commit is not a valid SHA; showing the worker commit";
  const withNote = (item: ChangeItem): ChangeItem => (integration.invalid || integrationMissing) && !item.note ? { ...item, note: fallbackNote } : item;
  if (commit.invalid || base.invalid) return empty("recorded commit is not a valid SHA; ignored");
  if (!commit.sha) return empty(integration.invalid ? "recorded integration commit is not a valid SHA; ignored" : "no commit recorded for this item");
  if (!base.sha) return withNote(await commitItem(session, itemId, commit.sha, flags, extra));
  const full = await resolveCommit(session, commit.sha);
  const baseFull = await resolveCommit(session, base.sha);
  if (!full || !baseFull) return empty(MISSING_NOTE, { commit: commit.sha, base: base.sha });
  return withNote({ itemId, ...extra, commit: full, base: baseFull, ...await collectDiff(session, rangeDiff(session.root, baseFull, full, flags)) });
};

/** Assignment items of `records`, diffed with bounded concurrency, in record order. */
export const assignmentItems = (session: GitSession, records: AssignmentRecord[], flags: string[]): Promise<ChangeItem[]> =>
  mapBounded(records, ITEM_CONCURRENCY, (record) => assignmentItem(session, record, flags));

/** Untracked files of the working tree (listed without content), or a git failure note. */
const untrackedFiles = async (root: string): Promise<{ files: ChangedFile[]; overflow: boolean } | { error: string }> => {
  const status = await runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!status.ok && !status.overflow) return { error: gitFailure(status, "the working tree") };
  return { files: parseUntracked(status.stdout.toString("utf8")).map((path) => ({ path, status: CHANGE_FILE_STATUS.UNTRACKED, added: 0, removed: 0, binary: false })), overflow: status.overflow };
};

export const workingTreeItem = async (session: GitSession, flags: string[]): Promise<ChangeItem> => {
  const head = await resolveHead(session);
  const untracked = await untrackedFiles(session.root);
  if ("error" in untracked) return { itemId: WORKING_TREE_ITEM, commit: head ?? "", files: [], patch: "", truncated: false, note: untracked.error };
  if (!head) {
    const truncated = untracked.overflow || untracked.files.length > MAX_FILES;
    return { itemId: WORKING_TREE_ITEM, commit: "", files: untracked.files.slice(0, MAX_FILES), patch: "", truncated, note: "the repository has no commits yet; only untracked files are listed" };
  }
  const collected = await collectDiff(session, treeDiff(head, flags), untracked.files);
  return { itemId: WORKING_TREE_ITEM, commit: head, workingTree: true, ...collected, truncated: collected.truncated || untracked.overflow };
};

const TASK_RANGE_NOTE = "task range from the task's base commit; may include commits made outside this task";
const NO_RANGE_CHANGES_NOTE = "no changes since the task's base commit";

/**
 * The `task` item of the `task-range` source: `baseCommit` → `finalCommit` once the task
 * is done, otherwise `baseCommit` → HEAD plus the working tree (`git diff <base> --`
 * covers committed and uncommitted tracked changes in one patch; untracked files are
 * listed). Returns a fallback reason instead when the base commit cannot be used.
 */
export const taskRangeItem = async (session: GitSession, task: TaskState, flags: string[]): Promise<{ item: ChangeItem } | { fallback: string }> => {
  const base = recordedSha(task.baseCommit);
  if (base.invalid) return { fallback: "recorded base commit is not a valid SHA" };
  if (!base.sha) return { fallback: "no base commit recorded for this task" };
  const baseFull = await resolveCommit(session, base.sha);
  if (!baseFull) return { fallback: "recorded base commit is not in the local repository" };
  const final = recordedSha(task.finalCommit);
  const finalFull = final.sha ? await resolveCommit(session, final.sha) : undefined;
  const finalNote = final.invalid ? "recorded final commit is not a valid SHA; showing HEAD and the working tree"
    : final.sha && !finalFull ? "recorded final commit is not in the local repository; showing HEAD and the working tree" : undefined;
  const item = (fields: Partial<ChangeItem> & Pick<ChangeItem, "commit"> & Collected): ChangeItem => {
    // A git failure note stands alone; otherwise describe the range (or its emptiness).
    const rangeNote = fields.note ? undefined : fields.files.length ? `${TASK_RANGE_NOTE}${fields.workingTree ? "; working tree included" : ""}` : NO_RANGE_CHANGES_NOTE;
    const note = [fields.note, finalNote, rangeNote].filter((part): part is string => Boolean(part)).join("; ");
    return { itemId: TASK_RANGE_ITEM, base: baseFull, ...fields, note };
  };
  if (finalFull) return { item: item({ commit: finalFull, ...await collectDiff(session, rangeDiff(session.root, baseFull, finalFull, flags)) }) };
  const head = await resolveHead(session);
  if (!head) return { fallback: "HEAD is not a commit" };
  const untracked = await untrackedFiles(session.root);
  if ("error" in untracked) return { item: item({ commit: head, workingTree: true, files: [], patch: "", truncated: false, note: untracked.error }) };
  const collected = await collectDiff(session, treeDiff(baseFull, flags), untracked.files);
  return { item: item({ commit: head, workingTree: true, ...collected, truncated: collected.truncated || untracked.overflow }) };
};
