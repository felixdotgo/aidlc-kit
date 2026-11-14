/**
 * Responsibility: derive the single next lifecycle action (`nextAction`) from a task's recorded state.
 * Pure: it reads the task and builds command strings; nothing else lives in this module.
 */
import { join, resolve } from "node:path";
import {
  CLOSED_TASK_STATUSES, DECISION_STATUS, GATE, HANDOFF_KIND, ITEM_STATUS, NEXT_ACTION, OPEN_ITEM_STATUSES, PHASE, SETTLED_ITEM_STATUSES,
  TASK_STATUS
} from "../constants/index.mjs";
import { hasReview, hasVerification, repairBounds } from "./evidence.mjs";
import { readyTaskItems } from "./items.mjs";
import { isLegacyG2Wait } from "./migrate.mjs";

const stateScript = "state.mjs";
const contextScript = "context.mjs";
const SCRIPTS_DIR = ".agents/aidlc/scripts";

/** Command-building context: the `--root` suffix and the two script command prefixes. */
const commandContext = (root) => {
  const rootSuffix = root === undefined ? "" : ` --root ${JSON.stringify(resolve(root))}`;
  const script = (name) => root === undefined
    ? `node ${SCRIPTS_DIR}/${name}`
    : `node ${JSON.stringify(join(resolve(root), SCRIPTS_DIR, name))}`;
  return { rootSuffix, stateCommand: script(stateScript), contextCommand: script(contextScript) };
};

const handoffAction = (task, { rootSuffix, stateCommand }) => {
  const reopen = task.phase === PHASE.BUILD
    ? [{
      id: "reopen_g1",
      command: `${stateCommand} task reopen ${task.id} --to plan --reason <reason> --source <explicit-user-request>${rootSuffix}`
    }]
    : [];
  return {
    classification: NEXT_ACTION.BLOCKED,
    phase: task.phase,
    gate: task.gate,
    reason: task.handoff.reason,
    actions: [
      ...reopen,
      { id: "create_successor", command: `${stateCommand} task create <new-task-id> --title <title>${rootSuffix}` },
      {
        id: "supersede",
        command: `${stateCommand} task supersede ${task.id} --successor <new-task-id> --reason <reason> `
          + `--source <explicit-user-request>${rootSuffix}`
      },
      { id: "close", command: `${stateCommand} task close ${task.id} --reason <reason> --source <explicit-user-request>${rootSuffix}` }
    ]
  };
};

const pausedAction = (task, { rootSuffix, stateCommand }) => ({
  classification: NEXT_ACTION.BLOCKED,
  phase: task.phase,
  gate: task.gate,
  reason: "Task is paused",
  actions: [
    { id: "resume", command: `${stateCommand} task status ${task.id} --status active${rootSuffix}` },
    { id: "record_handoff", command: `${stateCommand} task handoff ${task.id} --kind <kind> --reason <reason> --source <source>${rootSuffix}` }
  ]
});

/** The blocked action when a repair bound is exhausted, otherwise undefined. */
const repairExhaustedAction = (task, { rootSuffix, stateCommand }) => {
  const bounds = repairBounds(task);
  if (!bounds.verifyExhausted && !bounds.reviewExhausted) return undefined;
  const kind = bounds.reviewExhausted ? HANDOFF_KIND.REVIEW_EXHAUSTED : HANDOFF_KIND.REPAIR_EXHAUSTED;
  const exhaustion = bounds.verifyExhausted
    ? `3+ failed verify cycles in: ${bounds.exhaustedAreas.join(", ")}`
    : `${bounds.reviewFailures} failed review passes`;
  return {
    classification: NEXT_ACTION.BLOCKED,
    phase: task.phase,
    gate: task.gate,
    reason: `Repair bound exhausted (${exhaustion}); record a durable handoff`,
    actions: [{
      id: "record_handoff",
      command: `${stateCommand} task handoff ${task.id} --kind ${kind} --reason <summary-of-exhausted-repairs> --source <agent>${rootSuffix}`
    }]
  };
};

/** Open build items and the one to work on next: an in-progress ready item first, else the first ready item. */
export const nextBuildItem = (task) => {
  const open = task.tasks.filter((item) => OPEN_ITEM_STATUSES.includes(item.status));
  const ready = new Set(readyTaskItems(task).ready);
  const item = open.find((entry) => entry.status === ITEM_STATUS.IN_PROGRESS && ready.has(entry.id))
    ?? open.find((entry) => ready.has(entry.id));
  return { open, item };
};

/** Build-phase progress action: continue an item, report a dependency block, or continue verification/review.
 * `reasons.item(item, open)` and `reasons.finished` supply the human text of the two run_phase variants. */
const buildProgressAction = (task, { rootSuffix, contextCommand }, reasons) => {
  const { open, item } = nextBuildItem(task);
  if (item) {
    return {
      classification: NEXT_ACTION.RUN_PHASE,
      phase: task.phase,
      gate: task.gate,
      itemId: item.id,
      remainingItems: open.length,
      command: `${contextCommand} ${task.id} --phase build --item ${item.id}${rootSuffix}`,
      reason: reasons.item(item, open)
    };
  }
  if (open.length) {
    const waiting = readyTaskItems(task).blocked.map((entry) => `${entry.id} waits for ${entry.waitingOn.join(",")}`).join("; ");
    return { classification: NEXT_ACTION.BLOCKED, phase: task.phase, gate: task.gate, reason: `No dependency-ready build item: ${waiting}` };
  }
  return {
    classification: NEXT_ACTION.RUN_PHASE,
    phase: task.phase,
    gate: task.gate,
    remainingItems: 0,
    command: `${contextCommand} ${task.id} --phase build${rootSuffix}`,
    reason: reasons.finished
  };
};

const PREMATURE_G2_REASONS = Object.freeze({
  item: (item) => `Invalid premature G2 wait; continue build item ${item.id}`,
  finished: "Invalid premature G2 wait; continue verification and adversarial review before presenting G2"
});

const BUILD_REASONS = Object.freeze({
  item: (item, open) => `Continue build item ${item.id}; ${open.length} actionable item(s) remain before verification, review, and G2`,
  finished: "All build items are terminal; continue verification, adversarial review, and G2 preparation"
});

const hasUnresolvedDecision = (task) => task.decisions.some((decision) => decision.status === DECISION_STATUS.UNRESOLVED);

const g2WaitIsPremature = (task) => {
  return task.tasks.some((item) => !SETTLED_ITEM_STATUSES.includes(item.status)) || !hasVerification(task) || !hasReview(task);
};

/** The next lifecycle action of `task`; `root` qualifies the commands with the project root. */
export const nextAction = (task, root) => {
  const context = commandContext(root);
  const { rootSuffix, stateCommand, contextCommand } = context;
  if (task.phase === PHASE.DONE) {
    return { classification: NEXT_ACTION.COMPLETE, phase: task.phase, gate: task.gate, reason: "Task is complete" };
  }
  if (CLOSED_TASK_STATUSES.includes(task.status)) {
    return {
      classification: NEXT_ACTION.TERMINAL,
      phase: task.phase,
      gate: task.gate,
      outcome: task.status,
      successorTaskId: task.successorTaskId,
      reason: task.closure?.reason ?? "Task ended without successful completion"
    };
  }
  if (task.handoff) return handoffAction(task, context);
  if (task.status === TASK_STATUS.PAUSED) return pausedAction(task, context);
  if (task.phase === PHASE.BUILD && !isLegacyG2Wait(task)) {
    const exhausted = repairExhaustedAction(task, context);
    if (exhausted) return exhausted;
  }
  if (task.status === TASK_STATUS.BLOCKED_ON_USER && task.gate === GATE.G1_REVIEW && hasUnresolvedDecision(task)) {
    return {
      classification: NEXT_ACTION.RUN_PHASE,
      phase: task.phase,
      gate: task.gate,
      command: `${contextCommand} ${task.id} --phase plan${rootSuffix}`,
      reason: "Invalid premature G1 wait; resolve every decision before presenting G1"
    };
  }
  if (task.status === TASK_STATUS.BLOCKED_ON_USER && task.gate === GATE.G2_CODEREVIEW && g2WaitIsPremature(task)) {
    return buildProgressAction(task, context, PREMATURE_G2_REASONS);
  }
  if (task.status === TASK_STATUS.BLOCKED_ON_USER && task.gate === GATE.NONE) {
    return {
      classification: NEXT_ACTION.RUN_PHASE,
      phase: task.phase,
      gate: task.gate,
      command: `${stateCommand} task status ${task.id} --status active${rootSuffix}`,
      reason: "Recover invalid wait at a gateless wrap phase before continuing wrap"
    };
  }
  if (task.status === TASK_STATUS.BLOCKED_ON_USER) {
    return {
      classification: NEXT_ACTION.AWAIT_USER,
      phase: task.phase,
      gate: task.gate,
      command: `${stateCommand} gate approve ${task.id} --gate ${task.gate} --source <explicit-user-approval>${rootSuffix}`,
      reason: `Explicit human approval is required at ${task.gate}`
    };
  }
  if (task.phase === PHASE.BUILD) return buildProgressAction(task, context, BUILD_REASONS);
  return {
    classification: NEXT_ACTION.RUN_PHASE,
    phase: task.phase,
    gate: task.gate,
    command: `${contextCommand} ${task.id} --phase ${task.phase}${rootSuffix}`,
    reason: `Continue ${task.phase} until the next human gate, real blocker, or completion`
  };
};
