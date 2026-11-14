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
