/**
 * Result and failure shaping shared by every MCP tool: the success text, the error payloads and the tool-failure log entry.
 */
import { RevisionConflict } from "../repository.mjs";
import { CoordinationConflict } from "../coordination.mjs";
import { FleetConflict } from "../fleet.mjs";
import { FLEET_ERROR_CODE, SERVICE_ERROR_CODE } from "../constants/index.mjs";
import { RateLimitedError, ServiceBusyError, isTypedError } from "../errors.mjs";
import { LOG_LEVEL_ERROR } from "../stderr-log.mjs";

const LOG_EVENT_TOOL_FAILED = "tool_failed";
const LOG_MESSAGE_MAX_CHARS = 500;
const LOG_STACK_MAX_CHARS = 4000;
const JSON_INDENT = 2;

/** Success result: the value as indented JSON text (clients, and tests that read the raw text, rely on this exact form). */
export const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, JSON_INDENT) }] });

/** The message an agent sees for an unexpected failure: no detail of the failure, only the id to find it in the service log. */
export const internalErrorMessage = (requestId) => `Internal error (request ${requestId})`;

/**
 * The payload an agent reads for a failed call. Conflicts and deliberate (typed) errors keep their code and message; a failure of
 * any other kind is unexpected and is replaced by `INTERNAL` plus the request id, so nothing of it (SQL, paths, stacks) is exposed.
 */
export const errorPayload = (error, requestId) => {
  if (error instanceof RevisionConflict) return { code: SERVICE_ERROR_CODE.REVISION_CONFLICT, current: error.current };
  if (error instanceof CoordinationConflict) return { code: SERVICE_ERROR_CODE.COORDINATION_CONFLICT, current: error.current };
  if (error instanceof FleetConflict) return { code: FLEET_ERROR_CODE.FLEET_CONFLICT, current: error.current, message: error.message };
  if (error instanceof RateLimitedError) return { code: SERVICE_ERROR_CODE.RATE_LIMITED, message: error.message };
  if (error instanceof ServiceBusyError) return { code: SERVICE_ERROR_CODE.UNAVAILABLE, message: error.message };
  if (isTypedError(error)) return { code: SERVICE_ERROR_CODE.STATE_ERROR, message: error.message };
  return { code: SERVICE_ERROR_CODE.INTERNAL, message: internalErrorMessage(requestId) };
};

/** Whether a failure is unexpected: its text never reaches the agent. */
export const isUnexpectedError = (error) => errorPayload(error).code === SERVICE_ERROR_CODE.INTERNAL;

/** Failure result: the error payload as compact JSON text. */
export const failure = (error, requestId) => ({ isError: true, content: [{ type: "text", text: JSON.stringify(errorPayload(error, requestId)) }] });

/**
 * One JSON log line for a failed tool call: tool name, error code and message (no arguments, tokens or state payloads).
 * An unexpected failure also logs its error name and stack, because the agent only gets the request id.
 */
export const toolFailureEntry = (tool, error, requestId) => {
  const entry = {
    ts: new Date().toISOString(),
    level: LOG_LEVEL_ERROR,
    event: LOG_EVENT_TOOL_FAILED,
    tool,
    code: errorPayload(error, requestId).code,
    message: (error instanceof Error ? error.message : String(error)).slice(0, LOG_MESSAGE_MAX_CHARS),
  };
  if (entry.code === SERVICE_ERROR_CODE.INTERNAL) {
    entry.errorName = error?.name;
    if (typeof error?.stack === "string") entry.stack = error.stack.slice(0, LOG_STACK_MAX_CHARS);
  }
  if (requestId) entry.requestId = requestId;
  return entry;
};
