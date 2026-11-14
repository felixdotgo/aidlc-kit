/**
 * Loop and fleet domain constants: modes, providers, roles, claim and job states, limits, and driver events.
 */

/** Loop operating modes. */
export const LOOP_MODE = Object.freeze(/** @type {const} */ ({
  OFF: "off",
  LOCAL: "local",
  FLEET: "fleet",
}));
export const LOOP_MODES = Object.freeze(Object.values(LOOP_MODE));

/** Agent providers, in roster order. */
export const PROVIDER = Object.freeze(/** @type {const} */ ({
  CODEX: "codex",
  CLAUDE: "claude",
  OPENCODE: "opencode",
}));
export const PROVIDERS = Object.freeze(Object.values(PROVIDER));

/** Fleet credential roles. */
export const LOOP_ROLE = Object.freeze(/** @type {const} */ ({
  LEAD: "lead",
  WORKER: "worker",
  REVIEWER: "reviewer",
}));
export const LOOP_ROLES = Object.freeze(Object.values(LOOP_ROLE));

/** Coordination workspace membership roles. */
export const COORDINATION_ROLE = Object.freeze(/** @type {const} */ ({
  READER: "reader",
  COMMENTER: "commenter",
  WRITER: "writer",
  ADMIN: "admin",
}));
export const COORDINATION_ROLES = Object.freeze(Object.values(COORDINATION_ROLE));

/** Fleet CLI process roles. */
export const FLEET_PROCESS_ROLE = Object.freeze(/** @type {const} */ ({
  COORDINATOR: "coordinator",
  FEATURE: "feature",
  WORKER: "worker",
  SUPERVISOR: "supervisor",
}));
export const FLEET_PROCESS_ROLES = Object.freeze(Object.values(FLEET_PROCESS_ROLE));

/** Local assignment claim states. */
export const CLAIM_STATUS = Object.freeze(/** @type {const} */ ({
  LEASED: "leased",
  REPORTED: "reported",
  UNCERTAIN: "uncertain",
  INTEGRATED: "integrated",
  RELEASED: "released",
}));
export const CLAIM_STATUSES = Object.freeze(Object.values(CLAIM_STATUS));

/** Fleet job states. */
export const JOB_STATUS = Object.freeze(/** @type {const} */ ({
  READY: "ready",
  LEASED: "leased",
  REPORTED: "reported",
  UNCERTAIN: "uncertain",
  INTEGRATED: "integrated",
}));
export const JOB_STATUSES = Object.freeze(Object.values(JOB_STATUS));

/** Loop run states. */
export const LOOP_RUN_STATE = Object.freeze(/** @type {const} */ ({
  RUNNING: "running",
  GATE: "gate",
  PAUSED: "paused",
  BLOCKED: "blocked",
  TERMINAL: "terminal",
  COMPLETE: "complete",
  STOPPED: "stopped",
}));
export const LOOP_RUN_STATES = Object.freeze(Object.values(LOOP_RUN_STATE));

/** Holder and lease entry states. */
export const LEASE_STATE = Object.freeze(/** @type {const} */ ({
  ABSENT: "absent",
  LIVE: "live",
  STALE: "stale",
  CORRUPT: "corrupt",
  EXPIRED: "expired",
}));
export const LEASE_STATES = Object.freeze(Object.values(LEASE_STATE));

/** Task lease holder activities. */
export const HOLDER_ACTIVITY = Object.freeze(/** @type {const} */ ({
  TURN: "turn",
}));
export const HOLDER_ACTIVITIES = Object.freeze(Object.values(HOLDER_ACTIVITY));

/** Durable supervisor gate checkpoint statuses. */
export const GATE_CHECKPOINT_STATUS = Object.freeze(/** @type {const} */ ({
  PENDING: "pending",
  CONSUMED: "consumed",
  REJECTED: "rejected",
  APPROVED: "approved",
}));
export const GATE_CHECKPOINT_STATUSES = Object.freeze(Object.values(GATE_CHECKPOINT_STATUS));

/** Operation kinds a lead proposes through the broker. */
export const LEAD_OPERATION_KIND = Object.freeze(/** @type {const} */ ({
  ARTIFACT: "artifact",
  DECISION: "decision",
  ITEM: "item",
}));
export const LEAD_OPERATION_KINDS = Object.freeze(Object.values(LEAD_OPERATION_KIND));

/** Task runtime migration entry actions. */
export const RUNTIME_MIGRATION_ACTION = Object.freeze(/** @type {const} */ ({
  MOVED: "moved",
  SKIPPED: "skipped",
  WOULD_MOVE: "would-move",
}));
export const RUNTIME_MIGRATION_ACTIONS = Object.freeze(Object.values(RUNTIME_MIGRATION_ACTION));

/** Fleet coordination error codes. */
export const FLEET_ERROR_CODE = Object.freeze(/** @type {const} */ ({
  FLEET_CONFLICT: "FLEET_CONFLICT",
}));
export const FLEET_ERROR_CODES = Object.freeze(Object.values(FLEET_ERROR_CODE));

/** Agent driver stream event and item types. */
export const DRIVER_EVENT = Object.freeze(/** @type {const} */ ({
  THREAD_STARTED: "thread.started",
  ITEM_COMPLETED: "item.completed",
  AGENT_MESSAGE: "agent_message",
  COMMAND_EXECUTION: "command_execution",
  TOOL_USE: "tool_use",
  TOOL_RESULT: "tool_result",
  STEP_FINISH: "step_finish",
  TEXT: "text",
  RESULT: "result",
  ERROR: "error",
}));
export const DRIVER_EVENTS = Object.freeze(Object.values(DRIVER_EVENT));

/** Driver command outcome statuses. */
export const COMMAND_STATUS = Object.freeze(/** @type {const} */ ({
  COMPLETED: "completed",
  FAILED: "failed",
  ERROR: "error",
}));
export const COMMAND_STATUSES = Object.freeze(Object.values(COMMAND_STATUS));

/** Driver step_finish reasons. */
export const STEP_FINISH_REASON = Object.freeze(/** @type {const} */ ({
  STOP: "stop",
}));
export const STEP_FINISH_REASONS = Object.freeze(Object.values(STEP_FINISH_REASON));

/** Driver tool names. */
export const DRIVER_TOOL = Object.freeze(/** @type {const} */ ({
  SHELL: "shell",
}));
export const DRIVER_TOOLS = Object.freeze(Object.values(DRIVER_TOOL));

/** Default per-run lead loop limits. */
export const LOOP_LIMIT_DEFAULTS = Object.freeze({ maxTurns: 12, turnTimeoutMs: 600000, maxStallTurns: 2 });
/** Maximum allowed value per loop limit; every limit is an integer from 1 to its maximum. */
export const LOOP_LIMIT_BOUNDS = Object.freeze({ maxTurns: 1000, turnTimeoutMs: 3600000, maxStallTurns: 20 });
/** Local daemon poll interval bounds and default, in milliseconds. */
export const LOOP_POLL_MS = Object.freeze({ MIN: 1000, MAX: 300000, DEFAULT: 5000 });
/** Required shape of an opencode model: provider/model with an optional #variant. */
export const OPENCODE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*(?:#[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
/** Line a worker emits to signal that its item is complete. */
export const COMPLETION_MARKER = "AI-DLC-ITEM-COMPLETE";
