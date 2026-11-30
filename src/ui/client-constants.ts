/**
 * Generates `/assets/constants.js`: a classic script that exposes the shared domain constants to the
 * browser as a deeply frozen `window.AIDLC`.
 */
import {
  COMMAND_STATUS, EVIDENCE_KIND, EVIDENCE_RESULT, GATE, ITEM_STATUS, LOOP_EVENT, LOOP_MODE, LOOP_ROLE, LOOP_RUN_STATE, NEXT_ACTION, PHASE, TASK_STATUS,
  UI_BODY_LIMIT_BYTES,
} from "../model/constants.js";
import {
  CLIENT_SCRIPT, DIFF_SIDE, DIFF_WHITESPACE, LIVE_REGION, LIVE_STATE, LOG_ACTOR, LOG_FILTER, LOG_LINES, LOG_TONE, OPEN_CARDS,
  LIVE_POLL, LOG_TAIL_KB, SETTING_KEY, STORAGE_KEY, THEME, TOAST_KIND, VIEW_MODE
} from "./ui-constants.js";

const clientConstants = {
  TASK_STATUS,
  ITEM_STATUS,
  PHASE,
  GATE,
  EVIDENCE_KIND,
  EVIDENCE_RESULT,
  NEXT_ACTION,
  LOOP_MODE,
  LOOP_ROLE,
  LOOP_RUN_STATE,
  LOOP_EVENT,
  COMMAND_STATUS,
  UI_BODY_LIMIT_BYTES,
  THEME,
  VIEW_MODE,
  LOG_FILTER,
  OPEN_CARDS,
  DIFF_WHITESPACE,
  DIFF_SIDE,
  STORAGE_KEY,
  SETTING_KEY,
  LIVE_POLL,
  LOG_TAIL_KB,
  TOAST_KIND,
  LIVE_STATE,
  LIVE_REGION,
  LOG_ACTOR,
  LOG_TONE,
  LOG_LINES,
  CLIENT_SCRIPT
};

export const clientConstantsScript = (): string => [
  "(function () {",
  "  const deepFreeze = (value) => {",
  "    if (value && typeof value === \"object\") {",
  "      Object.values(value).forEach(deepFreeze);",
  "      Object.freeze(value);",
  "    }",
  "    return value;",
  "  };",
  `  window.AIDLC = Object.freeze(deepFreeze(${JSON.stringify(clientConstants)}));`,
  "})();",
  ""
].join("\n");
