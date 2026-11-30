/**
 * Presentation helpers shared by the dashboard, task pages, and live regions:
 * labels, pills, phase stepper, relative time, and the structured gate view.
 */
import { GATE_LABELS, gateLabel, PHASE_GATE } from "../gate-info.js";
import { html, raw, type SafeHtml } from "../html.js";
import { escapeHtml } from "../http.js";
import { isWaitingAtGate } from "../task-state.js";
import { DECISION_STATUS, DIAGNOSTIC_LEVEL, EVIDENCE_RESULT, GATE, ITEM_STATUS, PHASE, RISK_LEVEL, TASK_STATUS } from "../../model.js";

export const PHASES = [PHASE.CLARIFY, PHASE.PLAN, PHASE.BUILD, PHASE.WRAP, PHASE.DONE] as const;

export const summarize = (counts: Record<string, number> | undefined): string => Object.entries(counts ?? {}).map(([k, n]) => `${n} ${k}`).join(" · ") || "none";

/* ---------------------------------------------------------------------------
 * Presentation helpers: labels, pills, phase stepper, relative time.
 * Colour is never the only signal; every pill carries a text label.
 * ------------------------------------------------------------------------- */

export { GATE_LABELS, gateLabel, PHASE_GATE };
export const STATUS_META: Record<string, { label: string; tone: string }> = {
  [TASK_STATUS.ACTIVE]: { label: "Active", tone: "is-info" },
  [TASK_STATUS.BLOCKED_ON_USER]: { label: "Needs review", tone: "is-warning" },
  [TASK_STATUS.PAUSED]: { label: "Paused", tone: "" },
  [TASK_STATUS.DONE]: { label: "Done", tone: "is-success" },
  [TASK_STATUS.CLOSED]: { label: "Closed", tone: "is-danger" },
  [TASK_STATUS.SUPERSEDED]: { label: "Superseded", tone: "is-danger" },
};
export const RISK_TONE: Record<string, string> = { [RISK_LEVEL.LOW]: "is-success", [RISK_LEVEL.NORMAL]: "", [RISK_LEVEL.HIGH]: "is-warning", [RISK_LEVEL.REGULATED]: "is-danger" };
export const RESULT_TONE: Record<string, string> = { [EVIDENCE_RESULT.PASS]: "is-success", [EVIDENCE_RESULT.FAIL]: "is-danger", [EVIDENCE_RESULT.SKIP]: "is-warning" };
export const DECISION_TONE: Record<string, string> = { [DECISION_STATUS.APPROVED]: "is-success", [DECISION_STATUS.CHANGED]: "is-info", [DECISION_STATUS.DROPPED]: "is-ghost", [DECISION_STATUS.UNRESOLVED]: "is-warning" };
export const ITEM_TONE: Record<string, string> = { [ITEM_STATUS.DONE]: "is-success", [ITEM_STATUS.IN_PROGRESS]: "is-info", [ITEM_STATUS.TODO]: "", [ITEM_STATUS.DEFERRED]: "is-warning" };

const pillHtml = (label: string, tone = "", title = "", dot = true): SafeHtml =>
  html`<span class="ad-pill ${tone}"${title ? html` title="${title}"` : ""}>${dot ? raw('<span class="ad-dot"></span>') : ""}${label}</span>`;

export const pill = (label: string, tone = "", title = "", dot = true): string => pillHtml(label, tone, title, dot).value;

export const statusPill = (status: string, handedOff = false): string => {
  if (handedOff) return pill("Handed off", "is-danger", `status: ${status} · handed off`);
  const meta = STATUS_META[status] ?? { label: status, tone: "" };
  return pill(meta.label, meta.tone, `status: ${status}`);
};

export const gatePill = (gate: string): string => gate && gate !== GATE.NONE ? pill(gateLabel(gate), "is-ghost", `gate: ${gate}`, false) : "";
/** Human feedback recorded at a gate and not yet followed by that gate's approval. */
export const feedbackPill = (count: number): string => count > 0 ? html`<span class="ad-pill is-info" data-feedback-pending="${count}" title="${count} human feedback item${count === 1 ? "" : "s"} not yet followed by an approval">✎ feedback pending${count > 1 ? ` · ${count}` : ""}</span>`.value : "";

export const riskPill = (risk: string): string => pill(`${risk} risk`, RISK_TONE[risk] ?? "", `risk: ${risk}`);

export const phaseSteps = (phase: string): string => {
  const current = (PHASES as readonly string[]).indexOf(phase);
  const done = phase === PHASE.DONE;
  const bars = PHASES.map((name, index) => {
    const state = done || index < current ? "is-complete" : index === current ? "is-current" : "";
    return html`<span class="${state}" title="${name}"></span>`;
  });
  return html`<div class="ad-steps${done ? " is-done" : ""}" role="img" aria-label="Phase ${current + 1} of ${PHASES.length}: ${phase}">${bars}</div>`.value;
};

/** Terminal-but-not-done statuses: the task keeps its canonical phase, only the
 * presentation changes (last kanban column, closed-at hint). */
export const CLOSED_STATUSES = new Set<string>([TASK_STATUS.CLOSED, TASK_STATUS.SUPERSEDED]);
export const isClosedStatus = (status: string): boolean => CLOSED_STATUSES.has(status);

/** Visible hint text for a closed/superseded task: "closed at <phase>" ("" otherwise). */
export const closedAtText = (status: string, phase: string): string =>
  isClosedStatus(status) ? html`${status} at ${phase}`.value : "";

/** Statuses whose current step shows the "radioactive" pulse: the task is moving
 * (`active`) or waiting for a human (`blocked_on_user`, pulsed in the warning tone). */
const PULSE_STATUSES = new Set<string>([TASK_STATUS.ACTIVE, TASK_STATUS.BLOCKED_ON_USER]);

/** Horizontal phase stepper shown above the artifacts (detail page and drawer). A pulse
 * ring marks the current step while the task is live; `stalled` (handed off) suppresses it. */
export const phaseStepper = (phase: string, gate: string, status: string, stalled = false): string => {
  const current = (PHASES as readonly string[]).indexOf(phase);
  const pulse = !stalled && phase !== PHASE.DONE && PULSE_STATUSES.has(status)
    ? html`<span class="ad-pulse${status === TASK_STATUS.BLOCKED_ON_USER ? " is-waiting" : ""}" aria-hidden="true"></span>`
    : "";
  return html`<ol class="ad-stepper" aria-label="Progress">${PHASES.map((name, index) => {
    const complete = phase === PHASE.DONE || index < current;
    const isCurrent = !complete && index === current;
    const phaseGate = PHASE_GATE[name];
    const note = isCurrent && isWaitingAtGate({ status, gate })
      ? `waiting at ${gateLabel(gate)}`
      : phaseGate ? `gate · ${gateLabel(phaseGate)}` : name === PHASE.DONE ? "complete" : "no gate";
    return html`<li class="${complete ? "is-complete" : isCurrent ? "is-current" : ""}"${isCurrent ? raw(' aria-current="step"') : ""}><span class="ad-stepper-marker">${isCurrent ? pulse : ""}${complete ? "✓" : index + 1}</span><span class="ad-stepper-text"><strong>${name}</strong><small>${note}</small></span></li>`;
  })}</ol>`.value;
};

/** Server-rendered relative time; the absolute ISO value stays in the title. */
export const relativeTime = (iso: string | undefined): string => {
  if (!iso) return "";
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return escapeHtml(iso);
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  const text = seconds < 60 ? "just now"
    : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago`
      : seconds < 86400 ? `${Math.floor(seconds / 3600)}h ago`
        : `${Math.floor(seconds / 86400)}d ago`;
  return html`<time datetime="${iso}" title="${iso}">${text}</time>`.value;
};

/* ---------------------------------------------------------------------------
 * Gate view and JSON tree renderers (structured HTML, not raw JSON dumps).
 * ------------------------------------------------------------------------- */

export interface GateViewData {
  icon?: string;
  title?: string;
  gate?: string;
  action?: string;
  task?: { id?: string; title?: string; status?: string; risk?: string; areas?: string[] };
  artifacts?: Array<{ name?: string; path?: string }>;
  decisions?: Record<string, number>;
  execution?: Record<string, number>;
  evidence?: Array<{ kind?: string; result?: string; source?: string }>;
  diagnostics?: Array<{ level?: string; code?: string; message?: string }>;
}

/** `actions`: extra trusted HTML (e.g. a link to the task's changes) shown above the action callout. */
export const renderGateViewHtml = (view: unknown, actions = ""): string => {
  const v = view as GateViewData;
  const task = v.task ?? {};
  const artifacts = v.artifacts ?? [];
  const evidence = v.evidence ?? [];
  const diagnostics = v.diagnostics ?? [];
  const levelTone = (level?: string): string => level === DIAGNOSTIC_LEVEL.ERROR ? "is-danger" : level === DIAGNOSTIC_LEVEL.WARN ? "is-warning" : "is-info";
  const cell = (label: string, value: string): SafeHtml => html`<div class="ad-gate-cell"><small>${label}</small><span>${value}</span></div>`;
  return html`<section class="ad-panel is-warning" data-key="gate-view">
    <header class="ad-panel-head"><span aria-hidden="true">${String(v.icon ?? "")}</span><h2>${String(v.title ?? "")}</h2><span class="ad-pill is-warning ad-panel-tools" title="gate">${String(v.gate ?? "")}</span></header>
    <div class="ad-panel-body">
      <div class="ad-gate-grid">
        ${cell("Status", task.status ?? "")}
        ${cell("Risk", task.risk ?? "")}
        ${cell("Areas", (task.areas ?? []).join(", "))}
        ${cell("Decisions", summarize(v.decisions))}
        ${cell("Execution", summarize(v.execution))}
      </div>
      <h3 class="ad-subhead">Review artifacts</h3>
      ${artifacts.length ? html`<ul class="ad-plain-list">${artifacts.map((a) => html`<li><strong>${a.name ?? ""}</strong><code>${a.path ?? ""}</code></li>`)}</ul>` : raw('<p class="has-text-grey">none</p>')}
      <h3 class="ad-subhead">Verification evidence</h3>
      ${evidence.length ? html`<ul class="ad-plain-list">${evidence.map((e) => html`<li>${pillHtml(e.result ?? "", RESULT_TONE[e.result ?? ""] ?? "")} <strong>${e.kind ?? ""}</strong> <span class="has-text-grey">${e.source ?? ""}</span></li>`)}</ul>` : raw('<p class="has-text-grey">none yet</p>')}
      ${diagnostics.length ? html`<h3 class="ad-subhead">Diagnostics</h3><ul class="ad-plain-list">${diagnostics.map((d) => html`<li>${pillHtml(d.level ?? "", levelTone(d.level))} <code>${d.code ?? ""}</code> ${d.message ?? ""}</li>`)}</ul>` : ""}
      ${raw(actions)}
      <div class="ad-callout"><span aria-hidden="true">→</span><span>Action required: ${String(v.action ?? "")}</span></div>
    </div>
  </section>`.value;
};
