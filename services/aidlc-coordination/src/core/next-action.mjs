/**
 * Responsibility: derive the single next lifecycle action (`nextAction`) from a task's recorded state.
 * Pure: it reads the task and builds command descriptors plus their formatted strings; nothing else lives in this module.
 */
/** @typedef {import("./types.mjs").Handoff} Handoff */
/** @typedef {import("./types.mjs").CommandContext} CommandContext */
/** @typedef {import("./types.mjs").TaskItem} TaskItem */
/** @typedef {import("./types.mjs").Task} Task */
import {
  CLOSED_TASK_STATUSES, DECISION_STATUS, GATE, HANDOFF_KIND, ITEM_STATUS, NEXT_ACTION, OPEN_ITEM_STATUSES, PHASE, SETTLED_ITEM_STATUSES,
  TASK_STATUS
} from "../constants/index.mjs";
import { COMMAND_PLACEHOLDER, LIFECYCLE_COMMAND, commandDescriptor, formatCommand } from "./commands.mjs";
import { VERIFY_FAILURE_LIMIT, hasReview, hasVerification, repairBounds } from "./evidence.mjs";
import { readyTaskItems } from "./items.mjs";
import { isLegacyG2Wait } from "./migrate.mjs";

/** Build the `{ command, action }` pair of one follow-up: `action` is the descriptor, `command` its formatted string. */
const followUp = (
  /** @type {CommandContext} */ context,
  /** @type {string} */ op,
  /** @type {string} */ taskId,
  /** @type {Record<string, string>} */ args
) => {
  const action = commandDescriptor(op, taskId, args);
  return { command: context.format(action, { root: context.root }), action };
};

const handoffAction = (/** @type {Task} */ task, /** @type {CommandContext} */ context) => {
  const reopen = task.phase === PHASE.BUILD
    ? [{
      id: "reopen_g1",
      ...followUp(context, LIFECYCLE_COMMAND.TASK_REOPEN, task.id, {
        to: PHASE.PLAN,
        reason: COMMAND_PLACEHOLDER.REASON,
        source: COMMAND_PLACEHOLDER.USER_REQUEST_SOURCE
      })
    }]
    : [];
  return {
    classification: NEXT_ACTION.BLOCKED,
    phase: task.phase,
    gate: task.gate,
    reason: /** @type {Handoff} */ (task.handoff).reason,
    actions: [
      ...reopen,
      {
        id: "create_successor",
        ...followUp(context, LIFECYCLE_COMMAND.TASK_CREATE, COMMAND_PLACEHOLDER.NEW_TASK_ID, { title: COMMAND_PLACEHOLDER.TITLE })
      },
      {
        id: "supersede",
        ...followUp(context, LIFECYCLE_COMMAND.TASK_SUPERSEDE, task.id, {
          successor: COMMAND_PLACEHOLDER.NEW_TASK_ID,
          reason: COMMAND_PLACEHOLDER.REASON,
          source: COMMAND_PLACEHOLDER.USER_REQUEST_SOURCE
        })
      },
      {
        id: "close",
        ...followUp(context, LIFECYCLE_COMMAND.TASK_CLOSE, task.id, {
          reason: COMMAND_PLACEHOLDER.REASON,
          source: COMMAND_PLACEHOLDER.USER_REQUEST_SOURCE
        })
      }
    ]
  };
};

const pausedAction = (/** @type {Task} */ task, /** @type {CommandContext} */ context) => ({
  classification: NEXT_ACTION.BLOCKED,
  phase: task.phase,
  gate: task.gate,
  reason: "Task is paused",
  actions: [
    { id: "resume", ...followUp(context, LIFECYCLE_COMMAND.TASK_STATUS, task.id, { status: TASK_STATUS.ACTIVE }) },
    {
      id: "record_handoff",
      ...followUp(context, LIFECYCLE_COMMAND.TASK_HANDOFF, task.id, {
        kind: COMMAND_PLACEHOLDER.KIND,
        reason: COMMAND_PLACEHOLDER.REASON,
        source: COMMAND_PLACEHOLDER.SOURCE
      })
    }
  ]
});

/** The blocked action when a repair bound is exhausted, otherwise undefined. */
const repairExhaustedAction = (/** @type {Task} */ task, /** @type {CommandContext} */ context) => {
  const bounds = repairBounds(task);
  if (!bounds.verifyExhausted && !bounds.reviewExhausted) return undefined;
  const kind = bounds.reviewExhausted ? HANDOFF_KIND.REVIEW_EXHAUSTED : HANDOFF_KIND.REPAIR_EXHAUSTED;
  const exhaustion = bounds.verifyExhausted
    ? `${VERIFY_FAILURE_LIMIT}+ failed verify cycles in: ${bounds.exhaustedAreas.join(", ")}`
    : `${bounds.reviewFailures} failed review passes`;
  return {
    classification: NEXT_ACTION.BLOCKED,
    phase: task.phase,
    gate: task.gate,
    reason: `Repair bound exhausted (${exhaustion}); record a durable handoff`,
    actions: [{
      id: "record_handoff",
      ...followUp(context, LIFECYCLE_COMMAND.TASK_HANDOFF, task.id, {
        kind,
        reason: COMMAND_PLACEHOLDER.EXHAUSTED_REPAIRS_REASON,
        source: COMMAND_PLACEHOLDER.AGENT_SOURCE
      })
    }]
  };
};

/** Open build items and the one to work on next: an in-progress ready item first, else the first ready item. */
export const nextBuildItem = (/** @type {Task} */ task) => {
  const open = task.tasks.filter((item) => OPEN_ITEM_STATUSES.includes(item.status));
  const ready = new Set(readyTaskItems(task).ready);
  const item = open.find((entry) => entry.status === ITEM_STATUS.IN_PROGRESS && ready.has(entry.id))
    ?? open.find((entry) => ready.has(entry.id));
  return { open, item };
};

/** Build-phase progress action: continue an item, report a dependency block, or continue verification/review.
 * `reasons.item(item, open)` and `reasons.finished` supply the human text of the two run_phase variants. */
const buildProgressAction = (
  /** @type {Task} */ task,
  /** @type {CommandContext} */ context,
  /** @type {{ item: (item: TaskItem, open: TaskItem[]) => string, finished: string }} */ reasons
) => {
  const { open, item } = nextBuildItem(task);
  if (item) {
    return {
      classification: NEXT_ACTION.RUN_PHASE,
      phase: task.phase,
      gate: task.gate,
      itemId: item.id,
      remainingItems: open.length,
      ...followUp(context, LIFECYCLE_COMMAND.PHASE_CONTEXT, task.id, { phase: PHASE.BUILD, itemId: item.id }),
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
    ...followUp(context, LIFECYCLE_COMMAND.PHASE_CONTEXT, task.id, { phase: PHASE.BUILD }),
    reason: reasons.finished
  };
};

const PREMATURE_G2_REASONS = Object.freeze({
  item: (/** @type {TaskItem} */ item) => `Invalid premature G2 wait; continue build item ${item.id}`,
  finished: "Invalid premature G2 wait; continue verification and adversarial review before presenting G2"
});

const BUILD_REASONS = Object.freeze({
  item: (
    /** @type {TaskItem} */ item,
    /** @type {TaskItem[]} */ open
  ) => `Continue build item ${item.id}; ${open.length} actionable item(s) remain before verification, review, and G2`,
  finished: "All build items are terminal; continue verification, adversarial review, and G2 preparation"
});

const hasUnresolvedDecision = (/** @type {Task} */ task) => task.decisions.some((decision) => decision.status === DECISION_STATUS.UNRESOLVED);

const g2WaitIsPremature = (/** @type {Task} */ task) => {
  return task.tasks.some((item) => !SETTLED_ITEM_STATUSES.includes(item.status)) || !hasVerification(task) || !hasReview(task);
};

/**
 * The next lifecycle action of `task`; `root` qualifies the commands with the project root.
 * Every follow-up carries `action` (a command descriptor) and `command` (that descriptor formatted by `options.format`,
 * default the local CLI formatter; pass `formatRemoteCommand` for the fleet CLI).
 * @param {Task} task
 * @param {string} [root]
 * @param {{ format?: CommandContext["format"] }} [options]
 */
export const nextAction = (task, root, { format = formatCommand } = {}) => {
  const context = { root, format };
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
      ...followUp(context, LIFECYCLE_COMMAND.PHASE_CONTEXT, task.id, { phase: PHASE.PLAN }),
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
      ...followUp(context, LIFECYCLE_COMMAND.TASK_STATUS, task.id, { status: TASK_STATUS.ACTIVE }),
      reason: "Recover invalid wait at a gateless wrap phase before continuing wrap"
    };
  }
  if (task.status === TASK_STATUS.BLOCKED_ON_USER) {
    return {
      classification: NEXT_ACTION.AWAIT_USER,
      phase: task.phase,
      gate: task.gate,
      ...followUp(context, LIFECYCLE_COMMAND.GATE_APPROVE, task.id, {
        gate: task.gate,
        source: COMMAND_PLACEHOLDER.USER_APPROVAL_SOURCE
      }),
      reason: `Explicit human approval is required at ${task.gate}`
    };
  }
  if (task.phase === PHASE.BUILD) return buildProgressAction(task, context, BUILD_REASONS);
  return {
    classification: NEXT_ACTION.RUN_PHASE,
    phase: task.phase,
    gate: task.gate,
    ...followUp(context, LIFECYCLE_COMMAND.PHASE_CONTEXT, task.id, { phase: task.phase }),
    reason: `Continue ${task.phase} until the next human gate, real blocker, or completion`
  };
};
