/**
 * The service's own deliberate errors. A failure raised on purpose (a rule violation, a denial, an unknown id) is an instance of
 * one of these classes, and its message is written for the agent that reads it. Any other error is unexpected: the tool layer
 * replaces its text by `INTERNAL` plus the request id and logs the original. `code` classifies the error inside the service;
 * the code an agent sees on the wire is chosen by `errorPayload` (the rule violations keep `STATE_ERROR`).
 */
import { LIFECYCLE_ERROR_CODE, LifecycleError } from "./core/errors.mjs";

/** Classification codes of the typed errors. */
export const TYPED_ERROR_CODE = Object.freeze({
  VALIDATION: "VALIDATION_ERROR",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  RATE_LIMITED: "RATE_LIMITED",
  UNAVAILABLE: "UNAVAILABLE",
});

/** The text of a rate-limit rejection. */
export const rateLimitedMessage = (retryAfterMs) => `Rate limit exceeded; retry after ${retryAfterMs} ms`;

/** The text of a refusal because the database could not take the request now. */
export const SERVICE_BUSY_MESSAGE = "Service is busy; retry the request";

/** Base of the deliberate errors: carries the stable classification `code`. */
export class TypedError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A request or a state change that breaks a rule or has an invalid shape. */
export class ValidationError extends TypedError {
  constructor(message, options) {
    super(TYPED_ERROR_CODE.VALIDATION, message, options);
  }
}

/** A credential or role that may not do what it asked for. */
export class ForbiddenError extends TypedError {
  constructor(message, options) {
    super(TYPED_ERROR_CODE.FORBIDDEN, message, options);
  }
}

/** A task, feature, job or other record that does not exist. */
export class NotFoundError extends TypedError {
  constructor(message, options) {
    super(TYPED_ERROR_CODE.NOT_FOUND, message, options);
  }
}

/** A principal over its request budget; `retryAfterMs` is how long to wait before the next try. */
export class RateLimitedError extends TypedError {
  constructor(retryAfterMs) {
    super(TYPED_ERROR_CODE.RATE_LIMITED, rateLimitedMessage(retryAfterMs));
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * The database could not take the request right now (no free connection in time, a statement cancelled by its timeout, a
 * serialization failure, a deadlock, a lock that could not be had). The transaction was rolled back and nothing was applied, so the
 * same request, with the same idempotency key, may be sent again.
 */
export class ServiceBusyError extends TypedError {
  constructor(options) {
    super(TYPED_ERROR_CODE.UNAVAILABLE, SERVICE_BUSY_MESSAGE, options);
  }
}

export const isTypedError = (error) => error instanceof TypedError;

/**
 * Whether a failure raised by the lifecycle core is a deliberate rule violation: the core reports those as a plain `Error` or a
 * `LifecycleError`. A `TypeError`, `RangeError`, system error or any other subclass is a bug or an I/O failure.
 */
const isCoreRuleViolation = (error) => error?.constructor === Error || error instanceof LifecycleError;

/** The typed error that stands for a core rule violation; the message is kept as written. */
const fromCoreRuleViolation = (error) =>
  error.code === LIFECYCLE_ERROR_CODE.UNKNOWN_TASK
    ? new NotFoundError(error.message, { cause: error })
    : new ValidationError(error.message, { cause: error });

/**
 * Wrap a lifecycle core function so that the rule violations it raises become typed errors with the same message;
 * every other failure passes through untouched (and stays unexpected).
 */
export const deliberate =
  (coreFunction) =>
  (...args) => {
    try {
      return coreFunction(...args);
    } catch (error) {
      throw isCoreRuleViolation(error) ? fromCoreRuleViolation(error) : error;
    }
  };
