/**
 * Responsibility: presentation of lifecycle state: the generated workplan markdown, gate views (JSON/markdown/plain) and diagnostics text.
 */
/** @typedef {import("./types.mjs").TaskItem} TaskItem */
/** @typedef {import("./types.mjs").Diagnostic} Diagnostic */
/** @typedef {import("./types.mjs").Task} Task */
import { join, resolve } from "node:path";
import {
  DECISION_STATUS, DIAGNOSTIC_CODE, DIAGNOSTIC_LEVEL, EVIDENCE_KIND, GATE, GATE_META, ITEM_STATUS, OUTPUT_FORMAT, TASK_TRACK
} from "../constants/index.mjs";
import { assertNoSymlinkPath, writeProjection } from "../fs-safe.mjs";
import { loadState } from "./persist.mjs";

/** Gate view schema version. */
const GATE_VIEW_SCHEMA_VERSION = 1;
/** Number of most recent verification/review evidence entries shown in a gate view. */
const GATE_VIEW_EVIDENCE_LIMIT = 5;
const GATE_VIEW_EVIDENCE_KINDS = /** @type {readonly string[]} */ (Object.freeze([EVIDENCE_KIND.TEST, EVIDENCE_KIND.LINT, EVIDENCE_KIND.REVIEW]));
/** Confirm requirements of a small-track task: one human confirmation also approves the plan. */
const COMBINED_CONFIRMATION_META = Object.freeze({
  icon: "🟢",
  title: "Review step · Confirm requirements + Approve plan (small change)",
  action: "Reply `ok` to confirm the requirements AND approve the plan; implementation starts right away. "
    + "Review implementation still needs its own approval. Or state changes."
});
/** Gates a combined small-track confirmation approves. */
const COMBINED_CONFIRMATION_GATES = Object.freeze([GATE.G0_CONFIRM, GATE.G1_REVIEW]);

/** Line terminators and control characters that would let a free-text value start a new markdown line. */
const LINE_BREAK_RUN = /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]+/g;

/**
 * Free text interpolated into a workplan line: every run of line breaks/control characters becomes one space so the value
 * stays on its line and cannot forge a heading, list entry or callout. Ordinary single-line text is returned unchanged
 * (no escaping, no trimming), so normal workplans render exactly as before.
 */
const singleLine = (/** @type {any} */ value) => String(value).replace(LINE_BREAK_RUN, " ");

/** The ` — owns: … · after: … · requires: …` suffix of a workplan item line (empty when it has none of them). */
export const workplanScope = (/** @type {any} */ item) => {
  const parts = [
    item.ownedPaths?.length ? `owns: ${singleLine(item.ownedPaths.join(", "))}` : "",
    item.dependsOn?.length ? `after: ${singleLine(item.dependsOn.join(", "))}` : "",
    item.requires?.length ? `requires: ${item.requires.join(", ")}` : ""
  ].filter(Boolean);
  return parts.length ? ` — ${parts.join(" · ")}` : "";
};

const decisionLines = (/** @type {Task} */ task) => {
  if (!task.decisions.length) return "- None";
  return task.decisions
    .map((item) => {
      const checked = item.status === DECISION_STATUS.APPROVED ? "x" : " ";
      return `- [${checked}] ${singleLine(item.id)} — ${singleLine(item.label)}${item.resolution ? ` — ${singleLine(item.resolution)}` : ""}`;
    })
    .join("\n");
};

const itemMark = (/** @type {any} */ item) => {
  if (item.status === ITEM_STATUS.DONE) return "x";
  return item.status === ITEM_STATUS.IN_PROGRESS ? "~" : " ";
};

const itemLines = (/** @type {Task} */ task) => {
  if (!task.tasks.length) return "- None";
  return task.tasks.map((item) => `- [${itemMark(item)}] ${singleLine(item.id)} — ${singleLine(item.label)}${workplanScope(item)}`).join("\n");
};

const lifecycleLines = (/** @type {Task} */ task) => {
  return [
    `- Status: \`${singleLine(task.status)}\``,
    task.handoff ? `- Handoff: \`${singleLine(task.handoff.kind)}\` — ${singleLine(task.handoff.reason)}` : "",
    task.closure ? `- Closure: ${singleLine(task.closure.reason)}` : "",
    task.predecessorTaskId ? `- Predecessor: \`${singleLine(task.predecessorTaskId)}\`` : "",
    task.successorTaskId ? `- Successor: \`${singleLine(task.successorTaskId)}\`` : "",
    task.lessonDisposition ? `- Lessons: \`${singleLine(task.lessonDisposition.status)}\`` : ""
  ].filter(Boolean).join("\n");
};

/** Markdown workplan generated from a task's canonical state. */
export const renderWorkplan = (/** @type {Task} */ task) => {
  return `# Workplan — ${singleLine(task.title)} (\`${singleLine(task.id)}\`)\n\n> Generated from canonical JSON state.\n\n`
    + `## Lifecycle\n${lifecycleLines(task)}\n\n`
    + `## 🧩 Decisions (Approve plan — before implementation)\n${decisionLines(task)}\n\n`
    + `## 🧩 Tasks (Review implementation — work items)\n${itemLines(task)}\n`;
};

/** Write the generated workplan file of each selected task that references one. */
export const renderViews = (/** @type {string} */ root, state = loadState(root), selected = Object.values(state.tasks)) => {
  for (const task of selected) {
    if (!task.artifacts.workplan) continue;
    assertNoSymlinkPath(root, task.artifacts.workplan);
    writeProjection(join(resolve(root), task.artifacts.workplan), renderWorkplan(task));
  }
};

/** One diagnostic per line: `LEVEL CODE: message`. */
export const formatDiagnostics = (
  /** @type {Diagnostic[]} */ diagnostics
) => diagnostics.map((/** @type {any} */ item) => `${item.level} ${item.code}: ${item.message}`).join("\n");

const oneLine = (/** @type {any} */ value) => {
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ACTION\s+REQUIRED/gi, "ACTION-REQUIRED")
    .trim();
};

const markdownText = (/** @type {any} */ value) => oneLine(value).replace(/([\\`*_{}\[\]()<>#+.!|>~])/g, "\\$1");

const markdownLinkTarget = (/** @type {any} */ value) => {
  return encodeURI(value).replace(/[()#?]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
};

const countByStatus = (
  /** @type {TaskItem[]} */ items
) => items.reduce(
  (/** @type {Record<string, number>} */ result, /** @type {any} */ item) => ({ ...result, [item.status]: (result[item.status] ?? 0) + 1 }),
  {}
);

/** Structured gate view of a task (JSON-serializable); throws for a gateless task or when diagnostics hold errors. */
export const gateView = (/** @type {Task} */ task, /** @type {Diagnostic[]} */ diagnostics) => {
  if (task.gate === GATE.NONE) throw new Error(`Task has no human gate: ${task.id}`);
  const errors = diagnostics.filter((/** @type {any} */ item) => item.level === DIAGNOSTIC_LEVEL.ERROR);
  if (errors.length) throw new Error(errors.map((/** @type {any} */ item) => item.message).join("; "));
  const combined = diagnostics.some((/** @type {any} */ item) => item.code === DIAGNOSTIC_CODE.SMALL_CHANGE_COMBINED);
  const meta = combined ? COMBINED_CONFIRMATION_META : GATE_META[task.gate];
  return {
    schemaVersion: GATE_VIEW_SCHEMA_VERSION,
    gate: task.gate,
    icon: meta.icon,
    title: meta.title,
    action: meta.action,
    ...(combined ? { track: TASK_TRACK.SMALL, approves: [...COMBINED_CONFIRMATION_GATES] } : {}),
    task: { id: task.id, title: oneLine(task.title), status: task.status, risk: task.risk, areas: task.areas },
    artifacts: Object.entries(task.artifacts).flatMap(([name, path]) => path ? [{ name: oneLine(name), path: oneLine(path) }] : []),
    decisions: countByStatus(task.decisions),
    execution: countByStatus(task.tasks),
    evidence: task.evidence
      .filter((item) => GATE_VIEW_EVIDENCE_KINDS.includes(item.kind))
      .slice(-GATE_VIEW_EVIDENCE_LIMIT)
      .map((item) => ({ kind: item.kind, result: item.result, source: oneLine(item.source) })),
    diagnostics: diagnostics
      .filter((/** @type {any} */ item) => item.level !== DIAGNOSTIC_LEVEL.INFO)
      .map((/** @type {any} */ item) => ({ level: item.level, code: item.code, message: oneLine(item.message) }))
  };
};

const statusCounts = (
  /** @type {Record<string, number>} */ counts
) => Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(" · ") || "none";

const artifactLines = (/** @type {any} */ view, /** @type {string} */ format) => {
  if (!view.artifacts.length) return "- none";
  return view.artifacts
    .map((/** @type {any} */ item) => format === OUTPUT_FORMAT.MARKDOWN
      ? `- **${markdownText(item.name)}:** [${markdownText(item.path)}](${markdownLinkTarget(item.path)})`
      : `- ${item.name}: ${item.path}`)
    .join("\n");
};

const evidenceLines = (/** @type {any} */ view, /** @type {string} */ format) => {
  if (!view.evidence.length) return "- none yet";
  return view.evidence
    .map((/** @type {any} */ item) => `- ${item.kind}: ${item.result} — ${format === OUTPUT_FORMAT.MARKDOWN ? markdownText(item.source) : item.source}`)
    .join("\n");
};

const warningLines = (/** @type {any} */ view, /** @type {string} */ format) => {
  if (!view.diagnostics.length) return "";
  const lines = view.diagnostics
    .map((/** @type {any} */ item) => `- ${item.level} ${item.code}: ${format === OUTPUT_FORMAT.MARKDOWN ? markdownText(item.message) : item.message}`)
    .join("\n");
  return `\n\n${lines}`;
};

const collapseBlankLines = (/** @type {string[]} */ lines) => lines.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";

const plainGateView = (/** @type {any} */ view, /** @type {any} */ parts) => collapseBlankLines([
  `[IMPORTANT] ${view.icon} ${view.title}`,
  `Task: ${view.task.id} — ${view.task.title}`,
  `Status: ${view.task.status} · Risk: ${view.task.risk} · Areas: ${view.task.areas.join(", ")}`,
  "",
  "Review artifacts",
  parts.artifacts,
  "",
  `Decisions: ${parts.decisions}`,
  `Execution: ${parts.execution}`,
  "Evidence",
  parts.evidence,
  parts.warnings,
  "",
  `ACTION REQUIRED -> ${oneLine(view.action)}`
]);

const markdownGateView = (/** @type {any} */ view, /** @type {any} */ parts) => collapseBlankLines([
  "> [!IMPORTANT]",
  `> ${view.icon} **${view.title}**`,
  `> **Task:** \`${view.task.id}\` — ${markdownText(view.task.title)}`,
  `> **Status:** \`${view.task.status}\` · **Risk:** \`${view.task.risk}\` · `
    + `**Areas:** ${view.task.areas.map((/** @type {string} */ area) => `\`${markdownText(area)}\``).join(", ")}`,
  "",
  "### Review artifacts",
  parts.artifacts,
  "",
  `**Decisions:** ${parts.decisions}  `,
  `**Execution:** ${parts.execution}`,
  "",
  "### Verification evidence",
  parts.evidence,
  parts.warnings,
  "",
  `> **ACTION REQUIRED →** ${view.action}`
]);

/** Render the gate view as JSON, plain text or markdown (default). */
export const formatGateView = (/** @type {Task} */ task, /** @type {Diagnostic[]} */ diagnostics, format = /** @type {string} */ (OUTPUT_FORMAT.MARKDOWN)) => {
  const view = gateView(task, diagnostics);
  if (format === OUTPUT_FORMAT.JSON) return `${JSON.stringify(view, null, 2)}\n`;
  const parts = {
    artifacts: artifactLines(view, format),
    decisions: statusCounts(view.decisions),
    execution: statusCounts(view.execution),
    evidence: evidenceLines(view, format),
    warnings: warningLines(view, format)
  };
  return format === OUTPUT_FORMAT.PLAIN ? plainGateView(view, parts) : markdownGateView(view, parts);
};
