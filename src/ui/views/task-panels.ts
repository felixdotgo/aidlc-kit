/**
 * The panels of the task detail body: each one is a pure `(model) => html` function
 * over a loaded `TaskDetailModel` (see ../task-detail.ts), so rendering never does I/O.
 */
import { ARTIFACTS, GATE, ITEM_STATUS } from "../../model.js";
import type { ContainerEntry } from "../containers.js";
import { GATE_ARTIFACT } from "../gate-info.js";
import { escapeHtml } from "../http.js";
import { markdownToHtml } from "../markdown.js";
import { buildTimeline, type TaskDetailModel, type TimelineEntry } from "../task-detail.js";
import { LOG_LINES } from "../ui-constants.js";
import { changesHref } from "./changes.js";
import {
  DECISION_TONE, GATE_LABELS, gateLabel, ITEM_TONE, pill, relativeTime, renderGateViewHtml, RESULT_TONE, riskPill, statusPill,
} from "./components.js";

/** A titled keyed panel; `flush` drops the body padding (tables and lists). */
export const panel = (title: string, body: string, extra = "", flush = false): string =>
  [
    `<section class="ad-panel" data-key="panel:${escapeHtml(title)}">`,
    `<header class="ad-panel-head"><h2>${escapeHtml(title)}</h2>${extra}</header>`,
    `<div class="ad-panel-body${flush ? " is-flush" : ""}">${body}</div>`,
    "</section>",
  ].join("");

const table = (head: string[], rows: string[], empty: string): string => rows.length
  ? [
    `<table class="table ad-table is-fullwidth"><thead><tr>${head.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>`,
    `<tbody>${rows.join("\n")}</tbody></table>`,
  ].join("")
  : `<p class="ad-empty-line">${escapeHtml(empty)}</p>`;

/* ---------------------------------------------------------------------------
 * Containers panel (worker containers recorded under the task's runtime data)
 * ------------------------------------------------------------------------- */

const UUID_PATTERN = /([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const MS_PER_SECOND = 1000;

/** `aidlc-worker-3f2a1b9c-…` → `3f2a1b9c`; names without a uuid are shown whole. */
export const shortContainerName = (name: string): string => UUID_PATTERN.exec(name)?.[1] ?? name;

/** Whole seconds as `4s`, `3m 12s`, or `1h 05m`. */
export const formatSeconds = (total: number): string => {
  const seconds = Math.max(0, Math.round(total));
  if (seconds < SECONDS_PER_MINUTE) return `${seconds}s`;
  if (seconds < SECONDS_PER_HOUR) return `${Math.floor(seconds / SECONDS_PER_MINUTE)}m ${String(seconds % SECONDS_PER_MINUTE).padStart(2, "0")}s`;
  const minutes = Math.floor((seconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  return `${Math.floor(seconds / SECONDS_PER_HOUR)}h ${String(minutes).padStart(2, "0")}m`;
};

/** `endedAt - startedAt` as `4s`, `3m 12s`, or `1h 05m`; empty when either timestamp is unusable. */
export const durationText = (startedAt: string | undefined, endedAt: string | undefined): string => {
  const start = Date.parse(startedAt ?? "");
  const end = Date.parse(endedAt ?? "");
  if (Number.isNaN(start) || Number.isNaN(end)) return "";
  return formatSeconds((end - start) / MS_PER_SECOND);
};

const containerStatusPill = (entry: ContainerEntry): string => {
  if (entry.running) return pill("running", "is-success is-live", "the container is running");
  if (!entry.endedAt) return pill("unknown", "is-warning", "no end recorded and docker does not list the container");
  if (entry.exitCode === null || entry.exitCode === undefined) {
    return pill("signal", "is-warning", "ended without an exit code (signal or finalized)");
  }
  return pill(`exited ${entry.exitCode}`, entry.exitCode === 0 ? "is-ghost" : "is-danger", `exit code ${entry.exitCode}`);
};

const containerLogButton = (entry: ContainerEntry): string => entry.local
  ? [
    `<button type="button" class="button is-small" data-container-log="${escapeHtml(entry.assignmentId)}"`,
    ` data-container-name="${escapeHtml(entry.name)}" data-container-running="${entry.running ? "1" : "0"}"`,
    ` title="Show the raw container output">Log</button>`,
  ].join("")
  : `<button type="button" class="button is-small" disabled title="log is on another host">Log</button>`;

const containerRow = (entry: ContainerEntry): string => {
  const hostNote = entry.local || !entry.host
    ? ""
    : `<div class="is-size-7 has-text-grey" title="recorded on another host">${escapeHtml(entry.host)}</div>`;
  const agentNote = entry.agent ? `<div class="has-text-grey">${escapeHtml(entry.agent)}</div>` : "";
  const durationNote = entry.endedAt ? `<div title="duration">${escapeHtml(durationText(entry.startedAt, entry.endedAt))}</div>` : "";
  return `<tr data-key="container:${escapeHtml(entry.name)}:${escapeHtml(String(entry.turn ?? ""))}">
      <td><code title="${escapeHtml(entry.name)}">${escapeHtml(shortContainerName(entry.name))}</code>${hostNote}</td>
      <td class="is-size-7">${escapeHtml(entry.workerId ?? "")}${agentNote}</td>
      <td><code>${escapeHtml(entry.itemId ?? "")}</code></td>
      <td class="is-size-7">${entry.turn === undefined ? "" : escapeHtml(String(entry.turn))}</td>
      <td>${containerStatusPill(entry)}</td>
      <td class="is-size-7 has-text-grey">${relativeTime(entry.startedAt)}${durationNote}</td>
      <td>${containerLogButton(entry)}</td>
    </tr>`;
};

const CONTAINER_COLUMNS = ["container", "worker", "item", "turn", "status", "started", ""];
const NO_CONTAINERS_NOTE = "Containers appear here while the loop builds the task's work items; "
  + "a task driven from the terminal without the loop never starts any.";

/** The viewer is client-owned (detail.js): live updates never morph inside it, so an open log survives polling. */
const CONTAINER_LOG_VIEWER = `<section class="ad-terminal ad-container-log" id="container-log" data-live-ignore hidden>
    <div class="ad-terminal-head"><strong>Container log</strong><span class="ad-log-state" data-container-log-name></span><span class="ad-log-state" data-container-log-state></span>
      <div class="ad-terminal-tools"><button type="button" data-container-follow aria-pressed="true" title="Re-fetch the tail while the container runs">Follow</button><button type="button" data-container-close>Close</button></div>
    </div>
    <pre class="log-panel" data-container-log-body role="log" aria-live="off"></pre>
  </section>`;

/** The Containers panel: a table of the task's recorded worker containers (newest first) and the log viewer. */
export const renderContainersPanel = (entries: ContainerEntry[], docker: "ok" | "unavailable"): string => {
  const rows = [...entries].reverse().map(containerRow);
  const headCells = CONTAINER_COLUMNS.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const tableHtml = rows.length
    ? `<table class="table ad-table is-fullwidth"><thead><tr>${headCells}</tr></thead><tbody>${rows.join("\n")}</tbody></table>`
    : `<div class="ad-empty-line"><p>No worker containers recorded for this task</p><p class="is-size-7 mt-1">${NO_CONTAINERS_NOTE}</p></div>`;
  const dockerOk = docker === "ok";
  const dockerPill = pill(
    `docker · ${docker}`,
    dockerOk ? "is-ghost" : "is-warning",
    dockerOk ? "docker ps answers; running state is live" : "docker did not answer; running state follows the index only",
    false,
  );
  const tools = `<span class="ad-panel-tools">${dockerPill}<span class="ad-count">${entries.length}</span></span>`;
  return panel("Containers", tableHtml + CONTAINER_LOG_VIEWER, tools, true);
};

/** The Containers panel of the full page ("" for the side-panel fragment). */
export const containersPanel = (model: TaskDetailModel): string =>
  model.containers ? renderContainersPanel(model.containers.entries, model.containers.docker) : "";

/* ---------------------------------------------------------------------------
 * Gate, feedback and approval panels
 * ------------------------------------------------------------------------- */

/** The shared shell of a single-line gate-view panel. */
const gateShell = (tone: string, head: string, body: string): string =>
  `<section class="ad-panel ${tone}" data-key="gate-view"><header class="ad-panel-head">${head}</header><div class="ad-panel-body">${body}</div></section>`;

/** At code review the reviewer needs the diff: link the changes page from the gate panel. */
const gateChangesLink = (model: TaskDetailModel): string => model.task.gate === GATE.G2_CODEREVIEW
  ? `<p class="mt-3"><a class="button is-small is-link is-light" href="${changesHref(model.task.id)}" data-changes-link="gate">View code changes →</a></p>`
  : "";

const failingGatePanel = (model: TaskDetailModel, problems: string[]): string => {
  const { task } = model;
  return `<section class="ad-panel is-danger" data-key="gate-view">
        <header class="ad-panel-head"><span aria-hidden="true">⚠</span><h2>${escapeHtml(gateLabel(task.gate))} · gate check failing</h2><span class="ad-pill is-danger ad-panel-tools">${escapeHtml(task.gate)}</span></header>
        <div class="ad-panel-body">
          <p class="mb-3">The task waits at this gate, but its structural checks no longer pass. Approval will be rejected until these are fixed:</p>
          <ul class="ad-plain-list">${problems.map((problem) => `<li>${pill("ERROR", "is-danger")} ${escapeHtml(problem)}</li>`).join("")}</ul>
          <p class="is-size-7 has-text-grey mt-3">Re-check with <code>node .agents/aidlc/scripts/gate-check.mjs ${escapeHtml(task.id)} --gate ${escapeHtml(task.gate)}</code>.</p>
        </div>
      </section>`;
};

/** The gate under review: structured view, fleet snapshot, a notice, or the failing structural checks. */
export const gatePanel = (model: TaskDetailModel): string => {
  const { task, gate } = model;
  switch (gate.kind) {
    case "view": return renderGateViewHtml(gate.view, gateChangesLink(model));
    case "snapshot": {
      const head = `<h2>${escapeHtml(gateLabel(task.gate))} · review snapshot</h2><span class="ad-pill is-ghost ad-panel-tools">${escapeHtml(gate.snapshot.id ?? "")}</span>`;
      const body = `<div class="content artifact">${markdownToHtml(gate.snapshot.reviewText ?? "")}</div>${gateChangesLink(model)}`;
      return gateShell("is-warning", head, body);
    }
    case "unavailable":
      return gateShell("is-warning", `<h2>${escapeHtml(gateLabel(task.gate))}</h2>`, `<p>${escapeHtml(gate.error ?? "No review snapshot yet")}</p>`);
    case "failing": return failingGatePanel(model, gate.problems);
    default: return "";
  }
};

/**
 * Pending feedback: `Cancelled gate wait` evidence with no later approval of that gate. While the task is
 * active the lead is revising for it; while it waits again, the reviewer should check the revision reflects it.
 */
export const pendingFeedbackPanel = (model: TaskDetailModel): string => {
  const { fragment, pending, waiting } = model;
  if (fragment || !pending.length) return "";
  const note = waiting
    ? "This gate was re-presented after human feedback. Check that the review artifact reflects it before approving; approving records the feedback as handled."
    : "The task stays at its gate. The loop lead is revising the review artifact for this feedback and will re-present the same gate.";
  const items = pending.map((entry) => {
    const gatePill = pill(gateLabel(entry.gate), "is-info", `gate: ${entry.gate}`, false);
    return `<li>${gatePill} ${escapeHtml(entry.text)} <span class="is-size-7 has-text-grey">· ${relativeTime(entry.recordedAt)}</span></li>`;
  });
  return `<section class="ad-panel is-info" id="feedback-pending-panel">
        <header class="ad-panel-head"><h2>Feedback pending</h2><span class="ad-pill is-info ad-panel-tools">${pending.length}</span></header>
        <div class="ad-panel-body">
          <p class="mb-2">${note}</p>
          <ul class="ad-plain-list">${items.join("")}</ul>
        </div>
      </section>`;
};

/** Feedback never needs the fleet reviewer credential (it never approves), so it renders in both modes. */
export const feedbackPanel = (model: TaskDetailModel): string => {
  const { fragment, task, waiting } = model;
  if (fragment || !waiting) return "";
  return `<section class="ad-panel is-info" id="feedback-panel" data-gate="${escapeHtml(task.gate)}" data-gate-label="${escapeHtml(gateLabel(task.gate))}">
        <header class="ad-panel-head"><h2>Feedback · ${escapeHtml(gateLabel(task.gate))}</h2><span class="ad-pill is-ghost ad-panel-tools">stays at this gate</span></header>
        <div class="ad-panel-body">
          <p class="mb-2">Not ready to approve? Send guidance back to the loop. The task stays at <strong>${escapeHtml(gateLabel(task.gate))}</strong>; the lead revises the review artifact and re-presents this gate.</p>
          <div class="field">
            <label class="label is-small" for="feedback">Feedback <span class="has-text-grey has-text-weight-normal">(required, sent to the loop lead)</span></label>
            <div class="control"><textarea id="feedback" class="textarea" rows="3" placeholder="e.g. the scope misses the fleet path; split item B; the assumption about X is wrong"></textarea></div>
          </div>
          <div class="is-flex is-align-items-center" style="gap:0.75rem">
            <button id="feedback-button" class="button is-info">✎ Send feedback (stay at gate)</button>
            <span id="feedback-result" class="help m-0" role="status"></span>
          </div>
        </div>
      </section>`;
};

const approvalCredentialPanel = (model: TaskDetailModel): string => {
  const { task } = model;
  return `<section class="ad-panel" id="approve-panel">
        <header class="ad-panel-head"><h2>Approve · ${escapeHtml(gateLabel(task.gate))}</h2><span class="ad-pill is-ghost ad-panel-tools">${escapeHtml(task.gate)}</span></header>
        <div class="ad-panel-body">
          <p class="mb-2">This dashboard has no fleet reviewer credential. Approve from a reviewer terminal, or restart <code>aidlc-kit ui</code> with <code>AIDLC_FLEET_REVIEWER_TOKEN</code> or <code>--reviewer-token-file</code>. Feedback above needs no reviewer credential.</p>
          <pre class="is-size-7">node .agents/aidlc/scripts/remote-state.mjs gate inbox
node .agents/aidlc/scripts/remote-state.mjs gate approve ${escapeHtml(task.id)} --snapshot &lt;snapshot-id&gt; --source "&lt;explicit approval&gt;"</pre>
        </div>
      </section>`;
};

const approvePendingWarning = (count: number): string => count
  ? `<p class="help is-warning mb-3" id="approve-pending-warning">⚠ ${count} feedback item${count === 1 ? "" : "s"} still pending — make sure the revised review addresses ${count === 1 ? "it" : "them"} before approving.</p>`
  : "";

/** The approve form (or, in fleet mode without a credential, the instructions to approve elsewhere). */
export const approvePanel = (model: TaskDetailModel): string => {
  const { fragment, task, waiting, approvalUnavailable, pending } = model;
  if (fragment || !waiting) return "";
  if (approvalUnavailable) return approvalCredentialPanel(model);
  return `<section class="ad-panel is-success" id="approve-panel" data-gate="${escapeHtml(task.gate)}" data-gate-label="${escapeHtml(gateLabel(task.gate))}">
        <header class="ad-panel-head"><h2>Approve · ${escapeHtml(gateLabel(task.gate))}</h2><span class="ad-pill is-ghost ad-panel-tools">${escapeHtml(task.gate)}</span></header>
        <div class="ad-panel-body">
          <p class="mb-2">Approving moves the task to the next phase. To request changes instead, use <strong>Feedback</strong> above — the note below is provenance only, not guidance for the loop.</p>
          ${approvePendingWarning(pending.length)}
          <div class="field">
            <label class="label is-small" for="source">Approval note <span class="has-text-grey has-text-weight-normal">(required, recorded as provenance)</span></label>
            <div class="control"><textarea id="source" class="textarea" rows="2" placeholder="e.g. reviewed intent and scope — ok"></textarea></div>
          </div>
          <div class="is-flex is-align-items-center" style="gap:0.75rem">
            <button id="approve-button" class="button is-success">✓ Approve</button>
            <span id="approve-result" class="help m-0" role="status"></span>
          </div>
        </div>
      </section>`;
};

/** Confirmation dialog: the only control that sends the approve request. */
export const approveModal = (model: TaskDetailModel): string => {
  const { fragment, task, waiting, approvalUnavailable } = model;
  if (fragment || !waiting || approvalUnavailable) return "";
  return `<div id="approve-modal" class="modal" role="dialog" aria-modal="true" aria-labelledby="approve-modal-title" data-live-preserve="class">
  <div class="modal-background" data-close></div>
  <div class="modal-card">
    <header class="modal-card-head">
      <p class="modal-card-title" id="approve-modal-title">Approve ${escapeHtml(gateLabel(task.gate))}?</p>
      <button class="delete" aria-label="close" data-close></button>
    </header>
    <section class="modal-card-body">
      <p>This approves <strong>${escapeHtml(gateLabel(task.gate))}</strong> (<code>${escapeHtml(task.gate)}</code>) for <code>${escapeHtml(task.id)}</code> and moves the task to the next phase. It cannot be undone from the dashboard.</p>
      <p class="mt-2">To request changes instead, cancel and use <strong>Feedback</strong> — the task then stays at this gate.</p>
      <p class="is-size-7 has-text-grey mt-3 mb-1">Approval note</p>
      <blockquote id="approve-modal-note" class="box is-size-7 py-2 px-3 mb-0"></blockquote>
    </section>
    <footer class="modal-card-foot">
      <button class="button" data-close data-autofocus>Cancel</button>
      <button id="approve-confirm" class="button is-success">✓ Confirm approve</button>
    </footer>
  </div>
</div>`;
};

/* ---------------------------------------------------------------------------
 * Artifacts, decisions, work items, evidence
 * ------------------------------------------------------------------------- */

/**
 * The artifacts panel. One slot per known artifact name (unrecorded ones are empty strings, joined
 * with the rest), the artifact a reviewer needs at the current gate open by default.
 */
export const artifactsPanel = (model: TaskDetailModel): string => {
  const { task, waiting } = model;
  const openArtifact = waiting ? GATE_ARTIFACT[task.gate] : undefined;
  const slots = ARTIFACTS.map((name) => {
    const artifact = model.artifacts.find((entry) => entry.name === name);
    if (!artifact) return "";
    const content = artifact.content !== undefined
      ? `<div class="content artifact">${markdownToHtml(artifact.content)}</div>`
      : `<p class="help is-danger px-5 pb-4">${escapeHtml(artifact.error ?? "unavailable")}</p>`;
    const open = name === openArtifact ? " open" : "";
    return `<details class="ad-artifact" data-key="artifact:${name}"${open}><summary>${escapeHtml(name)}<code>${escapeHtml(artifact.path)}</code></summary>${content}</details>`;
  }).join("\n");
  // The joined slots are never empty (the separators alone are truthy), so the empty-state text below is unreachable.
  const body = slots || '<p class="ad-empty-line">No artifacts recorded</p>';
  return panel("Artifacts", body, `<span class="ad-count">${model.artifacts.length}</span>`, true);
};

/** The decisions table. */
export const decisionsPanel = (model: TaskDetailModel): string => {
  const { task } = model;
  const rows = task.decisions.map((decision) => {
    const label = `<div class="is-size-7 has-text-grey mt-1">${escapeHtml(decision.label ?? "")}</div>`;
    const status = pill(decision.status, DECISION_TONE[decision.status] ?? "");
    return `<tr><td><code>${escapeHtml(decision.id)}</code>${label}</td><td>${status}</td><td class="is-size-7">${escapeHtml(decision.resolution ?? "")}</td></tr>`;
  });
  const body = table(["decision", "status", "resolution"], rows, "No decisions recorded");
  return panel("Decisions", body, `<span class="ad-count">${task.decisions.length}</span>`, true);
};

/** The work items table with its progress bar and the link to the task's code changes. */
export const workItemsPanel = (model: TaskDetailModel): string => {
  const { task } = model;
  const rows = task.tasks.map((item) => {
    const status = pill(item.status.replace("_", " "), ITEM_TONE[item.status] ?? "");
    return `<tr><td><code>${escapeHtml(item.id)}</code></td><td>${status}</td><td class="is-size-7">${escapeHtml(item.label ?? "")}</td></tr>`;
  });
  const items = table(["item", "status", "label"], rows, "No work items yet");
  const doneItems = task.tasks.filter((item) => item.status === ITEM_STATUS.DONE).length;
  const progress = task.tasks.length
    ? `<div class="px-5 pt-4 pb-1"><progress class="progress is-small is-primary mb-0" value="${doneItems}" max="${task.tasks.length}" aria-label="work items done">${doneItems}/${task.tasks.length}</progress></div>`
    : "";
  const tools = `<span class="ad-panel-tools"><a class="button is-small" href="${changesHref(task.id)}" data-changes-link="items" title="Code changes of this task">Changes</a><span class="ad-count">${doneItems}/${task.tasks.length}</span></span>`;
  return panel("Work items", progress + items, tools, true);
};

/** The verification evidence table. */
export const evidencePanel = (model: TaskDetailModel): string => {
  const { task } = model;
  const rows = task.evidence.map((entry) => {
    const area = entry.area ? `<div class="is-size-7 has-text-grey">${escapeHtml(entry.area)}</div>` : "";
    const detail = entry.detail ? `<div class="has-text-grey mt-1">${escapeHtml(entry.detail)}</div>` : "";
    return `<tr><td><strong>${escapeHtml(entry.kind)}</strong>${area}</td><td>${pill(entry.result, RESULT_TONE[entry.result] ?? "")}</td><td class="is-size-7">${escapeHtml(entry.gate ?? "")}</td><td class="is-size-7">${escapeHtml(entry.source ?? "")}${detail}</td><td class="is-size-7 has-text-grey">${relativeTime(entry.recordedAt)}</td></tr>`;
  });
  const body = table(["kind", "result", "gate", "source", "recorded"], rows, "No verification evidence yet");
  return panel("Evidence", body, `<span class="ad-count">${task.evidence.length}</span>`, true);
};

/* ---------------------------------------------------------------------------
 * Timeline (what happened to the task, in time order)
 * ------------------------------------------------------------------------- */

/** The timeline shows at most this many of the most recent entries. */
export const TIMELINE_LIMIT = 50;

const timelineItem = (entry: TimelineEntry, index: number): string => {
  const result = entry.result ? pill(entry.result, RESULT_TONE[entry.result] ?? "") : "";
  const elapsed = entry.elapsedMs === undefined ? "" : `<span class="ad-timeline-gap" title="since the previous entry">+${formatSeconds(entry.elapsedMs / MS_PER_SECOND)}</span>`;
  const description = entry.description ? `<div class="ad-timeline-text">${escapeHtml(entry.description)}</div>` : "";
  return `<li class="ad-timeline-item" data-key="timeline:${index}"><div><strong>${escapeHtml(entry.label)}</strong> ${result}</div>${description}<div class="is-size-7 has-text-grey">${relativeTime(entry.at)} ${elapsed}</div></li>`;
};

/** The per-task timeline (full page only: the compact drawer has no containers and keeps its short layout). */
export const timelinePanel = (model: TaskDetailModel): string => {
  if (model.fragment) return "";
  const entries = buildTimeline(model.task, model.containers?.entries);
  const hidden = Math.max(0, entries.length - TIMELINE_LIMIT);
  const shown = entries.slice(hidden);
  const note = hidden > 0 ? `<p class="ad-empty-line">${hidden} earlier ${hidden === 1 ? "entry" : "entries"} hidden</p>` : "";
  const empty = entries.length <= 1 ? '<p class="ad-empty-line">Nothing has happened since the task was created</p>' : "";
  const list = `<ol class="ad-timeline" id="task-timeline">${shown.map((entry, index) => timelineItem(entry, hidden + index)).join("")}</ol>`;
  return panel("Timeline", `${note}${list}${empty}`, `<span class="ad-count">${entries.length}</span>`, true);
};

/* ---------------------------------------------------------------------------
 * Handoff, details, live log, drawer call to action
 * ------------------------------------------------------------------------- */

/** The notice of a task handed off to a human. */
export const handoffPanel = (model: TaskDetailModel): string => {
  const { task } = model;
  if (!task.handoff) return "";
  return `<section class="ad-panel" data-key="handoff" style="box-shadow:0 0 0 1px var(--bulma-danger)"><header class="ad-panel-head"><h2>Handed off · ${escapeHtml(task.handoff.kind)}</h2></header><div class="ad-panel-body"><p>${escapeHtml(task.handoff.reason)}</p><p class="is-size-7 has-text-grey mt-2">Follow the handoff actions from <code>node .agents/aidlc/scripts/state.mjs task next ${escapeHtml(task.id)}</code>.</p></div></section>`;
};

/** The Details side panel (status, gate, risk, type, dates). */
export const detailsPanel = (model: TaskDetailModel): string => {
  const { task } = model;
  const gate = task.gate === GATE.NONE
    ? '<span class="has-text-grey">none</span>'
    : `${escapeHtml(gateLabel(task.gate))}<div class="is-size-7 has-text-grey">${escapeHtml(task.gate)}</div>`;
  const meta = `<dl class="ad-meta">
    <dt>Status</dt><dd>${statusPill(task.status, Boolean(task.handoff))}</dd>
    <dt>Gate</dt><dd>${gate}</dd>
    <dt>Risk</dt><dd>${riskPill(task.risk)}</dd>
    <dt>Type</dt><dd>${escapeHtml(task.type)}</dd>
    <dt>Language</dt><dd>${escapeHtml(task.language)}</dd>
    <dt>Areas</dt><dd>${escapeHtml(task.areas.join(", "))}</dd>
    <dt>Branch</dt><dd><code>${escapeHtml(task.branch)}</code></dd>
    <dt>Created</dt><dd>${relativeTime(task.createdAt)}</dd>
    <dt>Updated</dt><dd>${relativeTime(task.updatedAt)}</dd>
  </dl>`;
  return panel("Details", meta);
};

const logAttrs = (model: TaskDetailModel, mode: "full" | "compact", limit: number): string =>
  `data-live-log data-log-mode="${mode}" data-log-limit="${limit}" data-task-id="${escapeHtml(model.task.id)}" data-gate-labels="${escapeHtml(JSON.stringify(GATE_LABELS))}"`;

const compactLiveLog = (model: TaskDetailModel): string => `<section class="ad-terminal ad-live-log is-compact" data-key="drawer-log:${escapeHtml(model.task.id)}" data-live-ignore ${logAttrs(model, "compact", LOG_LINES.DRAWER)}>
    <div class="ad-terminal-head"><strong>Live log</strong><span class="ad-log-state" data-log-state>connecting…</span>
      <div class="ad-terminal-tools"><a href="/tasks/${encodeURIComponent(model.task.id)}#live-log" data-log-open>Open full log →</a></div>
    </div>
    <div class="log-panel is-compact" data-log-body role="log" aria-live="off"><span class="ad-log-muted">connecting…</span></div>
  </section>`;

const fullLiveLog = (model: TaskDetailModel): string => `<section class="ad-terminal ad-live-log" id="live-log" data-live-ignore ${logAttrs(model, "full", LOG_LINES.FULL)}>
    <div class="ad-terminal-head"><span class="ad-lights" aria-hidden="true"><span></span><span></span><span></span></span><strong>Live log</strong><span id="log-state" class="ad-log-state" data-log-state>connecting…</span>
      <div class="ad-terminal-tools">
        <span class="ad-log-switch" role="group" aria-label="Which events to show"><button type="button" data-log-filter="important" aria-pressed="true" title="Hide bookkeeping events; show the first line of agent messages">Important</button><button type="button" data-log-filter="all" aria-pressed="false" title="Every event, agent messages in full">All</button></span>
        <button type="button" data-log-raw aria-pressed="false" title="Show each event's original JSON">Raw JSON</button>
        <button type="button" id="log-follow" data-log-follow aria-pressed="true">Follow</button><button type="button" id="log-clear" data-log-clear>Clear</button>
      </div>
    </div>
    <div id="log" class="log-panel" data-log-body role="log" aria-live="off"><span class="ad-log-muted">connecting…</span></div>
  </section>`;

/**
 * Live log (assets/ui/live-log.js): client-owned SSE lines, so live updates never morph inside it ([data-live-ignore]).
 * The full page gets the grouped log with its filter and Raw JSON switch; the side panel a compact tail keyed by task.
 */
export const liveLogPanel = (model: TaskDetailModel): string => model.fragment ? compactLiveLog(model) : fullLiveLog(model);

/** The side panel stays read-only; when a human action is due, point at the full page that hosts it. */
export const drawerCta = (model: TaskDetailModel): string => {
  const { fragment, task, waiting, pending } = model;
  if (!fragment) return "";
  const href = `/tasks/${encodeURIComponent(task.id)}`;
  if (task.handoff) {
    return `<div class="ad-callout is-danger ad-drawer-cta" data-key="drawer-cta"><span>Handed off · ${escapeHtml(task.handoff.kind)} — follow the handoff actions on the full page.</span><a class="button is-small is-danger" href="${href}">Open task →</a></div>`;
  }
  if (!waiting) return "";
  const feedback = pending.length ? ` · ${pending.length} feedback pending` : "";
  return `<div class="ad-callout ad-drawer-cta" data-key="drawer-cta"><span>Waiting at <strong>${escapeHtml(gateLabel(task.gate))}</strong>${feedback} — send feedback or approve on the full page.</span><a class="button is-small is-warning" href="${href}" data-review-cta>Open review →</a></div>`;
};
