/**
 * CLI toolkit shared by the installed lifecycle scripts: one argument parser with
 * selectable policies, post-parse validation, project-root discovery, and one
 * failure reporter with selectable output formats and named exit codes.
 */
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { EXIT_CODE } from "./constants/index.mjs";
import { LifecycleError } from "./core/errors.mjs";

const OPTION_PREFIX = "--";
/** Option every lifecycle script accepts to select the project. */
export const ROOT_OPTION = "--root";
const INLINE_VALUE_SEPARATOR = "=";

export { EXIT_CODE };

/** How an unknown option name is treated while parsing. */
export const UNKNOWN_OPTION = Object.freeze({
  /** Throw as soon as the name is seen. */
  REJECT: "reject",
  /** Treat the name as a value option and throw after the whole line parsed. */
  REJECT_AFTER_PARSE: "reject-after-parse",
  /** Treat the name as a value option and leave validation to the caller. */
  COLLECT: "collect",
});

const strictMessages = Object.freeze({
  missingValue: (name) => `${name} requires a value`,
  duplicate: (name) => `Duplicate option: ${name}`,
  unknown: (name) => `Unknown option: ${name}`,
  invalid: (token) => `Invalid option: ${token}`,
  noValue: (name) => `${name} does not accept a value`,
});

/**
 * Parser policies. Each describes one script family's accepted syntax:
 * - STRICT: `--name value`, `--name=value`, `--` ends options, positionals anywhere, unknown names rejected.
 * - LOOSE_INTERLEAVED: `--name value` only, empty values allowed, unknown names collected, positionals anywhere.
 * - LEADING_POSITIONALS: positionals only before the first option, option-like values and `--` accepted as names,
 *   unknown names rejected after the whole line is read, every malformed pair reports `Invalid option`.
 */
export const ARG_POLICY = Object.freeze({
  STRICT: Object.freeze({
    inlineValues: true,
    terminator: true,
    unknown: UNKNOWN_OPTION.REJECT,
    duplicateFirst: true,
    emptyValue: false,
    optionLikeValue: false,
    leadingPositionals: false,
    messages: strictMessages,
  }),
  LOOSE_INTERLEAVED: Object.freeze({
    inlineValues: false,
    terminator: false,
    unknown: UNKNOWN_OPTION.COLLECT,
    duplicateFirst: false,
    emptyValue: true,
    optionLikeValue: false,
    leadingPositionals: false,
    messages: Object.freeze({ ...strictMessages, missingValue: (name) => `Missing value for ${name}` }),
  }),
  LEADING_POSITIONALS: Object.freeze({
    inlineValues: false,
    terminator: false,
    unknown: UNKNOWN_OPTION.REJECT_AFTER_PARSE,
    duplicateFirst: false,
    emptyValue: false,
    optionLikeValue: true,
    leadingPositionals: true,
    messages: Object.freeze({ ...strictMessages, missingValue: (name) => `Invalid option: ${name}`, duplicate: (name) => `Invalid option: ${name}` }),
  }),
});

const isOptionToken = (token) => token.startsWith(OPTION_PREFIX);

/**
 * Parse an argument vector into `{ positionals, values, flags, present }`.
 * `policy` selects the syntax rules (default `ARG_POLICY.STRICT`).
 */
export const parseArguments = (args, { valueOptions = [], booleanOptions = [], policy = ARG_POLICY.STRICT } = {}) => {
  const { messages } = policy;
  const valueNames = new Set(valueOptions);
  const booleanNames = new Set(booleanOptions);
  const positionals = [];
  const values = new Map();
  const flags = new Set();
  const present = new Set();
  const unknownNames = [];
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (positionalOnly || !isOptionToken(token)) {
      if (policy.leadingPositionals && present.size > 0) throw new Error(messages.invalid(token));
      positionals.push(token);
      continue;
    }
    if (policy.terminator && token === OPTION_PREFIX) {
      positionalOnly = true;
      continue;
    }
    const separatorIndex = policy.inlineValues ? token.indexOf(INLINE_VALUE_SEPARATOR) : -1;
    const name = separatorIndex < 0 ? token : token.slice(0, separatorIndex);
    const inlineValue = separatorIndex < 0 ? undefined : token.slice(separatorIndex + 1);
    const known = valueNames.has(name) || booleanNames.has(name);
    if (!known) {
      if (policy.unknown === UNKNOWN_OPTION.REJECT) throw new Error(messages.unknown(name));
      if (policy.unknown === UNKNOWN_OPTION.REJECT_AFTER_PARSE) unknownNames.push(name);
    }
    if (policy.duplicateFirst && present.has(name)) throw new Error(messages.duplicate(name));
    if (booleanNames.has(name)) {
      if (!policy.duplicateFirst && present.has(name)) throw new Error(messages.duplicate(name));
      present.add(name);
      if (inlineValue !== undefined) throw new Error(messages.noValue(name));
      flags.add(name);
      continue;
    }
    const value = inlineValue === undefined ? args[++index] : inlineValue;
    const rejectedEmpty = !policy.emptyValue && value === "";
    const rejectedOptionLike = inlineValue === undefined && !policy.optionLikeValue && value !== undefined && isOptionToken(value);
    if (value === undefined || rejectedEmpty || rejectedOptionLike) throw new Error(messages.missingValue(name));
    if (!policy.duplicateFirst && present.has(name)) throw new Error(messages.duplicate(name));
    present.add(name);
    values.set(name, value);
  }
  if (unknownNames.length > 0) throw new Error(messages.unknown(unknownNames[0]));
  return { positionals, values, flags, present };
};

/** Value of an option parsed by `parseArguments`, or `undefined`. */
export const option = (parsed, name) => parsed.values.get(name);

/** Check parsed arguments against one command's allowed options, positional count, and required options. */
export const validateArguments = (parsed, { minPositionals, maxPositionals = minPositionals, valueOptions = [], booleanOptions = [], requiredOptions = [], usage = "Invalid arguments" }) => {
  const allowed = new Set([ROOT_OPTION, ...valueOptions, ...booleanOptions]);
  for (const name of parsed.present) if (!allowed.has(name)) throw new Error(`${name} is not valid for this command`);
  if (parsed.positionals.length < minPositionals || parsed.positionals.length > maxPositionals) throw new Error(usage);
  for (const name of requiredOptions) if (!parsed.present.has(name)) throw new Error(`${usage}: ${name} is required`);
  return parsed;
};

/** Resolve the project root from `--root` or by walking up to the nearest installed `.agents/aidlc`. */
export const rootOption = (parsed) => {
  const explicit = option(parsed, ROOT_OPTION);
  if (explicit !== undefined) {
    const project = resolve(explicit);
    const marker = join(project, ".agents");
    if (!existsSync(marker) || !lstatSync(marker).isDirectory()) throw new Error(`Explicit project root must contain .agents: ${project}`);
    return project;
  }
  let candidate = resolve(process.cwd());
  while (true) {
    const marker = join(candidate, ".agents/aidlc");
    if (existsSync(marker) && lstatSync(marker).isDirectory()) return candidate;
    const parent = dirname(candidate);
    if (parent === candidate) throw new Error("Project root not found; use --root to select an installed project");
    candidate = parent;
  }
};

/** Failure output formats. All write one record to stderr. */
export const FAIL_FORMAT = Object.freeze({
  /** `{"ok":false,"error":{"message":...,"code"?:...,"hint"?:...}}` */
  JSON_OBJECT: "json-object",
  /** `{"ok":false,"error":"<message>",...extra}` */
  JSON_STRING: "json-string",
  /** `<prefix><message>` */
  TEXT: "text",
});

const defaultExitCodes = (format) => ({
  expected: EXIT_CODE.ERROR,
  unexpected: format === FAIL_FORMAT.JSON_OBJECT ? EXIT_CODE.UNEXPECTED : EXIT_CODE.ERROR,
});

/** `{ code }` for a `LifecycleError`, otherwise nothing: errors from Node itself (`ENOENT`, sqlite) keep the shape they always had. */
const errorCode = (error) => error instanceof LifecycleError ? { code: error.code } : {};

/**
 * Report a failure on stderr in the chosen format and set `process.exitCode`.
 * Options: `format`, `prefix` (TEXT), `message` (override), `extra` (JSON_STRING fields), `indent` (JSON),
 * `exitCodes` (`{ expected, unexpected }`); an error is expected when it is a plain `Error`.
 */
export const fail = (error, { format = FAIL_FORMAT.JSON_OBJECT, prefix = "", message, extra = {}, indent, exitCodes } = {}) => {
  const expected = error instanceof Error && error.name === "Error";
  const text = message ?? (error instanceof Error ? error.message : String(error));
  if (format === FAIL_FORMAT.TEXT) console.error(`${prefix}${text}`);
  else if (format === FAIL_FORMAT.JSON_STRING) console.error(JSON.stringify({ ok: false, error: text, ...extra }, null, indent));
  else console.error(JSON.stringify({ ok: false, error: { message: text, ...errorCode(error), ...(error?.hint ? { hint: error.hint } : {}) } }, null, indent));
  const codes = exitCodes ?? defaultExitCodes(format);
  process.exitCode = expected ? codes.expected : codes.unexpected;
};

/** Failure reporter of the state-style scripts: JSON object on stderr, exit 1 for expected errors, 3 otherwise. */
export const failEntry = (error) => fail(error, { format: FAIL_FORMAT.JSON_OBJECT });
