/**
 * Legacy v0.2.x BOARD.md migration. Parses the markdown task table into
 * canonical lifecycle state and preserves each legacy task's prose files in
 * the stable artifact layout so no legacy content is lost.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { EVIDENCE_KIND, EVIDENCE_RESULT, GATE, GATES, LANGUAGE, OWNERSHIP_CLASS, PHASE, PHASES, RISK_LEVEL, TASK_STATUS, TASK_TYPE, TASK_TYPES } from "./model.js";
import type { FileSpec, TaskState, WorkflowState } from "./model.js";
import { resolveProjectPath } from "./project-path.js";
import { emptyState, renderWorkplan, validateState } from "./state.js";

/** Owner id of lifecycle-state files; no shared constant exists for it yet. */
const STATE_OWNER = Object.freeze({ AIDLC_STATE: "aidlc-state" });
/** Task statuses a legacy BOARD row may carry (legacy input vocabulary). */
const LEGACY_BOARD_STATUSES = Object.freeze([TASK_STATUS.ACTIVE, TASK_STATUS.BLOCKED_ON_USER, TASK_STATUS.PAUSED, TASK_STATUS.DONE]);

const safePath = (root: string, relative: string): string => resolveProjectPath(root, relative, "Unsafe upgrade path");

const parseFrontmatter = (content: string): Record<string, string> => {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  return Object.fromEntries((match[1] ?? "").split("\n").flatMap((line) => {
    const separator = line.indexOf(":");
    return separator < 0 ? [] : [[line.slice(0, separator).trim(), line.slice(separator + 1).trim().replace(/^['"]|['"]$/g, "")]];
  }));
};

const cells = (line: string): string[] => line.split("|").slice(1, -1).map((cell) => cell.trim().replace(/^`|`$/g, ""));

/* Approval evidence is rebuilt from the row's phase: everything beyond plan implies G0 passed, etc. */
const legacyEvidence = (phase: TaskState["phase"], recordedAt: string): TaskState["evidence"] => {
  const evidence: TaskState["evidence"] = [];
  if (([PHASE.PLAN, PHASE.BUILD, PHASE.WRAP, PHASE.DONE] as string[]).includes(phase)) evidence.push({ kind: EVIDENCE_KIND.APPROVAL, gate: GATE.G0_CONFIRM, source: "legacy state migration", result: EVIDENCE_RESULT.PASS, recordedAt });
  if (([PHASE.BUILD, PHASE.WRAP, PHASE.DONE] as string[]).includes(phase)) evidence.push({ kind: EVIDENCE_KIND.APPROVAL, gate: GATE.G1_REVIEW, source: "legacy state migration", result: EVIDENCE_RESULT.PASS, recordedAt });
  return evidence;
};

/** Maps one legacy BOARD row to a canonical task, copying its prose files into the stable artifact layout. */
const taskFromLegacyRow = (root: string, files: FileSpec[], row: string[], recordedAt: string): TaskState => {
  const [id, title, phaseRaw, gateRaw, statusRaw, branch, areasRaw, doc] = row;
  const oldDoc = safePath(root, doc ?? "");
  const source = existsSync(oldDoc) ? readFileSync(oldDoc, "utf8") : "";
  const frontmatter = parseFrontmatter(source);
  const stableDir = `.agents/data/tasks/${id}`;
  const prosePath = `${stableDir}/intent-design.md`;
  const workplanPath = `${stableDir}/workplan.md`;
  if (source) files.push({ path: prosePath, owner: STATE_OWNER.AIDLC_STATE, ownershipClass: OWNERSHIP_CLASS.STATE, content: source });
  const oldWorkplan = (doc ?? "").replace(/\.md$/, ".workplan.md");
  if (existsSync(safePath(root, oldWorkplan))) files.push({ path: `${stableDir}/legacy-workplan.md`, owner: STATE_OWNER.AIDLC_STATE, ownershipClass: OWNERSHIP_CLASS.STATE, content: readFileSync(safePath(root, oldWorkplan), "utf8") });
  const phase = (phaseRaw !== undefined && (PHASES as readonly string[]).includes(phaseRaw) ? phaseRaw : PHASE.CLARIFY) as TaskState["phase"];
  const gate = (gateRaw !== undefined && (GATES as readonly string[]).includes(gateRaw) ? gateRaw : GATE.G0_CONFIRM) as TaskState["gate"];
  return {
    id: id ?? "",
    title: title ?? "",
    type: ((TASK_TYPES as readonly string[]).includes(frontmatter.type ?? "") ? frontmatter.type : TASK_TYPE.INFRA) as TaskState["type"],
    phase,
    gate,
    status: (statusRaw !== undefined && (LEGACY_BOARD_STATUSES as readonly string[]).includes(statusRaw) ? statusRaw : TASK_STATUS.PAUSED) as TaskState["status"],
    language: frontmatter.language === LANGUAGE.EN ? LANGUAGE.EN : LANGUAGE.VI,
    risk: RISK_LEVEL.NORMAL,
    areas: (areasRaw ?? "").split(",").map((area) => area.trim()).filter(Boolean),
    branch: branch || "—",
    artifacts: { intent: source ? prosePath : undefined, design: source ? prosePath : undefined, workplan: workplanPath },
    decisions: [],
    tasks: [],
    evidence: [...legacyEvidence(phase, recordedAt), { kind: EVIDENCE_KIND.DIAGNOSTIC, source: "legacy state migration", result: EVIDENCE_RESULT.PASS, detail: `Original artifacts preserved at ${doc}`, recordedAt }],
    createdAt: recordedAt,
    updatedAt: recordedAt
  };
};

export const migrateLegacyBoard = (root: string): { state: WorkflowState; files: FileSpec[] } => {
  const boardPath = join(resolve(root), ".agents/data/state/BOARD.md");
  if (!existsSync(boardPath)) return { state: emptyState(), files: [] };
  const content = readFileSync(boardPath, "utf8");
  const state = emptyState();
  const files: FileSpec[] = [];
  let migratedRows = 0;
  for (const line of content.split("\n")) {
    if (!line.startsWith("|") || /^\|[- ]+\|/.test(line) || line.includes("| id |")) continue;
    const row = cells(line);
    if (row.length < 8) throw new Error("Legacy BOARD contains a malformed task row; refusing lossy migration");
    migratedRows += 1;
    const task = taskFromLegacyRow(root, files, row, new Date().toISOString());
    state.tasks[task.id] = task;
  }
  if (!migratedRows && !content.includes("_No tasks in flight._")) throw new Error("Legacy BOARD contains no recognizable task rows; refusing lossy migration");
  for (const task of Object.values(state.tasks)) files.push({ path: task.artifacts.workplan!, owner: STATE_OWNER.AIDLC_STATE, ownershipClass: OWNERSHIP_CLASS.STATE, content: renderWorkplan(task) });
  validateState(state);
  return { state, files };
};
