/**
 * UI-only constants shared by the server-rendered views and (through `/assets/constants.js`) the
 * browser scripts. Values mirror `assets/ui/*.js` and `src/ui/views/layout.ts`.
 */

export const THEME = Object.freeze({ SYSTEM: "system", LIGHT: "light", DARK: "dark" } as const);
export const VIEW_MODE = Object.freeze({ KANBAN: "kanban", LIST: "list" } as const);
export const LOG_FILTER = Object.freeze({ IMPORTANT: "important", ALL: "all" } as const);
export const OPEN_CARDS = Object.freeze({ PANEL: "panel", PAGE: "page" } as const);
export const DIFF_WHITESPACE = Object.freeze({ IGNORE: "ignore" } as const);
export const STORAGE_KEY = Object.freeze({
  VIEW: "aidlc-view",
  SETTINGS: "aidlc-settings",
  NEW_TASK_DRAFT: "aidlc-new-task-draft",
  LIVE_LOG_PREFS: "aidlc-live-log"
} as const);
export const SETTING_KEY = Object.freeze({
  THEME: "theme",
  LIVE_POLL: "livePoll",
  NOTIFY: "notify",
  DIFF_WRAP: "diffWrap",
  DIFF_IGNORE_WS: "diffIgnoreWs"
} as const);
export const TOAST_KIND = Object.freeze({ INFO: "info", SUCCESS: "success", WARNING: "warning", DANGER: "danger" } as const);
export const LIVE_STATE = Object.freeze({ OK: "ok", PAUSED: "paused", RECONNECTING: "reconnecting" } as const);
export const LIVE_REGION = Object.freeze({ DRAWER: "drawer" } as const);
export const LOG_ACTOR = Object.freeze({ LEAD: "lead", LOOP: "loop" } as const);
export const LOG_TONE = Object.freeze({ ERROR: "error", WARN: "warn", OK: "ok", MUTED: "muted" } as const);
export const LOG_COMMAND_STATUS = Object.freeze({ IN_PROGRESS: "in_progress" } as const);
export const LOG_EVENT = Object.freeze({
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
  LOOP_STOPPED: "loop_stopped",
  BUILD_DEFERRED: "build_deferred",
  WORKER_IMAGE_BUILD: "worker_image_build",
  WORKER_REPORTED: "worker_reported",
  JOB_INTEGRATED: "job_integrated",
  JOB_SCHEDULED: "job_scheduled",
  DIAGNOSTIC: "diagnostic",
  RESUME: "resume",
  CONTEXT_CHANGED: "context_changed",
  JOBS_ACTIVE: "jobs_active",
  RELEASE_FAILED: "release_failed",
  RESYNC: "resync"
} as const);
export const CLIENT_SCRIPT = Object.freeze({
  COMMON: "common",
  DASHBOARD: "dashboard",
  DETAIL: "detail",
  LIVE_LOG: "live-log",
  CHANGES: "changes",
  CONSTANTS: "constants"
} as const);

export type Theme = (typeof THEME)[keyof typeof THEME];
export type ViewMode = (typeof VIEW_MODE)[keyof typeof VIEW_MODE];
export type ClientScriptName = (typeof CLIENT_SCRIPT)[keyof typeof CLIENT_SCRIPT];
