/**
 * Coordination service protocol vocabulary shared by the service and its clients.
 */

/** MCP tool names exposed by the coordination service. */
export const MCP_TOOL = Object.freeze(/** @type {const} */ ({
  STATE_GET: "state_get",
  TASK_GET: "task_get",
  STATE_EVENTS_SINCE: "state_events_since",
  STATE_APPLY: "state_apply",
  WORK_ITEM_REQUEST: "work_item_request",
  BOARD_GET: "board_get",
  COORDINATION_EVENTS_SINCE: "coordination_events_since",
  TASK_THREAD_GET: "task_thread_get",
  BOARD_APPLY: "board_apply",
  TASK_COMMENT_ADD: "task_comment_add",
  TASK_CLAIM: "task_claim",
  FLEET_GET: "fleet_get",
  FEATURE_GET: "feature_get",
  FEATURE_APPLY: "feature_apply",
  FEATURE_READY: "feature_ready",
  SUPERVISOR_CLAIM: "supervisor_claim",
  SUPERVISOR_HEARTBEAT: "supervisor_heartbeat",
  SUPERVISOR_RELEASE: "supervisor_release",
  RUN_CLAIM: "run_claim",
  RUN_HEARTBEAT: "run_heartbeat",
  RUN_RELEASE: "run_release",
  JOB_SCHEDULE: "job_schedule",
  JOB_CLAIM: "job_claim",
  JOB_HEARTBEAT: "job_heartbeat",
  JOB_CHECKPOINT: "job_checkpoint",
  JOB_REPORT: "job_report",
  JOB_ABANDON: "job_abandon",
  JOB_RECOVER: "job_recover",
  JOB_RECONCILE: "job_reconcile",
  GATE_INBOX_GET: "gate_inbox_get",
  GATE_SNAPSHOT_PUT: "gate_snapshot_put",
  GATE_CHECKPOINT_GET: "gate_checkpoint_get",
  GATE_APPROVE: "gate_approve",
  GATE_REJECT: "gate_reject",
  WORKSPACE_WAIT: "workspace_wait",
  SERVICE_INFO: "service_info",
}));
export const MCP_TOOLS = Object.freeze(Object.values(MCP_TOOL));

/** Revision scopes a workspace_wait call can wait on: canonical lifecycle state or the fleet lease/job document. */
export const WAIT_SCOPE = Object.freeze(/** @type {const} */ ({
  STATE: "state",
  FLEET: "fleet",
}));
export const WAIT_SCOPES = Object.freeze(Object.values(WAIT_SCOPE));
/**
 * Bounds of one workspace_wait call: the shortest and longest wait (the longest stays below the client MCP HTTP timeout)
 * and the interval at which a pending wait re-reads the revision to catch writes made by another service instance.
 */
export const WORKSPACE_WAIT_MS = Object.freeze({ MIN: 1, MAX: 15000, RECHECK: 1000 });

/** Lifecycle state commands sent through state_apply (and the gate commands the repository also applies). */
export const STATE_COMMAND = Object.freeze(/** @type {const} */ ({
  REPLACE_STATE: "replaceState",
  UPSERT_TASK: "upsertTask",
  REMOVE_TASK: "removeTask",
  TRANSITION: "transition",
  REPLACE_INDEX: "replaceIndex",
  GATE_APPROVE: "gate_approve",
  GATE_REJECT: "gate_reject",
}));
export const STATE_COMMANDS = Object.freeze(Object.values(STATE_COMMAND));

/** Operation names hashed into the idempotency request fingerprint. */
export const STATE_OPERATION = Object.freeze(/** @type {const} */ ({
  APPLY: "apply",
  GATE_SNAPSHOT_PUT: "gate_snapshot_put",
  GATE_APPROVE: "gate_approve",
  GATE_REJECT: "gate_reject",
}));
export const STATE_OPERATIONS = Object.freeze(Object.values(STATE_OPERATION));

/** Fleet commands applied by the fleet repositories. */
export const FLEET_COMMAND = Object.freeze(/** @type {const} */ ({
  FEATURE_APPLY: "feature_apply",
  SUPERVISOR_CLAIM: "supervisor_claim",
  SUPERVISOR_HEARTBEAT: "supervisor_heartbeat",
  SUPERVISOR_RELEASE: "supervisor_release",
  RUN_CLAIM: "run_claim",
  RUN_HEARTBEAT: "run_heartbeat",
  RUN_RELEASE: "run_release",
  JOB_SCHEDULE: "job_schedule",
  JOB_CLAIM: "job_claim",
  JOB_HEARTBEAT: "job_heartbeat",
  JOB_CHECKPOINT: "job_checkpoint",
  JOB_REPORT: "job_report",
  JOB_ABANDON: "job_abandon",
  JOB_RECOVER: "job_recover",
  JOB_RECONCILE: "job_reconcile",
}));
export const FLEET_COMMANDS = Object.freeze(Object.values(FLEET_COMMAND));
/** Prefix of the supervisor fleet commands. */
export const SUPERVISOR_COMMAND_PREFIX = "supervisor_";

/** Git operation statuses stored by the fleet repositories. */
export const GIT_OPERATION_STATUS = Object.freeze(/** @type {const} */ ({
  PENDING: "pending",
  COMPLETE: "complete",
}));
export const GIT_OPERATION_STATUSES = Object.freeze(Object.values(GIT_OPERATION_STATUS));

/** Coordination board task statuses. */
export const BOARD_STATUS = Object.freeze(/** @type {const} */ ({
  BACKLOG: "backlog",
  READY: "ready",
  IN_PROGRESS: "in_progress",
  BLOCKED: "blocked",
  DONE: "done",
  CANCELLED: "cancelled",
}));
export const BOARD_STATUSES = Object.freeze(Object.values(BOARD_STATUS));

/** Coordination comment intents. */
export const COMMENT_INTENT = Object.freeze(/** @type {const} */ ({
  QUESTION: "question",
  STATUS: "status",
  HANDOFF: "handoff",
  DECISION: "decision",
}));
export const COMMENT_INTENTS = Object.freeze(Object.values(COMMENT_INTENT));

/** Coordination board commands. */
export const BOARD_COMMAND = Object.freeze(/** @type {const} */ ({
  UPSERT_TASK: "upsert_task",
  ADD_COMMENT: "add_comment",
  CLAIM: "claim",
}));
export const BOARD_COMMANDS = Object.freeze(Object.values(BOARD_COMMAND));

/** Coordination board event kinds. */
export const BOARD_EVENT = Object.freeze(/** @type {const} */ ({
  TASK: "task",
  COMMENT: "comment",
  MENTION: "mention",
  CLAIM: "claim",
  CLAIM_EXPIRED: "claim_expired",
}));
export const BOARD_EVENTS = Object.freeze(Object.values(BOARD_EVENT));

/** Coordination comment author types. */
export const AUTHOR_TYPE = Object.freeze(/** @type {const} */ ({
  HUMAN: "human",
  AGENT: "agent",
}));
export const AUTHOR_TYPES = Object.freeze(Object.values(AUTHOR_TYPE));

/** Work item tracker providers reachable through the service. */
export const WORK_ITEM_PROVIDER = Object.freeze(/** @type {const} */ ({
  JIRA: "jira",
  TRELLO: "trello",
  GITHUB_ISSUES: "github-issues",
}));
export const WORK_ITEM_PROVIDERS = Object.freeze(Object.values(WORK_ITEM_PROVIDER));

/** Operations of a work item request. */
export const WORK_ITEM_OPERATION = Object.freeze(/** @type {const} */ ({
  GET: "get",
  UPDATE: "update",
  COMMENT: "comment",
}));
export const WORK_ITEM_OPERATIONS = Object.freeze(Object.values(WORK_ITEM_OPERATION));

/** Error codes returned by the coordination service tools. */
export const SERVICE_ERROR_CODE = Object.freeze(/** @type {const} */ ({
  REVISION_CONFLICT: "REVISION_CONFLICT",
  COORDINATION_CONFLICT: "COORDINATION_CONFLICT",
  STATE_ERROR: "STATE_ERROR",
  INTERNAL: "INTERNAL",
  RATE_LIMITED: "RATE_LIMITED",
  UNAVAILABLE: "UNAVAILABLE",
}));
export const SERVICE_ERROR_CODES = Object.freeze(Object.values(SERVICE_ERROR_CODE));

/** Length bounds of a fleet owner token. */
export const OWNER_TOKEN_LENGTH = Object.freeze({ MIN: 32, MAX: 256 });
/** Minimum length of a fleet bearer token configured on the service. */
export const MIN_FLEET_TOKEN_LENGTH = 24;
/** Minimum length of the reviewer token a loop checks before approving a fleet gate. */
export const MIN_REVIEWER_TOKEN_LENGTH = 16;
/** Length bounds of a dashboard credential file token. */
export const UI_CREDENTIAL_LENGTH = Object.freeze({ MIN: 16, MAX: 256 });
/** Default and maximum page size of coordination listings. */
export const PAGE_LIMIT = Object.freeze({ DEFAULT: 50, MAX: 100 });
