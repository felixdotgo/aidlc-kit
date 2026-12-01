/**
 * Result and failure shaping shared by every MCP tool: the success text, the error payloads and the tool-failure log entry.
 */
import { RevisionConflict } from "../repository.mjs";
import { CoordinationConflict } from "../coordination.mjs";
import { FleetConflict } from "../fleet.mjs";
import { FLEET_ERROR_CODE, SERVICE_ERROR_CODE } from "../constants/index.mjs";
import { LOG_LEVEL_ERROR } from "../stderr-log.mjs";

const LOG_EVENT_TOOL_FAILED = "tool_failed";
const LOG_MESSAGE_MAX_CHARS = 500;
const JSON_INDENT = 2;

/** Success result: the value as indented JSON text (clients, and tests that read the raw text, rely on this exact form). */
export const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, JSON_INDENT) }] });

export const errorPayload = (error) => {
  if (error instanceof RevisionConflict) return { code: SERVICE_ERROR_CODE.REVISION_CONFLICT, current: error.current };
  if (error instanceof CoordinationConflict) return { code: SERVICE_ERROR_CODE.COORDINATION_CONFLICT, current: error.current };
  if (error instanceof FleetConflict) return { code: FLEET_ERROR_CODE.FLEET_CONFLICT, current: error.current, message: error.message };
  return { code: SERVICE_ERROR_CODE.STATE_ERROR, message: error instanceof Error ? error.message : String(error) };
};

/** Failure result: the error payload as compact JSON text. */
export const failure = (error) => ({ isError: true, content: [{ type: "text", text: JSON.stringify(errorPayload(error)) }] });

/** One JSON log line for a failed tool call: tool name, error code and message only (no arguments, tokens or state payloads). */
export const toolFailureEntry = (tool, error, requestId) => {
  const entry = {
    ts: new Date().toISOString(),
    level: LOG_LEVEL_ERROR,
    event: LOG_EVENT_TOOL_FAILED,
    tool,
    code: errorPayload(error).code,
    message: (error instanceof Error ? error.message : String(error)).slice(0, LOG_MESSAGE_MAX_CHARS),
  };
  if (requestId) entry.requestId = requestId;
  return entry;
};
