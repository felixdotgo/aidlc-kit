/**
 * Generates `/assets/constants.js`: a classic script that exposes the shared domain constants to the
 * browser as a deeply frozen `window.AIDLC`.
 */
import {
  EVIDENCE_KIND, EVIDENCE_RESULT, GATE, ITEM_STATUS, LOOP_MODE, LOOP_ROLE, NEXT_ACTION, PHASE, TASK_STATUS, UI_BODY_LIMIT_BYTES,
} from "../model/constants.js";
import { CLIENT_SCRIPT, DIFF_WHITESPACE, LOG_FILTER, OPEN_CARDS, STORAGE_KEY, THEME, VIEW_MODE } from "./ui-constants.js";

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
  UI_BODY_LIMIT_BYTES,
  THEME,
  VIEW_MODE,
  LOG_FILTER,
  OPEN_CARDS,
  DIFF_WHITESPACE,
  STORAGE_KEY,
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
