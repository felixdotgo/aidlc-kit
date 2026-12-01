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

/** Grace between SIGTERM and SIGKILL when a turn's agent process is stopped. */
export const SIGKILL_GRACE_MS = 1000;
/** Largest prompt (UTF-8 bytes) the opencode command line carries: Linux MAX_ARG_STRLEN is 131072 bytes per argv element, NUL included. */
export const OPENCODE_PROMPT_MAX_BYTES = 131072 - 1;
/** Longest a `docker build` of a worker image may run (it downloads the base image and the agent CLI). */
export const WORKER_IMAGE_BUILD_TIMEOUT_MS = 15 * 60 * 1000;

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
  WAITING: "waiting",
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
  TURN_COMPLETED: "turn.completed",
  TURN_FAILED: "turn.failed",
  FILE_CHANGE: "file_change",
  ITEM_STARTED: "item.started",
  WEB_SEARCH: "web_search",
}));
export const DRIVER_EVENTS = Object.freeze(Object.values(DRIVER_EVENT));

/** Driver command outcome statuses. */
export const COMMAND_STATUS = Object.freeze(/** @type {const} */ ({
  COMPLETED: "completed",
  FAILED: "failed",
  ERROR: "error",
  IN_PROGRESS: "in_progress",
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

/** Kinds of task lease holder file. */
export const HOLDER_KIND = Object.freeze(/** @type {const} */ ({
  LEASE: "lease",
  LOCK: "lock",
}));
export const HOLDER_KINDS = Object.freeze(Object.values(HOLDER_KIND));

/** Error codes of the lease holder module. */
export const HOLDER_ERROR_CODE = Object.freeze(/** @type {const} */ ({
  HOLDER_BUSY: "HOLDER_BUSY",
  HOLDER_CORRUPT: "HOLDER_CORRUPT",
}));
export const HOLDER_ERROR_CODES = Object.freeze(Object.values(HOLDER_ERROR_CODE));

/** Whether a loop run starts fresh or resumes a prior run. */
export const LOOP_RUN_MODE = Object.freeze(/** @type {const} */ ({
  RUN: "run",
  RESUME: "resume",
}));
export const LOOP_RUN_MODES = Object.freeze(Object.values(LOOP_RUN_MODE));

/** Result statuses returned by the daemon, supervisor, and fleet loops (run states live in LOOP_RUN_STATE). */
export const LOOP_RESULT_STATUS = Object.freeze(/** @type {const} */ ({
  RECONCILE: "reconcile",
  WAITING: "waiting",
  IDLE: "idle",
  SUPERSEDED: "superseded",
  ACTIVE: "active",
}));
export const LOOP_RESULT_STATUSES = Object.freeze(Object.values(LOOP_RESULT_STATUS));

/** Supervisor gate checkpoint verdicts. */
export const GATE_VERDICT = Object.freeze(/** @type {const} */ ({
  BLOCKED: "blocked",
  WAIT: "wait",
  RESUME: "resume",
}));
export const GATE_VERDICTS = Object.freeze(Object.values(GATE_VERDICT));

/** Event `type` values written to the loop event log. */
export const LOOP_EVENT = Object.freeze(/** @type {const} */ ({
  TURN_START: "turn_start",
  WORKER_TURN_START: "worker_turn_start",
  TURN_END: "turn_end",
  TURN_COMPLETED: "turn_completed",
  AGENT_TEXT: "agent_text",
  AGENT_TOOL: "agent_tool",
  AGENT_EVENT: "agent_event",
  LIFECYCLE_COMMAND: "lifecycle_command",
  GATE: "gate",
  WAITING: "waiting",
  DAEMON_TURN: "daemon_turn",
  DAEMON_TURN_ERROR: "daemon_turn_error",
  DAEMON_POLL: "daemon_poll",
  DAEMON_POLL_ERROR: "daemon_poll_error",
  DAEMON_START: "daemon_start",
  DAEMON_LEASE_LOST: "daemon_lease_lost",
  LOOP_STOPPED: "loop_stopped",
  BUILD_DEFERRED: "build_deferred",
  BUILD_PARTIAL: "build_partial",
  INTEGRATION_BLOCKED: "integration_blocked",
  WORKER_IMAGE_BUILD: "worker_image_build",
  WORKER_REPORTED: "worker_reported",
  JOB_INTEGRATED: "job_integrated",
  JOB_SCHEDULED: "job_scheduled",
  DIAGNOSTIC: "diagnostic",
  RESUME: "resume",
  CONTEXT_CHANGED: "context_changed",
  JOBS_ACTIVE: "jobs_active",
  RELEASE_FAILED: "release_failed",
  RESYNC: "resync",
  HOLDER_RECLAIMED: "holder_reclaimed",
  HOLDER_LOST_CALLBACK_FAILED: "holder_lost_callback_failed",
  HOLDER_HEARTBEAT_FAILED: "holder_heartbeat_failed",
}));
export const LOOP_EVENTS = Object.freeze(Object.values(LOOP_EVENT));

/** Where a loop environment value came from. */
export const ENV_SOURCE = Object.freeze(/** @type {const} */ ({
  SHELL: "shell",
  FILE: "file",
  DERIVED: "derived",
  CONFIG: "config",
}));
export const ENV_SOURCES = Object.freeze(Object.values(ENV_SOURCE));

/** Severity of a loop environment problem. */
export const PROBLEM_LEVEL = Object.freeze(/** @type {const} */ ({
  ERROR: "error",
  WARNING: "warning",
}));
export const PROBLEM_LEVELS = Object.freeze(Object.values(PROBLEM_LEVEL));

/** Effective claim state derived at read time (not stored). */
export const CLAIM_EFFECTIVE_STATE = Object.freeze(/** @type {const} */ ({
  EXPIRED: "expired",
}));
export const CLAIM_EFFECTIVE_STATES = Object.freeze(Object.values(CLAIM_EFFECTIVE_STATE));

/** Kinds of entry listed by the leases report. */
export const LEASE_ENTRY_KIND = Object.freeze(/** @type {const} */ ({
  GUARD: "guard",
  LEASE: "lease",
  LOCK: "lock",
  CLAIM: "claim",
  LEFTOVER: "leftover",
}));
export const LEASE_ENTRY_KINDS = Object.freeze(Object.values(LEASE_ENTRY_KIND));

/** Categories of entry listed by the leases report. */
export const LEASE_ENTRY_CATEGORY = Object.freeze(/** @type {const} */ ({
  GUARD: "guard",
  DAEMON: "daemon",
  TASK: "task",
  LEGACY: "legacy",
  ASSIGNMENT_LOCK: "assignment-lock",
  STATE_LOCK: "state-lock",
  CLAIM: "claim",
  FLEET_LEAD: "fleet-lead",
  FLEET_SUPERVISOR: "fleet-supervisor",
  FLEET_JOB: "fleet-job",
}));
export const LEASE_ENTRY_CATEGORIES = Object.freeze(Object.values(LEASE_ENTRY_CATEGORY));

/** Local assignment claim lease bounds and default, in milliseconds. */
export const CLAIM_LEASE_MS = Object.freeze({ MIN: 1000, MAX: 3600000, DEFAULT: 300000 });
/** Remote coordination lease bounds and default, in milliseconds. */
export const REMOTE_LEASE_MS = Object.freeze({ MIN: 60000, MAX: 3600000, DEFAULT: 300000 });
/** Timeout, in milliseconds, of one git, docker, or loop child command. */
export const COMMAND_TIMEOUT_MS = 30000;
/** Cap, in bytes, on a loop requirement. */
export const REQUIREMENT_MAX_BYTES = 8192;

/** Default per-run lead loop limits. */
export const LOOP_LIMIT_DEFAULTS = Object.freeze({ maxTurns: 12, turnTimeoutMs: 600000, maxStallTurns: 2 });
/** Default fleet-only limits (the per-run loop limits are in LOOP_LIMIT_DEFAULTS). */
export const FLEET_LIMIT_DEFAULTS = Object.freeze({ maxWorkers: 4, leaseMs: 300000, heartbeatMs: 60000 });
/** Maximum allowed value per fleet-only limit; every limit is an integer from 1 to its maximum. */
export const FLEET_LIMIT_BOUNDS = Object.freeze({ maxWorkers: 100, leaseMs: 3600000, heartbeatMs: 600000, pickupTimeoutMs: 3600000 });
/** Maximum allowed value per loop limit; every limit is an integer from 1 to its maximum. A bound without a
 * default in LOOP_LIMIT_DEFAULTS is optional: absent means unlimited. `maxTotalTokens` caps the cumulative
 * input + output tokens of a local run record. */
export const LOOP_LIMIT_BOUNDS = Object.freeze({ maxTurns: 1000, turnTimeoutMs: 3600000, maxStallTurns: 20, maxTotalTokens: 1000000000000 });
/** Maximum number of worker tags a build item may require (`requires`) or a worker may declare (`tags`). */
export const WORKER_TAGS_MAX = 16;
/** Local daemon poll interval bounds and default, in milliseconds. */
export const LOOP_POLL_MS = Object.freeze({ MIN: 1000, MAX: 300000, DEFAULT: 5000 });
/** Required shape of an opencode model: provider/model with an optional #variant. */
export const OPENCODE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*(?:#[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
/** Line a worker emits to signal that its item is complete. */
export const COMPLETION_MARKER = "AI-DLC-ITEM-COMPLETE";
