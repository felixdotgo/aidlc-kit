/**
 * Responsibility: the paged, filterable list of task summaries (active tasks and, optionally, archived ones).
 */
/** @typedef {import("./types.mjs").ArchiveSummary} ArchiveSummary */
/** @typedef {import("./types.mjs").Task} Task */
/** @typedef {import("./types.mjs").State} State */
import { SUMMARY_SOURCE } from "../constants/index.mjs";
import { tokens } from "./shared.mjs";

const TASK_LIST_DEFAULT_LIMIT = 20;
const TASK_LIST_MAX_LIMIT = 100;

const summaryOf = (/** @type {Task | ArchiveSummary} */ task, /** @type {string} */ source) => ({
  id: task.id,
  title: task.title,
  phase: task.phase,
  gate: task.gate,
  status: task.status,
  risk: task.risk,
  areas: task.areas,
  updatedAt: task.updatedAt,
  source
});

/** True when every query token occurs among the item's tokens (tokenized once per item). */
const matchesAll = (/** @type {string[]} */ queryTokens, /** @type {{ id: string, title: string, areas: string[] }} */ item) => {
  const itemTokens = new Set(tokens(`${item.id} ${item.title} ${item.areas.join(" ")}`));
  return queryTokens.every((token) => itemTokens.has(token));
};

/** List task summaries. options: includeArchive, query, statuses[], cursor, limit. Returns { items, nextCursor, total }. */
export const listTaskSummaries = (
  /** @type {State} */ state,
  options = /** @type {{ includeArchive?: boolean, query?: string, statuses?: string[], cursor?: number, limit?: number }} */ ({})
) => {
  const active = Object.values(state.tasks).map((task) => summaryOf(task, SUMMARY_SOURCE.ACTIVE));
  const archived = options.includeArchive
    ? Object.values(state.archive ?? {}).map((task) => summaryOf(task, SUMMARY_SOURCE.ARCHIVE))
    : [];
  const queryTokens = tokens(options.query ?? "");
  const statusSet = new Set(options.statuses ?? []);
  const filtered = [...active, ...archived]
    .filter((item) => {
      return (!statusSet.size || statusSet.has(item.status))
        && (!queryTokens.length
          || matchesAll(queryTokens, item));
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const cursor = Math.max(0, options.cursor ?? 0);
  const limit = Math.max(1, Math.min(options.limit ?? TASK_LIST_DEFAULT_LIMIT, TASK_LIST_MAX_LIMIT));
  const items = filtered.slice(cursor, cursor + limit);
  return { items, nextCursor: cursor + items.length < filtered.length ? String(cursor + items.length) : null, total: filtered.length };
};
