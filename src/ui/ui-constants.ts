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
/** Every key of the client settings store (`localStorage["aidlc-settings"]`, see `assets/ui/settings.js`). */
export const SETTING_KEY = Object.freeze({
  THEME: "theme",
  LOG_FILTER: "logFilter",
  LOG_RAW: "logRaw",
  LIVE_POLL: "livePoll",
  NOTIFY: "notify",
  DIFF_WRAP: "diffWrap",
  DIFF_IGNORE_WS: "diffIgnoreWs",
  LOG_TAIL_KB: "logTailKb",
  OPEN_CARDS: "openCards"
} as const);
/** Live-update poll interval choices in milliseconds (`DEFAULT_MS` is the default; `PAUSED_MS` stops polling). */
export const LIVE_POLL = Object.freeze({
  DEFAULT_MS: 1500,
  SLOW_MS: 3000,
  PAUSED_MS: 0,
  CHOICES: Object.freeze([1500, 3000, 0])
} as const);
/** Container log tail size choices in KiB (`DEFAULT` is the default). */
export const LOG_TAIL_KB = Object.freeze({ DEFAULT: 64, CHOICES: Object.freeze([64, 256, 1024]) } as const);
export const TOAST_KIND = Object.freeze({ INFO: "info", SUCCESS: "success", WARNING: "warning", DANGER: "danger" } as const);
export const LIVE_STATE = Object.freeze({ OK: "ok", PAUSED: "paused", RECONNECTING: "reconnecting" } as const);
export const LIVE_REGION = Object.freeze({ NOTIFY: "notify", DAEMON: "daemon", BOARD: "board", DETAIL: "detail", DRAWER: "drawer" } as const);
export const CHANGE_SOURCE = Object.freeze({ ASSIGNMENTS: "assignments", FLEET: "fleet", TASK_RANGE: "task-range", WORKING_TREE: "working-tree", NONE: "none" } as const);
export const CHANGE_FILE_STATUS = Object.freeze({
  ADDED: "added",
  MODIFIED: "modified",
  DELETED: "deleted",
  RENAMED: "renamed",
  COPIED: "copied",
  TYPE_CHANGED: "type-changed",
  UNMERGED: "unmerged",
  UNKNOWN: "unknown",
  UNTRACKED: "untracked"
} as const);
export const LOG_LINES = Object.freeze({ FULL: 2000, DRAWER: 20 } as const);
export const LOG_ACTOR = Object.freeze({ LEAD: "lead", LOOP: "loop" } as const);
export const LOG_TONE = Object.freeze({ ERROR: "error", WARN: "warn", OK: "ok", MUTED: "muted" } as const);
/** Which file version a diff line number refers to: the new file (added and context lines) or the old one (removed lines). */
export const DIFF_SIDE = Object.freeze({ NEW: "new", OLD: "old" } as const);
export const CLIENT_SCRIPT = Object.freeze({
  COMMON: "common",
  DASHBOARD: "dashboard",
  DETAIL: "detail",
  LIVE_LOG: "live-log",
  CHANGES: "changes",
  CHANGES_FEEDBACK: "changes-feedback",
  CONSTANTS: "constants",
  SETTINGS: "settings",
  HTTP: "http",
  NOTIFY: "notify",
  MODAL: "modal",
  MORPH: "morph",
  DRAWER: "drawer",
  LIVE: "live",
  CLIPBOARD: "clipboard",
  SETTINGS_DIALOG: "settings-dialog",
  EDITOR: "editor"
} as const);

export type Theme = (typeof THEME)[keyof typeof THEME];
export type ViewMode = (typeof VIEW_MODE)[keyof typeof VIEW_MODE];
export type ClientScriptName = (typeof CLIENT_SCRIPT)[keyof typeof CLIENT_SCRIPT];

/**
 * The ONE dependency table of the classic client scripts: script -> scripts that must load before it
 * (`constants` is implicit: it always loads first). Each shared module publishes `AIDLC_UI.<name>` and may only
 * use the namespaces of the modules listed here; the emitted `<script>` order is derived from this table.
 */
export const CLIENT_SCRIPT_DEPENDENCIES: Readonly<Record<ClientScriptName, readonly ClientScriptName[]>> = Object.freeze({
  [CLIENT_SCRIPT.CONSTANTS]: [],
  [CLIENT_SCRIPT.SETTINGS]: [],
  [CLIENT_SCRIPT.HTTP]: [],
  [CLIENT_SCRIPT.MODAL]: [],
  [CLIENT_SCRIPT.MORPH]: [],
  [CLIENT_SCRIPT.NOTIFY]: [CLIENT_SCRIPT.SETTINGS],
  [CLIENT_SCRIPT.DRAWER]: [CLIENT_SCRIPT.MODAL, CLIENT_SCRIPT.MORPH],
  [CLIENT_SCRIPT.LIVE]: [CLIENT_SCRIPT.SETTINGS, CLIENT_SCRIPT.NOTIFY, CLIENT_SCRIPT.MORPH, CLIENT_SCRIPT.DRAWER],
  [CLIENT_SCRIPT.CLIPBOARD]: [CLIENT_SCRIPT.NOTIFY],
  [CLIENT_SCRIPT.SETTINGS_DIALOG]: [CLIENT_SCRIPT.SETTINGS, CLIENT_SCRIPT.NOTIFY, CLIENT_SCRIPT.MODAL],
  [CLIENT_SCRIPT.EDITOR]: [CLIENT_SCRIPT.HTTP, CLIENT_SCRIPT.NOTIFY, CLIENT_SCRIPT.MODAL, CLIENT_SCRIPT.LIVE],
  // The page-shell bootstrap wires every shared module, so it loads after all of them.
  [CLIENT_SCRIPT.COMMON]: [
    CLIENT_SCRIPT.SETTINGS, CLIENT_SCRIPT.HTTP, CLIENT_SCRIPT.NOTIFY, CLIENT_SCRIPT.MODAL, CLIENT_SCRIPT.MORPH, CLIENT_SCRIPT.DRAWER,
    CLIENT_SCRIPT.LIVE, CLIENT_SCRIPT.CLIPBOARD, CLIENT_SCRIPT.SETTINGS_DIALOG, CLIENT_SCRIPT.EDITOR
  ],
  [CLIENT_SCRIPT.DASHBOARD]: [CLIENT_SCRIPT.LIVE],
  [CLIENT_SCRIPT.DETAIL]: [
    CLIENT_SCRIPT.SETTINGS, CLIENT_SCRIPT.HTTP, CLIENT_SCRIPT.NOTIFY, CLIENT_SCRIPT.MODAL, CLIENT_SCRIPT.DRAWER, CLIENT_SCRIPT.LIVE
  ],
  [CLIENT_SCRIPT.LIVE_LOG]: [CLIENT_SCRIPT.SETTINGS, CLIENT_SCRIPT.LIVE],
  [CLIENT_SCRIPT.CHANGES]: [CLIENT_SCRIPT.SETTINGS],
  [CLIENT_SCRIPT.CHANGES_FEEDBACK]: [CLIENT_SCRIPT.HTTP, CLIENT_SCRIPT.NOTIFY]
});
