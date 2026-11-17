/**
 * CLI vocabulary constants: command groups and actions of the state, assignment, and loop CLIs.
 */

/** Command groups of the state CLI. */
export const CLI_GROUP = Object.freeze(/** @type {const} */ ({
  TASK: "task",
  FEATURE: "feature",
  DECISION: "decision",
  EVIDENCE: "evidence",
  LESSON: "lesson",
  GATE: "gate",
  STATE: "state",
  MEMORY: "memory",
  RUN: "run",
}));
export const CLI_GROUPS = Object.freeze(Object.values(CLI_GROUP));

/** Command actions of the state CLI. */
export const CLI_ACTION = Object.freeze(/** @type {const} */ ({
  ADD: "add",
  APPROVE: "approve",
  ARCHIVE: "archive",
  CLAIM: "claim",
  CLOSE: "close",
  CREATE: "create",
  FIND: "find",
  HANDOFF: "handoff",
  INBOX: "inbox",
  ITEM: "item",
  LINK: "link",
  LIST: "list",
  MIGRATE: "migrate",
  NEXT: "next",
  NONE: "none",
  PROMOTE: "promote",
  READY: "ready",
  REBUILD: "rebuild",
  RECORD: "record",
  RELEASE: "release",
  REOPEN: "reopen",
  RETIRE: "retire",
  SEARCH: "search",
  SET: "set",
  SETUP: "setup",
  SHOW: "show",
  STATUS: "status",
  SUPERSEDE: "supersede",
  TRACK: "track",
  TRANSITION: "transition",
  VALIDATE: "validate",
}));
export const CLI_ACTIONS = Object.freeze(Object.values(CLI_ACTION));

/** Commands of the assignment CLI. */
export const ASSIGNMENT_COMMAND = Object.freeze(/** @type {const} */ ({
  CLAIM: "claim",
  HEARTBEAT: "heartbeat",
  RECONCILE: "reconcile",
  RELEASE: "release",
  REPORT: "report",
  SHOW: "show",
}));
export const ASSIGNMENT_COMMANDS = Object.freeze(Object.values(ASSIGNMENT_COMMAND));

/** Loop CLI actions. */
export const LOOP_ACTION = Object.freeze(/** @type {const} */ ({
  START: "start",
  STOP: "stop",
  UP: "up",
  DOWN: "down",
  ENV: "env",
  RUN: "run",
  RESUME: "resume",
  STATUS: "status",
  INTAKE: "intake",
  TASKS: "tasks",
  TASK: "task",
  GATE: "gate",
  RESUME_TASK: "resume-task",
  APPROVE: "approve",
  FEEDBACK: "feedback",
  WORKER_IMAGE: "worker-image",
  LEASES: "leases",
  MIGRATE_DATA: "migrate-data",
}));
export const LOOP_ACTIONS = Object.freeze(Object.values(LOOP_ACTION));

/** Explanation shown when the removed `loop resume` action is requested. */
export const LOOP_RESUME_REMOVED_MESSAGE = "loop resume is removed; the daemon auto-resumes actionable tasks — run 'loop start', and re-activate a paused task from the dashboard (resume) or with the task status command";

/** Process exit codes used by the lifecycle scripts. */
export const EXIT_CODE = Object.freeze(/** @type {const} */ ({
  OK: 0,
  ERROR: 1,
  CONTINUATION_REQUIRED: 2,
  UNEXPECTED: 3,
  INTERRUPTED: 130,
}));
