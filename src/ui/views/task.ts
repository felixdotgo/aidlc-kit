/**
 * Task detail views: composes the pure panels (./task-panels.ts) over a loaded model
 * (../task-detail.ts) into the page, the side-panel fragment and the live region.
 */
import type { WorkflowState } from "../../model.js";
import { readUiState } from "../data.js";
import { escapeHtml } from "../http.js";
import { authorityOf } from "../authority-factory.js";
import type { UiOptions } from "../options.js";
import { loadTaskDetail, type TaskDetailModel } from "../task-detail.js";
import { CLIENT_SCRIPT, LIVE_REGION } from "../ui-constants.js";
import { closedAtText, feedbackPill, gatePill, phaseStepper, riskPill, statusPill } from "./components.js";
import { liveRegion, pageHead, pageScripts, renderHeader, renderModals, reviewQueue } from "./layout.js";
import {
  approveModal, approvePanel, artifactsPanel, containersPanel, decisionsPanel, detailsPanel, drawerCta, evidencePanel, feedbackPanel, gatePanel,
  handoffPanel, liveLogPanel, pendingFeedbackPanel, timelinePanel, workItemsPanel,
} from "./task-panels.js";

export { durationText, renderContainersPanel, shortContainerName } from "./task-panels.js";

/** Task id as a copy-to-clipboard button (handled by the delegated `[data-copy]` click in common.js). */
export const copyIdButton = (id: string): string =>
  `<button type="button" class="ad-copy" data-copy="${escapeHtml(id)}" title="Copy task ID" aria-label="Copy task ID ${escapeHtml(id)}"><code>${escapeHtml(id)}</code><svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="5" width="8.5" height="8.5" rx="1.5"/><path d="M10.5 5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5H5"/></svg></button>`;

/** Title, status pills and phase stepper at the top of the body. */
const bodyHeader = (model: TaskDetailModel): string => {
  const { task, pending } = model;
  const closedAt = closedAtText(task.status, task.phase);
  return `<h1 class="ad-page-title">${escapeHtml(task.title)}</h1>
<div class="ad-page-sub">${copyIdButton(task.id)}${statusPill(task.status, Boolean(task.handoff))}${gatePill(task.gate)}${riskPill(task.risk)}${feedbackPill(pending.length)}</div>
${phaseStepper(task.phase, task.gate, task.status, Boolean(task.handoff))}
${closedAt ? `<div class="is-size-7 has-text-grey mt-2">${closedAt}</div>` : ""}`;
};

/**
 * Task detail body shared by the full page (`detail` live region), the side panel (`fragment`,
 * `drawer` live region), and `/api/live`. Pure over the loaded model. Keyed panels (`id`/`data-key`)
 * let the client morph them in place: open artifacts, typed feedback, and the live log survive updates.
 */
export const renderTaskBody = (model: TaskDetailModel): string => {
  const body = `${drawerCta(model)}${bodyHeader(model)}
${model.fragment ? liveLogPanel(model) : ""}
<div class="columns is-desktop">
  <div class="column is-8-desktop">
    ${handoffPanel(model)}
    ${pendingFeedbackPanel(model)}
    ${gatePanel(model)}
    ${feedbackPanel(model)}
    ${approvePanel(model)}
    ${artifactsPanel(model)}
    ${decisionsPanel(model)}
    ${workItemsPanel(model)}
    ${containersPanel(model)}
    ${timelinePanel(model)}
    ${evidencePanel(model)}
    ${model.fragment ? "" : liveLogPanel(model)}
  </div>
  <aside class="column is-4-desktop">
    <div class="ad-sticky">
      ${detailsPanel(model)}
    </div>
  </aside>
</div>`;
  return model.fragment ? body : `${body}${approveModal(model)}`;
};

/** Loads and renders a task's detail body; undefined when the task does not exist. */
export const renderTaskDetailBody = async (
  options: UiOptions,
  state: WorkflowState,
  id: string,
  fragment: boolean,
  maxAgeMs = 0,
): Promise<{ task: TaskDetailModel["task"]; html: string } | undefined> => {
  const model = await loadTaskDetail(options, state, id, fragment, maxAgeMs);
  return model ? { task: model.task, html: renderTaskBody(model) } : undefined;
};

export const taskNotFound = (options: UiOptions, id: string): string =>
  `<div class="ad-empty"><div class="ad-empty-icon" aria-hidden="true">🔍</div><h2>Task not found</h2><p><code>${escapeHtml(id)}</code> is not in the ${authorityOf(options).mode} canonical state.</p><a class="button" href="/">← Back to dashboard</a></div>`;
export const drawerNotFound = (id: string): string => `<p class="has-text-danger">Task not found: ${escapeHtml(id)}</p>`;

export const renderTaskDetail = async (options: UiOptions, id: string, fragment = false): Promise<string> => {
  const state = await readUiState(options);
  const rendered = await renderTaskDetailBody(options, state, id, fragment);
  if (fragment) return rendered ? rendered.html : drawerNotFound(id);
  const reviews = reviewQueue(state);
  if (!rendered) return `${pageHead("Task not found · Loop")}${renderHeader(options.root, authorityOf(options).mode, reviews)}<main class="section ad-main"><div class="container is-fluid">${taskNotFound(options, id)}</div></main>${renderModals()}${pageScripts(CLIENT_SCRIPT.COMMON)}</body></html>`;
  return `${pageHead(`${rendered.task.title} · Loop`, rendered.task.id)}
${renderHeader(options.root, authorityOf(options).mode, reviews, rendered.task.id)}
<main class="section ad-main">
  <div class="container is-fluid">
    <a class="ad-breadcrumb" href="/">← Dashboard</a>
    ${liveRegion(LIVE_REGION.DETAIL, rendered.html)}
  </div>
</main>
${renderModals()}
${pageScripts(CLIENT_SCRIPT.COMMON, CLIENT_SCRIPT.DETAIL, CLIENT_SCRIPT.LIVE_LOG)}
</body>
</html>`;
};
