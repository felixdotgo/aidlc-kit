/**
 * `/tasks/:id/changes`: a task's code changes, rendered server-side (every diff line
 * and file name escaped) so the page works without JavaScript; `changes.js` only
 * filters items in place, scrolls to files, and applies the diff display settings
 * (`diffWrap` toggles `is-wrapped` on the diff containers; `diffIgnoreWs` reloads
 * with `?ws=ignore`, which the server maps to `git diff -w`).
 */
import { ID_PATTERN, INTEGRATION_ITEM, MAX_FILES, MAX_PATCH_BYTES, MAX_TASK_PATCH_BYTES, TASK_RANGE_ITEM, taskChanges, WORKING_TREE_ITEM, type ChangedFile, type ChangeItem, type ChangesPayload, type ChangesQuery } from "../changes.js";
import { CHANGE_FILE_STATUS, CHANGE_SOURCE, DIFF_SIDE, DIFF_WHITESPACE, CLIENT_SCRIPT } from "../ui-constants.js";
import { readUiState } from "../data.js";
import { escapeHtml, HTTP_STATUS } from "../http.js";
import { UI_BODY_LIMIT_BYTES } from "../../model.js";
import { isWaitingAtGate } from "../task-state.js";
import { authorityOf } from "../authority-factory.js";
import type { UiOptions } from "../options.js";
import { gatePill, statusPill } from "./components.js";
import { pageHead, pageScripts, renderHeader, renderModals, reviewQueue } from "./layout.js";

/** Link to a task's changes page (task detail, G2 gate panel, side panel). */
export const changesHref = (taskId: string): string => `/tasks/${encodeURIComponent(taskId)}/changes`;

const SOURCE_LABEL: Record<ChangesPayload["source"], string> = {
  [CHANGE_SOURCE.ASSIGNMENTS]: "loop assignments",
  [CHANGE_SOURCE.FLEET]: "fleet review snapshot",
  [CHANGE_SOURCE.TASK_RANGE]: "task range",
  [CHANGE_SOURCE.WORKING_TREE]: "working tree",
  [CHANGE_SOURCE.NONE]: "unavailable",
};

const STATUS_TONE: Record<string, string> = {
  [CHANGE_FILE_STATUS.ADDED]: "is-success",
  [CHANGE_FILE_STATUS.DELETED]: "is-danger",
  [CHANGE_FILE_STATUS.MODIFIED]: "is-info",
  [CHANGE_FILE_STATUS.RENAMED]: "is-link",
  [CHANGE_FILE_STATUS.COPIED]: "is-link",
  [CHANGE_FILE_STATUS.UNTRACKED]: "is-warning",
};

const statusBadge = (status: string): string => `<span class="ad-pill ad-diff-status ${STATUS_TONE[status] ?? ""}" title="${escapeHtml(status)}">${escapeHtml(status)}</span>`;

const short = (sha: string): string => sha.slice(0, 7);

/** `task` item: `base <short> → <short>` once the task is done, `base <short> → HEAD + working tree` while open. */
const itemTitle = (item: ChangeItem): string =>
  item.itemId === WORKING_TREE_ITEM ? "Working tree (uncommitted, not task-scoped)"
    : item.itemId === INTEGRATION_ITEM ? "Integration commit"
      : item.itemId === TASK_RANGE_ITEM ? `Task range · base ${short(item.base ?? "")} → ${item.workingTree ? "HEAD + working tree" : short(item.commit)}`
        : `Item · ${item.itemId}`;

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const ADDED_MARK = "+";
const REMOVED_MARK = "-";
const CONTEXT_MARK = " ";

const lineClass = (line: string, inHunk: boolean): string =>
  line.startsWith("@@") ? "ad-diff-hunk"
    : !inHunk && (line.startsWith("+++ ") || line.startsWith("--- ") || line === "+++" || line === "---") ? "ad-diff-meta"
      : line.startsWith(ADDED_MARK) ? "ad-diff-add"
        : line.startsWith(REMOVED_MARK) ? "ad-diff-del"
          : line.startsWith(CONTEXT_MARK) || line === "" ? "ad-diff-ctx"
            : "ad-diff-meta";

/** Splits a unified patch into per-file sections (each starts at `diff --git`). */
export const patchSections = (patch: string): string[][] => {
  const sections: string[][] = [];
  const lines = patch.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    if (line.startsWith("diff --git ") || !sections.length) sections.push([]);
    sections[sections.length - 1]!.push(line);
  }
  return sections;
};

/** A diff line's position in the file it belongs to. */
export interface DiffLineRef { line: number; side: (typeof DIFF_SIDE)[keyof typeof DIFF_SIDE] }

/** Walks a file's patch lines, tracking old/new line numbers from the `@@ -a,b +c,d @@` headers. Lines before any hunk header (truncated patch, file metadata) and `\ No newline` markers get none. */
export const numberDiffLines = (lines: string[]): Array<DiffLineRef | undefined> => {
  let oldNo: number | undefined;
  let newNo: number | undefined;
  return lines.map((line) => {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      return undefined;
    }
    if (oldNo === undefined || newNo === undefined) return undefined;
    if (line.startsWith(ADDED_MARK)) return { line: newNo++, side: DIFF_SIDE.NEW };
    if (line.startsWith(REMOVED_MARK)) return { line: oldNo++, side: DIFF_SIDE.OLD };
    if (line.startsWith(CONTEXT_MARK) || line === "") {
      oldNo++;
      return { line: newNo++, side: DIFF_SIDE.NEW };
    }
    return undefined;
  });
};

const gutter = (ref: DiffLineRef | undefined, path: string, commentable: boolean): string => {
  if (!ref) return '<span class="ad-diff-num" aria-hidden="true"></span>';
  const where = `${ref.side === DIFF_SIDE.OLD ? "removed line " : "line "}${ref.line}`;
  return commentable
    ? `<button type="button" class="ad-diff-num is-commentable" data-diff-note aria-label="${escapeHtml(`Add note on ${path}, ${where}`)}">${ref.line}</button>`
    : `<span class="ad-diff-num" aria-hidden="true">${ref.line}</span>`;
};

const renderLines = (lines: string[], path: string, commentable: boolean): string => {
  const refs = numberDiffLines(lines);
  let inHunk = false;
  const rows = lines.map((line, index) => {
    if (line.startsWith("@@")) inHunk = true;
    const ref = refs[index];
    const attrs = ref ? ` data-path="${escapeHtml(path)}" data-line="${ref.line}" data-side="${ref.side}"` : "";
    return `<div class="ad-diff-line ${lineClass(line, inHunk)}"${attrs}>${gutter(ref, path, commentable)}<span class="ad-diff-text">${escapeHtml(line)}</span></div>`;
  });
  return `<div class="ad-diff" role="presentation">${rows.join("")}</div>`;
};

const fileBody = (file: ChangedFile, section: string[] | undefined, truncated: boolean, omitted: boolean, commentable: boolean): string => {
  if (file.status === CHANGE_FILE_STATUS.UNTRACKED) return '<p class="ad-diff-note">Untracked file: not in git yet, content not shown.</p>';
  if (file.binary) return '<p class="ad-diff-note">Binary file changed.</p>';
  if (file.whitespaceOnly) return '<p class="ad-diff-note">Whitespace-only changes (hidden while whitespace is ignored).</p>';
  if (!section && omitted) return '<p class="ad-diff-note">Diff not loaded in the whole-task view: select this item to see it.</p>';
  if (!section) return `<p class="ad-diff-note">${truncated ? "Diff not shown: the patch exceeds the display limit." : "No textual changes."}</p>`;
  const changed = section.some((line) => line.startsWith("@@"));
  const diff = renderLines(section, file.path, commentable);
  return changed ? diff : `${diff}<p class="ad-diff-note">No textual changes (mode or metadata only).</p>`;
};

const renderItem = (item: ChangeItem, index: number, hidden: boolean, commentable: boolean): string => {
  const sections = patchSections(item.patch);
  const added = item.files.reduce((sum, file) => sum + file.added, 0);
  const removed = item.files.reduce((sum, file) => sum + file.removed, 0);
  const anchor = (fileIndex: number): string => `c-${index}-${fileIndex}`;
  const commit = item.commit ? `<code title="${escapeHtml(item.commit)}">${escapeHtml(item.commit.slice(0, 12))}</code>${item.workingTree ? " + working tree" : ""}` : "";
  const base = item.base ? `<code title="${escapeHtml(item.base)}">${escapeHtml(item.base.slice(0, 12))}</code> → ` : "";
  const worker = item.workerId ? `<span class="ad-pill is-ghost" title="worker">${escapeHtml(item.workerId)}</span>` : "";
  const banner = item.patchOmitted
    ? `<div class="ad-callout is-info ad-changes-banner" data-changes-omitted><span aria-hidden="true">ℹ</span><span>Patch omitted: the whole-task view shows at most ${MAX_TASK_PATCH_BYTES / (1024 * 1024)} MiB of diff. Select this item to see it.</span></div>`
    : item.truncated
    ? `<div class="ad-callout ad-changes-banner" data-changes-truncated><span aria-hidden="true">⚠</span><span>Diff truncated: this item exceeds the display limit (${MAX_FILES} files or ${MAX_PATCH_BYTES / (1024 * 1024)} MiB of patch). ${item.commit ? `Inspect it locally with <code>git show ${escapeHtml(item.commit)}</code>.` : "Inspect it locally with git."}</span></div>`
    : "";
  const note = item.note ? `<div class="ad-callout is-info ad-changes-banner" data-changes-note><span aria-hidden="true">ℹ</span><span>${escapeHtml(item.note)}</span></div>` : "";
  const list = item.files.length
    ? `<ul>${item.files.map((file, fileIndex) => `<li><a href="#${anchor(fileIndex)}" data-changes-file>${statusBadge(file.status)}<span class="ad-diff-path" title="${escapeHtml(file.oldPath ? `${file.oldPath} → ${file.path}` : file.path)}">${escapeHtml(file.path)}</span>${file.binary ? '<span class="ad-diff-stat">binary</span>' : file.whitespaceOnly ? '<span class="ad-diff-stat">whitespace</span>' : file.status === CHANGE_FILE_STATUS.UNTRACKED ? "" : `<span class="ad-diff-stat"><span class="ad-diff-plus">+${file.added}</span> <span class="ad-diff-minus">−${file.removed}</span></span>`}</a></li>`).join("")}</ul>`
    : '<p class="ad-empty-line">No changed files.</p>';
  // Untracked and whitespace-only files never have a patch section; the others keep git's order.
  let sectionIndex = 0;
  const blocks = item.files.map((file, fileIndex) => {
    const section = file.status === CHANGE_FILE_STATUS.UNTRACKED || file.whitespaceOnly ? undefined : sections[sectionIndex++];
    const head = `${statusBadge(file.status)}<code class="ad-diff-path">${file.oldPath ? `${escapeHtml(file.oldPath)} → ` : ""}${escapeHtml(file.path)}</code>`;
    return `<article class="ad-diff-file" id="${anchor(fileIndex)}"><header class="ad-diff-file-head">${head}</header>${fileBody(file, section, item.truncated, Boolean(item.patchOmitted), commentable)}</article>`;
  }).join("");
  return `<section class="ad-panel ad-changes-item" data-change-item="${escapeHtml(item.itemId)}"${item.patchOmitted ? " data-patch-omitted" : ""}${hidden ? " hidden" : ""}>
  <header class="ad-panel-head"><h2>${escapeHtml(itemTitle(item))}</h2>${worker}<span class="ad-changes-commit">${base}${commit}</span><span class="ad-count ad-panel-tools">${item.files.length} file${item.files.length === 1 ? "" : "s"} · +${added} −${removed}</span></header>
  <div class="ad-panel-body is-flush">
    ${banner}${note}
    <div class="ad-changes">
      <nav class="ad-changes-files" aria-label="Changed files">${list}</nav>
      <div class="ad-changes-diff is-wrapped">${blocks || '<p class="ad-empty-line">Nothing to show.</p>'}</div>
    </div>
  </div>
</section>`;
};

/** Sticky bar for line-anchored feedback; only rendered while the task waits at a gate. `changes-feedback.js` drives it. */
const feedbackBar = (taskId: string): string => `<div class="ad-feedback-bar" data-feedback-bar data-task-id="${escapeHtml(taskId)}" data-body-limit="${UI_BODY_LIMIT_BYTES}" role="region" aria-label="Review feedback">
  <span class="ad-feedback-count" data-feedback-count></span>
  <label class="is-sr-only" for="changes-feedback-general">General note (optional)</label>
  <textarea id="changes-feedback-general" class="textarea is-small ad-feedback-general" rows="1" placeholder="General note (optional)" data-feedback-general></textarea>
  <span class="ad-feedback-status" role="status" data-feedback-status></span>
  <button type="button" class="button is-small is-link" data-feedback-send disabled>Send feedback</button>
</div>`;

const errorPage = (options: UiOptions, title: string, message: string, reviews: ReturnType<typeof reviewQueue>): string =>
  `${pageHead(`${title} · Loop`)}${renderHeader(options.root, authorityOf(options).mode, reviews)}<main class="section ad-main"><div class="container is-fluid"><div class="ad-empty"><div class="ad-empty-icon" aria-hidden="true">🔍</div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(message)}</p><a class="button" href="/">← Back to dashboard</a></div></div></main>${renderModals()}${pageScripts(CLIENT_SCRIPT.COMMON)}</body></html>`;

/** Diff display styles the page needs beyond dashboard.css: `is-wrapped` is toggled by changes.js from the `diffWrap` setting. */
/** The full changes page and its HTTP status (400 malformed id or `ws` value, 404 unknown task/item). */
export const renderChangesPage = async (options: UiOptions, taskId: string, itemId: string | null, query: ChangesQuery = {}): Promise<{ status: number; html: string }> => {
  const state = await readUiState(options);
  const reviews = reviewQueue(state);
  if (itemId !== null && !ID_PATTERN.test(itemId)) return { status: HTTP_STATUS.BAD_REQUEST, html: errorPage(options, "Invalid request", "Invalid item id", reviews) };
  // The page always renders every item; `?item=` only selects which one is visible.
  const result = await taskChanges(options, taskId, null, state, itemId, query);
  if (result.status !== HTTP_STATUS.OK) return { status: result.status, html: errorPage(options, result.status === HTTP_STATUS.BAD_REQUEST ? "Invalid request" : "Task not found", result.payload.error, reviews) };
  const { payload, task } = result;
  if (itemId !== null && !payload.items.some((item) => item.itemId === itemId)) return { status: HTTP_STATUS.NOT_FOUND, html: errorPage(options, "Item not found", `No changes recorded for item ${itemId}`, reviews) };
  const taskHref = `/tasks/${encodeURIComponent(task.id)}`;
  const itemOptions = payload.items.map((item) => `<option value="${escapeHtml(item.itemId)}"${item.itemId === itemId ? " selected" : ""}>${escapeHtml(itemTitle(item))}${item.workerId ? ` · ${escapeHtml(item.workerId)}` : ""}</option>`).join("");
  const ignoreWs = query.ws === DIFF_WHITESPACE.IGNORE;
  const selector = payload.items.length > 1 || itemId !== null
    ? `<form class="ad-changes-form" method="get" action="${changesHref(task.id)}" data-changes-form>
      <label class="label is-small mb-0" for="changes-item">Show</label>
      <div class="select is-small"><select id="changes-item" name="item" data-changes-select><option value=""${itemId === null ? " selected" : ""}>Whole task</option>${itemOptions}</select></div>${ignoreWs ? '<input type="hidden" name="ws" value="ignore">' : ""}
      <button type="submit" class="button is-small" data-changes-submit>Apply</button>
    </form>`
    : "";
  // Display options need JavaScript (they live in localStorage); changes.js reveals them.
  const displayOptions = payload.items.length
    ? `<span class="ad-changes-options" data-changes-options hidden>
      <label><input type="checkbox" data-changes-wrap checked> Wrap lines</label>
      <label><input type="checkbox" data-changes-ws${ignoreWs ? " checked" : ""}> Ignore whitespace</label>
    </span>`
    : "";
  const toolbar = selector || displayOptions ? `<div class="ad-changes-toolbar">${selector}${displayOptions}</div>` : "";
  const note = payload.note ? `<div class="ad-callout is-info ad-changes-banner" data-changes-note><span aria-hidden="true">ℹ</span><span>${escapeHtml(payload.note)}</span></div>` : "";
  const commentable = isWaitingAtGate(task) && payload.items.length > 0;
  const items = payload.items.length
    ? payload.items.map((item, index) => renderItem(item, index, itemId !== null && item.itemId !== itemId, commentable)).join("\n")
    : '<div class="ad-empty"><div class="ad-empty-icon" aria-hidden="true">∅</div><h2>No changes to show</h2><p>No commits are recorded for this task yet.</p></div>';
  const html = `${pageHead(`Changes · ${task.title} · Loop`, task.id)}
${renderHeader(options.root, authorityOf(options).mode, reviews, task.id)}
<main class="section ad-main">
  <div class="container is-fluid">
    <a class="ad-breadcrumb" href="${taskHref}">← Task</a>
    <h1 class="ad-page-title">Changes · ${escapeHtml(task.title)}</h1>
    <div class="ad-page-sub"><code>${escapeHtml(task.id)}</code>${statusPill(task.status, Boolean(task.handoff))}${gatePill(task.gate)}<span class="ad-pill is-ghost" data-changes-source="${payload.source}" title="where these changes come from">source · ${escapeHtml(SOURCE_LABEL[payload.source])}</span><a class="button is-small ml-auto" href="${taskHref}">Back to task</a></div>
    ${note}
    ${toolbar}
    ${items}
    ${commentable ? feedbackBar(task.id) : ""}
  </div>
</main>
${renderModals()}
${pageScripts(CLIENT_SCRIPT.COMMON, CLIENT_SCRIPT.CHANGES, CLIENT_SCRIPT.CHANGES_FEEDBACK, CLIENT_SCRIPT.LIVE_LOG)}
</body>
</html>`;
  return { status: HTTP_STATUS.OK, html };
};
