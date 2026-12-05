/**
 * Responsibility: tiny pure helpers (predicates, tokenizer, JSON parsing, audit guard) shared by several core modules.
 */
/** @typedef {import("./types.mjs").Task} Task */
import { readFileSync } from "node:fs";
import { GATE, PHASE_GATE, TERMINAL_TASK_STATUSES } from "../constants/index.mjs";
import { sha256 } from "../util.mjs";

/** Accepted shape of a git SHA recorded on a task. */
export const COMMIT_PATTERN = /^[0-9a-f]{7,64}$/;

/**
 * Own-property lookup for records keyed by user-controlled ids: an id named like an Object.prototype member
 * ("constructor", "toString", ...) is unknown, exactly like any other missing id. Tolerates a missing record.
 * @template T
 * @param {Record<string, T> | undefined | null} record
 * @param {string} key
 * @returns {T | undefined}
 */
export const ownEntry = (record, key) => record !== undefined && record !== null && Object.hasOwn(record, key) ? record[key] : undefined;

/**
 * Store `value` as an own entry of `record` under `key`, even for the key "__proto__" (a plain assignment would replace the
 * prototype and silently drop the entry); validation then reports an invalid key like any other.
 * @template T
 * @param {Record<string, T>} record
 * @param {string} key
 * @param {T} value
 * @returns {T}
 */
export const setOwnEntry = (record, key, value) => {
  Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true });
  return value;
};

/** True when the task status is terminal (done, closed or superseded). */
export const terminal = (/** @type {Task} */ task) => TERMINAL_TASK_STATUSES.includes(task.status);
/** The gate that guards the end of a phase. */
export const phaseGate = (/** @type {string} */ phase) => PHASE_GATE[phase] ?? GATE.NONE;
/** True for a canonical ISO-8601 UTC timestamp string. */
export const iso = (/** @type {unknown} */ value) => {
  return typeof value === "string"
    && Number.isFinite(Date.parse(value))
    && new Date(Date.parse(value)).toISOString() === value;
};
/** True for a non-blank string. */
export const text = (/** @type {unknown} */ value) => typeof value === "string" && Boolean(value.trim());
/** True when `areas` is not a non-empty array of non-blank strings. */
export const invalidAreas = (/** @type {unknown} */ areas) => !Array.isArray(areas) || !areas.length || areas.some((area) => !text(area));
/** Content digest used for archive records and lesson-index freshness. */
export const digest = sha256;

/** Throw unless both the audit reason and source are non-blank. */
export const audited = (/** @type {string} */ reason, /** @type {string} */ source) => {
  if (!text(reason) || !text(source)) throw new Error("Lifecycle mutation requires non-empty --reason and --source");
};

/** Lowercase word tokens (length > 1, de-duplicated) used by lesson search and task listing. */
export const tokens = (/** @type {string} */ value) => {
  return [...new Set(value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((item) => item.length > 1))];
};

/** Parse JSON text; a failure names `label` and an optional recovery hint. */
export const parseJsonText = (/** @type {string} */ content, /** @type {string} */ label, recovery = "") => {
  try {
    return JSON.parse(content);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} is corrupted or unreadable: ${reason}${recovery ? `; ${recovery}` : ""}`);
  }
};

/** Read and parse a JSON file with `parseJsonText` error reporting. */
export const parseJsonFile = (
  /** @type {string} */ path,
  /** @type {string} */ label,
  recovery = ""
) => parseJsonText(readFileSync(path, "utf8"), label, recovery);
