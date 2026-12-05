/**
 * Responsibility: human-gate checks and lifecycle transitions: gate diagnostics, phase transitions, approval, handoff,
 * close, supersede and reopen.
 */
/** @typedef {import("./types.mjs").Diagnostic} Diagnostic */
/** @typedef {import("./types.mjs").Task} Task */
/** @typedef {import("./types.mjs").State} State */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ARTIFACTS, ARTIFACT, CLOSED_TASK_STATUSES, DECISION_STATUS, DIAGNOSTIC_CODE, DIAGNOSTIC_LEVEL, EVIDENCE_KIND, EVIDENCE_RESULT, GATE, GATE_TARGET,
  HANDOFF_KINDS, ITEM_STATUS, PHASE, PHASES, SETTLED_ITEM_STATUSES, SMALL_CHANGE_COMBINED_SOURCE_SUFFIX, TASK_STATUS
} from "../constants/index.mjs";
import { assertNoSymlinkPath } from "../fs-safe.mjs";
import { hasApproval, hasAreaVerification, hasCurrentBuildApproval, hasReview, hasVerification, repairBounds } from "./evidence.mjs";
import { crossTaskOverlapDiagnostics, loopPartitionStrict, partitionDiagnostics } from "./items.mjs";
import { isLegacyG2Wait } from "./migrate.mjs";
import { nextAction } from "./next-action.mjs";
import { audited, ownEntry, phaseGate, terminal } from "./shared.mjs";
import { combinedConfirmationApplies, isSmallTrack, smallChangeExceededDiagnostics, smallTrackConfirmDiagnostics } from "./small-change.mjs";
import { TASK_DATA_REL, recordedDirNamesOf, recordedTaskDirNames } from "./paths.mjs";
import { misplacedArtifactTwin, strayTaskDirs } from "./task-dir.mjs";
import { validateState } from "./validate.mjs";

const INTENT_HEADINGS = Object.freeze(["## 📋 Problem", "## 🗺️ Affected areas", "## 💭 Assumptions", "## ❓ Open questions", "## 🎯 Scope"]);
const DESIGN_HEADINGS = Object.freeze([
  "## 🧩 Solution per affected area",
  "## 📌 Spec traceability",
  "## 🔗 Cross-service contracts",
  "## ⚠️ Risks / edge cases"
]);
/** Artifacts the Approve plan check adds to Confirm requirements for a small-track task (intent is checked by G0 already). */
const PLAN_ARTIFACTS = Object.freeze(ARTIFACTS.filter((name) => name !== ARTIFACT.INTENT));
/** @returns {Diagnostic} */
const errorDiagnostic = (
  /** @type {string} */ code,
  /** @type {string} */ message
) => ({ level: DIAGNOSTIC_LEVEL.ERROR, code, message });
const isError = (/** @type {Diagnostic} */ item) => item.level === DIAGNOSTIC_LEVEL.ERROR;

/** Diagnostics for moving `task` to phase `target`; errors mean the transition is not allowed. */
export const transitionDiagnostics = (/** @type {Task} */ task, /** @type {string} */ target) => {
  const diagnostics = [];
  const expected = PHASES.indexOf(task.phase) + 1;
  if (target === task.phase || PHASES.indexOf(target) !== expected) {
    diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.STATE_TRANSITION, `Cannot transition ${task.phase} → ${target}`));
  }
  if (target === PHASE.PLAN && !hasApproval(task, GATE.G0_CONFIRM)) {
    diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.G0_APPROVAL, "G0 approval evidence is required"));
  }
  if (target === PHASE.BUILD) {
    if (!hasApproval(task, GATE.G1_REVIEW)) {
      diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.G1_APPROVAL, "G1 approval evidence is required"));
    }
    for (const decision of task.decisions) {
      if (decision.status === DECISION_STATUS.UNRESOLVED) {
        diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.UNRESOLVED_DECISION, `Decision ${decision.id} is unresolved`));
      }
    }
  }
  if (target === PHASE.WRAP) {
    if (!hasVerification(task)) {
      diagnostics.push(errorDiagnostic(
        DIAGNOSTIC_CODE.VERIFY_EVIDENCE,
        "Latest current-build verification evidence must pass for every affected area"
      ));
    }
    if (!hasReview(task)) {
      diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.REVIEW_EVIDENCE, "Latest current-build code-review evidence must pass"));
    }
    if (!hasCurrentBuildApproval(task, GATE.G2_CODEREVIEW)) {
      diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.G2_APPROVAL, "Current-build G2 approval evidence is required"));
    }
  }
  if (target === PHASE.DONE && !task.lessonDisposition) {
    diagnostics.push(errorDiagnostic(
      DIAGNOSTIC_CODE.LESSON_DISPOSITION,
      "Wrap must record lessons or an explicit no-lesson disposition"
    ));
  }
  return diagnostics;
};

/** Move an active task to phase `target` when its diagnostics allow it; mutates and returns the task. */
export const transitionTask = (/** @type {State} */ state, /** @type {string} */ id, /** @type {string} */ target) => {
  const task = ownEntry(state.tasks, id);
  if (!task) throw new Error(`Unknown active task: ${id}`);
  if (terminal(task)) throw new Error(`Terminal task cannot transition: ${id}`);
  const errors = transitionDiagnostics(task, target).filter(isError);
  if (errors.length) throw new Error(errors.map((item) => item.message).join("; "));
  task.phase = target;
  task.gate = phaseGate(target);
  task.status = target === PHASE.DONE ? TASK_STATUS.DONE : TASK_STATUS.ACTIVE;
  delete task.legacyG2Wait;
  task.updatedAt = new Date().toISOString();
  return task;
};

/** Pause a task with a durable handoff record; an identical repeat is a no-op. */
export const handoffTask = (
  /** @type {State} */ state,
  /** @type {string} */ id,
  /** @type {string} */ kind,
  /** @type {string} */ reason,
  /** @type {string} */ source,
  recordedAt = new Date().toISOString()
) => {
  const task = ownEntry(state.tasks, id);
  if (!task || terminal(task) || !HANDOFF_KINDS.includes(kind)) throw new Error(`Task cannot enter handoff: ${id}`);
  audited(reason, source);
  if (task.handoff) {
    if (task.handoff.kind === kind && task.handoff.reason === reason && task.handoff.source === source) return task;
    throw new Error(`Task already has a different handoff: ${id}`);
  }
  task.status = TASK_STATUS.PAUSED;
  task.handoff = { kind, reason, source, recordedAt };
  delete task.legacyG2Wait;
  task.updatedAt = recordedAt;
  return task;
};

/** Close a task without completing it; an identical repeat is a no-op. */
export const closeTask = (
  /** @type {State} */ state,
  /** @type {string} */ id,
  /** @type {string} */ reason,
  /** @type {string} */ source,
  recordedAt = new Date().toISOString()
) => {
  const task = ownEntry(state.tasks, id);
  if (!task || task.status === TASK_STATUS.DONE || task.status === TASK_STATUS.SUPERSEDED) throw new Error(`Task cannot be closed: ${id}`);
  audited(reason, source);
  if (task.status === TASK_STATUS.CLOSED) {
    if (task.closure?.reason === reason && task.closure.source === source) return task;
    throw new Error(`Task is already closed with different metadata: ${id}`);
  }
  task.status = TASK_STATUS.CLOSED;
  task.closure = { reason, source, recordedAt };
  delete task.handoff;
  delete task.successorTaskId;
  delete task.legacyG2Wait;
  task.updatedAt = recordedAt;
  return task;
};

/** True for a task that may replace another: a fresh, unapproved pre-G0 task not already linked elsewhere. */
const isFreshSuccessor = (/** @type {Task} */ successor, /** @type {string} */ id) => {
  return successor.phase === PHASE.CLARIFY
    && successor.gate === GATE.G0_CONFIRM
    && !terminal(successor)
    && !hasApproval(successor, GATE.G0_CONFIRM)
    && !(successor.predecessorTaskId && successor.predecessorTaskId !== id);
};

/** Supersede a task by a fresh successor task; an identical repeat is a no-op. */
export const supersedeTask = (
  /** @type {State} */ state,
  /** @type {string} */ id,
  /** @type {string} */ successorId,
  /** @type {string} */ reason,
  /** @type {string} */ source,
  recordedAt = new Date().toISOString()
) => {
  const task = ownEntry(state.tasks, id);
  const successor = ownEntry(state.tasks, successorId);
  audited(reason, source);
  const unsupersedable = !task
    || task.status === TASK_STATUS.DONE
    || task.status === TASK_STATUS.CLOSED
    || !successor
    || id === successorId;
  if (unsupersedable) throw new Error(`Task cannot be superseded: ${id}`);
  if (task.status === TASK_STATUS.SUPERSEDED) {
    if (task.successorTaskId === successorId && task.closure?.reason === reason && task.closure.source === source) return task;
    throw new Error(`Task is already superseded with different metadata: ${id}`);
  }
  if (!isFreshSuccessor(successor, id)) throw new Error(`Successor must be a fresh pre-G0 task: ${successorId}`);
  task.status = TASK_STATUS.SUPERSEDED;
  task.closure = { reason, source, recordedAt };
  task.successorTaskId = successorId;
  delete task.handoff;
  delete task.legacyG2Wait;
  task.updatedAt = recordedAt;
  successor.predecessorTaskId = id;
  successor.updatedAt = recordedAt;
  validateState(state);
  return task;
};

/** Reopen a handed-off build task at G1 (plan phase), recording a failing G1 approval. */
export const reopenTask = (
  /** @type {State} */ state,
  /** @type {string} */ id,
  /** @type {string} */ target,
  /** @type {string} */ reason,
  /** @type {string} */ source,
  recordedAt = new Date().toISOString()
) => {
  const task = ownEntry(state.tasks, id);
  audited(reason, source);
  const cannotReopen = !task
    || target !== PHASE.PLAN
    || task.phase !== PHASE.BUILD
    || task.status !== TASK_STATUS.PAUSED
    || !task.handoff;
  if (cannotReopen) throw new Error(`Task cannot reopen G1: ${id}`);
  task.evidence.push({
    kind: EVIDENCE_KIND.APPROVAL,
    gate: GATE.G1_REVIEW,
    result: EVIDENCE_RESULT.FAIL,
    source,
    detail: `Reopened G1: ${reason}`,
    recordedAt
  });
  for (const item of task.tasks) {
    if (item.status !== ITEM_STATUS.DEFERRED) item.status = ITEM_STATUS.TODO;
  }
  task.phase = PHASE.PLAN;
  task.gate = GATE.G1_REVIEW;
  task.status = TASK_STATUS.ACTIVE;
  delete task.handoff;
  delete task.track; // a reopened plan always goes through a separate Approve plan
  task.updatedAt = recordedAt;
  return task;
};

const safeArtifactTarget = (/** @type {string} */ root, /** @type {string} */ path) => {
  assertNoSymlinkPath(root, path);
  return join(resolve(root), path);
};

const artifactContent = (/** @type {string} */ root, /** @type {string | undefined} */ path) => {
  if (!path) return undefined;
  try {
    const target = safeArtifactTarget(root, path);
    return existsSync(target) ? readFileSync(target, "utf8") : undefined;
  } catch {
    return undefined; /* intentional: unreadable/unsafe artifact is treated as absent */
  }
};

/** The blocking instruction for an artifact written to the plain task folder while state records a stamped one; first for that artifact. */
const misplacedDiagnostics = (/** @type {string} */ root, /** @type {Task} */ task, /** @type {string} */ path, /** @type {string} */ name) => {
  const twin = misplacedArtifactTwin(root, task.id, path);
  if (!twin) return [];
  // The workplan is generated, so only the stray copy has to go; for the others the agent decides which text stays.
  const instruction = name === ARTIFACT.WORKPLAN
    ? `${path} is generated by the workflow; delete ${twin}`
    : `put the text you intend in ${path}, then delete ${twin}`;
  return [errorDiagnostic(DIAGNOSTIC_CODE.ARTIFACT_MISPLACED, `${twin} is not this task's file; ${instruction}`)];
};

/** A second stamped folder of the task would win lookups by id over the recorded one: blocking, with the way out. */
const strayFolderDiagnostics = (/** @type {string} */ root, /** @type {Task} */ task, /** @type {State} */ state) => {
  const recordedDir = recordedDirNamesOf(task)[0];
  if (!recordedDir) return [];
  return strayTaskDirs(root, task.id, recordedDir, recordedTaskDirNames(state ?? { tasks: {} })).map((/** @type {string} */ name) => errorDiagnostic(
    DIAGNOSTIC_CODE.ARTIFACT_MISPLACED,
    `${TASK_DATA_REL}/${name} is a second folder for this task; move what you need into ${TASK_DATA_REL}/${recordedDir}, then delete it`
  ));
};

const artifactDiagnostics = (
  /** @type {string} */ root,
  /** @type {Task} */ task,
  /** @type {readonly string[]} */ names
) => names.flatMap((/** @type {string} */ name) => {
  const path = task.artifacts[name];
  if (!path) return [errorDiagnostic(DIAGNOSTIC_CODE.ARTIFACT_REFERENCE, `${name} artifact is not referenced`)];
  const misplaced = misplacedDiagnostics(root, task, path, name);
  try {
    return existsSync(safeArtifactTarget(root, path))
      ? misplaced
      : [...misplaced, errorDiagnostic(DIAGNOSTIC_CODE.ARTIFACT_MISSING, `${path} does not exist`)];
  } catch (error) {
    return [...misplaced, errorDiagnostic(DIAGNOSTIC_CODE.ARTIFACT_UNSAFE, error instanceof Error ? error.message : String(error))];
  }
});

/** One error per heading that `content` lacks; `label` names the document in the message. A missing document yields none. */
export const missingHeadingDiagnostics = (
  /** @type {string | undefined} */ content,
  /** @type {readonly string[]} */ headings,
  /** @type {string} */ code,
  /** @type {string} */ label
) => {
  if (content === undefined) return [];
  return headings
    .filter((heading) => !content.includes(heading))
    .map((heading) => errorDiagnostic(code, `${label} is missing ${heading}`));
};

const taskFieldDiagnostics = (/** @type {Task} */ task, /** @type {string} */ taskId, /** @type {string} */ gate) => {
  const diagnostics = [];
  if (task.gate !== gate) diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.GATE_STATE, `Task is at ${task.gate}, not ${gate}`));
  if (CLOSED_TASK_STATUSES.includes(task.status)) {
    diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.TASK_TERMINAL, `Terminal task cannot approve ${gate}`));
  }
  if (task.handoff) {
    diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.TASK_HANDOFF, `Task has unresolved handoff: ${task.handoff.reason}`));
  }
  if (task.id !== taskId) diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.TASK_ID, "Task key and id differ"));
  if (!task.title.trim() || !task.areas.length) {
    diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.TASK_FIELDS, "Task title and affected areas are required"));
  }
  return diagnostics;
};

/** Approve plan checks past the artifact references: decisions, design headings, partition and cross-task overlap. */
const planDiagnostics = (/** @type {string} */ root, /** @type {Task} */ task, /** @type {State} */ state) => [
  ...transitionDiagnostics(task, PHASE.BUILD).filter((item) => item.code === DIAGNOSTIC_CODE.UNRESOLVED_DECISION),
  ...missingHeadingDiagnostics(artifactContent(root, task.artifacts.design), DESIGN_HEADINGS, DIAGNOSTIC_CODE.DESIGN_HEADING, "Design"),
  ...partitionDiagnostics(task, { strict: loopPartitionStrict(root) }),
  ...crossTaskOverlapDiagnostics(task, Object.values(state?.tasks ?? {}))
];

/** A small-track confirmation also approves the plan, so it runs the plan checks too (unless the loop owns the task). */
const smallTrackG0Diagnostics = (/** @type {string} */ root, /** @type {Task} */ task, /** @type {State} */ state) => {
  if (!combinedConfirmationApplies(root, task)) return smallTrackConfirmDiagnostics(root, task);
  return [
    ...artifactDiagnostics(root, task, PLAN_ARTIFACTS),
    ...planDiagnostics(root, task, state),
    ...smallTrackConfirmDiagnostics(root, task)
  ];
};

const g0Diagnostics = (/** @type {string} */ root, /** @type {Task} */ task, /** @type {State} */ state) => [
  ...artifactDiagnostics(root, task, [ARTIFACT.INTENT]),
  ...missingHeadingDiagnostics(artifactContent(root, task.artifacts.intent), INTENT_HEADINGS, DIAGNOSTIC_CODE.INTENT_HEADING, "Intent"),
  ...(isSmallTrack(task) ? smallTrackG0Diagnostics(root, task, state) : [])
];

const g1Diagnostics = (/** @type {string} */ root, /** @type {Task} */ task, /** @type {State} */ state) => [
  ...artifactDiagnostics(root, task, ARTIFACTS),
  ...planDiagnostics(root, task, state)
];

const g2Diagnostics = (/** @type {string} */ root, /** @type {Task} */ task) => {
  const diagnostics = [...artifactDiagnostics(root, task, ARTIFACTS)];
  if (isSmallTrack(task)) diagnostics.push(...smallChangeExceededDiagnostics(root, task));
  if (task.tasks.some((item) => !SETTLED_ITEM_STATUSES.includes(item.status))) {
    diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.TASKS_OPEN, "Build tasks remain open"));
  }
  for (const area of task.areas) {
    if (!hasAreaVerification(task, area)) {
      diagnostics.push(errorDiagnostic(
        DIAGNOSTIC_CODE.VERIFY_EVIDENCE,
        `Latest post-G1 verification evidence must pass for affected area: ${area}`
      ));
    }
  }
  if (!hasReview(task)) {
    diagnostics.push(errorDiagnostic(DIAGNOSTIC_CODE.REVIEW_EVIDENCE, "Latest post-G1 code-review evidence must pass"));
  }
  const bounds = repairBounds(task);
  if (!isLegacyG2Wait(task) && (bounds.verifyExhausted || bounds.reviewExhausted)) {
    diagnostics.push(errorDiagnostic(
      DIAGNOSTIC_CODE.REPAIR_BOUND,
      "Repair bound exhausted; record a durable handoff instead of presenting G2"
    ));
  }
  return diagnostics;
};

/** Gate-specific diagnostics keyed by gate. */
const GATE_CHECKS = Object.freeze({
  [GATE.G0_CONFIRM]: g0Diagnostics,
  [GATE.G1_REVIEW]: g1Diagnostics,
  [GATE.G2_CODEREVIEW]: g2Diagnostics
});

/** All diagnostics for presenting or approving `gate` on a task; a passing check ends with a GATE_OK info entry. */
export const checkGate = (/** @type {string} */ root, /** @type {State} */ state, /** @type {string} */ taskId, /** @type {string} */ gate) => {
  const task = ownEntry(state.tasks, taskId);
  if (!task) return [errorDiagnostic(DIAGNOSTIC_CODE.TASK_UNKNOWN, `Unknown active task: ${taskId}`)];
  const diagnostics = taskFieldDiagnostics(task, taskId, gate);
  diagnostics.push(...(ownEntry(GATE_CHECKS, gate)?.(root, task, state) ?? []));
  diagnostics.push(...strayFolderDiagnostics(root, task, state));
  if (!diagnostics.some(isError)) {
    diagnostics.push({ level: DIAGNOSTIC_LEVEL.INFO, code: DIAGNOSTIC_CODE.GATE_OK, message: `${gate} checks passed for ${taskId}` });
  }
  return diagnostics;
};

const assertGateWait = (/** @type {Task} */ task, /** @type {string} */ gate) => {
  if (task.gate !== gate || task.status !== TASK_STATUS.BLOCKED_ON_USER) throw new Error(`Task must be blocked_on_user at ${gate}`);
};

const assertGatePasses = (/** @type {string} */ root, /** @type {State} */ state, /** @type {string} */ taskId, /** @type {string} */ gate) => {
  const errors = checkGate(root, state, taskId, gate).filter(isError);
  if (errors.length) throw new Error(errors.map((item) => item.message).join("; "));
};

const approval = (
  /** @type {string} */ gate,
  /** @type {string} */ source,
  /** @type {string} */ recordedAt
) => ({ kind: EVIDENCE_KIND.APPROVAL, gate, result: EVIDENCE_RESULT.PASS, source, recordedAt });

/** A combined small-track confirmation already took effect: the task is in build with passing G0 and G1 approvals. */
const combinedConfirmationDone = (/** @type {Task} */ task) => {
  return task.phase === PHASE.BUILD && hasApproval(task, GATE.G0_CONFIRM) && hasApproval(task, GATE.G1_REVIEW);
};

/** Restore `task` in place to `snapshot` (a deep copy taken before the combined confirmation), dropping any added key. */
const restoreTask = (/** @type {Task} */ task, /** @type {Task} */ snapshot) => {
  for (const key of Object.keys(task)) delete /** @type {Record<string, unknown>} */ (task)[key];
  Object.assign(task, snapshot);
};

/**
 * One human confirmation of a small-track task records two approvals in one step: G0 (→ plan), then G1 with a source
 * marking the combined confirmation (→ build). Both records keep `buildBoundary` and every G2 check unchanged.
 */
const approveCombinedConfirmation = (
  /** @type {string} */ root,
  /** @type {State} */ state,
  /** @type {Task} */ task,
  /** @type {string} */ source,
  /** @type {string} */ recordedAt
) => {
  if (combinedConfirmationDone(task)) return { task, nextAction: nextAction(task, root), idempotent: true };
  assertGateWait(task, GATE.G0_CONFIRM);
  assertGatePasses(root, state, task.id, GATE.G0_CONFIRM);
  const snapshot = structuredClone(task);
  try {
    task.evidence.push(approval(GATE.G0_CONFIRM, source, recordedAt));
    transitionTask(state, task.id, PHASE.PLAN);
    task.evidence.push(approval(GATE.G1_REVIEW, `${source}${SMALL_CHANGE_COMBINED_SOURCE_SUFFIX}`, recordedAt));
    transitionTask(state, task.id, PHASE.BUILD);
  } catch (error) {
    restoreTask(task, snapshot);
    throw error;
  }
  return { task, nextAction: nextAction(task, root), idempotent: false };
};

/** Record the human approval of `gate` and advance the task; returns { task, nextAction, idempotent }. */
export const approveAndAdvance = (
  /** @type {string} */ root,
  /** @type {State} */ state,
  /** @type {string} */ taskId,
  /** @type {string} */ gate,
  /** @type {string} */ source,
  recordedAt = new Date().toISOString()
) => {
  const task = ownEntry(state.tasks, taskId);
  if (!task) throw new Error(`Unknown active task: ${taskId}`);
  if (CLOSED_TASK_STATUSES.includes(task.status) || task.handoff) throw new Error(`Terminal or handed-off task cannot approve ${gate}`);
  const target = ownEntry(GATE_TARGET, gate);
  if (!target) throw new Error(`Gate ${gate} cannot be approved`);
  if (gate === GATE.G0_CONFIRM && combinedConfirmationApplies(root, task)) return approveCombinedConfirmation(root, state, task, source, recordedAt);
  if (task.phase === target) return { task, nextAction: nextAction(task, root), idempotent: true };
  assertGateWait(task, gate);
  assertGatePasses(root, state, taskId, gate);
  task.evidence.push(approval(gate, source, recordedAt));
  // A loop-owned small-track task fell back to separate gates (SMALL_CHANGE_FALLBACK); from here it is standard.
  if (gate === GATE.G0_CONFIRM) delete task.track;
  transitionTask(state, taskId, target);
  return { task, nextAction: nextAction(task, root), idempotent: false };
};
