/**
 * Responsibility: describe lifecycle follow-up commands as data and format them for the local CLI or the fleet CLI.
 * Pure: descriptors are `{ op, taskId, args }`; the two formatters turn a descriptor into a ready-to-run shell string.
 * Agents run these strings, so every interpolated value is one shell word (see `shellWord`).
 */
import { join, resolve } from "node:path";

const SCRIPTS_DIR = ".agents/aidlc/scripts";
const SCRIPT_EXTENSION = ".mjs";

/** Local lifecycle scripts a command or a documentation snippet can name. */
export const LOCAL_SCRIPT = Object.freeze({
  STATE: "state.mjs",
  CONTEXT: "context.mjs",
  GATE_CHECK: "gate-check.mjs"
});

const REMOTE_STATE_SCRIPT = "remote-state.mjs";

/**
 * The single mapping from a local script to its fleet counterpart: the fleet script name and the words that
 * follow it. Both `formatRemoteCommand` and `rewriteLocalCommandsInText` read this table.
 */
export const REMOTE_SCRIPT_MAP = Object.freeze({
  [LOCAL_SCRIPT.CONTEXT]: Object.freeze({ script: REMOTE_STATE_SCRIPT, suffix: " phase context" }),
  [LOCAL_SCRIPT.STATE]: Object.freeze({ script: REMOTE_STATE_SCRIPT, suffix: "" }),
  [LOCAL_SCRIPT.GATE_CHECK]: Object.freeze({ script: REMOTE_STATE_SCRIPT, suffix: " gate check" })
});

/** The logical follow-up commands `nextAction` can emit. */
export const LIFECYCLE_COMMAND = Object.freeze({
  PHASE_CONTEXT: "phase_context",
  GATE_APPROVE: "gate_approve",
  TASK_STATUS: "task_status",
  TASK_REOPEN: "task_reopen",
  TASK_CREATE: "task_create",
  TASK_SUPERSEDE: "task_supersede",
  TASK_CLOSE: "task_close",
  TASK_HANDOFF: "task_handoff"
});

/** Placeholders the human or agent fills in before running a command. */
export const COMMAND_PLACEHOLDER = Object.freeze({
  REASON: "<reason>",
  TITLE: "<title>",
  KIND: "<kind>",
  SOURCE: "<source>",
  AGENT_SOURCE: "<agent>",
  NEW_TASK_ID: "<new-task-id>",
  USER_REQUEST_SOURCE: "<explicit-user-request>",
  USER_APPROVAL_SOURCE: "<explicit-user-approval>",
  EXHAUSTED_REPAIRS_REASON: "<summary-of-exhausted-repairs>"
});

/** Per command: the local script, the words after it, and the ordered `args` keys rendered as `--flag value`. */
const COMMAND_SHAPE = Object.freeze({
  [LIFECYCLE_COMMAND.PHASE_CONTEXT]: { script: LOCAL_SCRIPT.CONTEXT, words: "", flags: [["phase", "--phase"], ["itemId", "--item"]] },
  [LIFECYCLE_COMMAND.GATE_APPROVE]: { script: LOCAL_SCRIPT.STATE, words: " gate approve", flags: [["gate", "--gate"], ["source", "--source"]] },
  [LIFECYCLE_COMMAND.TASK_STATUS]: { script: LOCAL_SCRIPT.STATE, words: " task status", flags: [["status", "--status"]] },
  [LIFECYCLE_COMMAND.TASK_REOPEN]: {
    script: LOCAL_SCRIPT.STATE,
    words: " task reopen",
    flags: [["to", "--to"], ["reason", "--reason"], ["source", "--source"]]
  },
  [LIFECYCLE_COMMAND.TASK_CREATE]: { script: LOCAL_SCRIPT.STATE, words: " task create", flags: [["title", "--title"]] },
  [LIFECYCLE_COMMAND.TASK_SUPERSEDE]: {
    script: LOCAL_SCRIPT.STATE,
    words: " task supersede",
    flags: [["successor", "--successor"], ["reason", "--reason"], ["source", "--source"]]
  },
  [LIFECYCLE_COMMAND.TASK_CLOSE]: { script: LOCAL_SCRIPT.STATE, words: " task close", flags: [["reason", "--reason"], ["source", "--source"]] },
  [LIFECYCLE_COMMAND.TASK_HANDOFF]: {
    script: LOCAL_SCRIPT.STATE,
    words: " task handoff",
    flags: [["kind", "--kind"], ["reason", "--reason"], ["source", "--source"]]
  }
});

/**
 * Build a command descriptor.
 * @param {string} op One of `LIFECYCLE_COMMAND`.
 * @param {string} taskId The task id, or a placeholder.
 * @param {Record<string, string>} [args] Real values (phase, item id, gate, status, ...) and placeholders.
 * @returns {{ op: string, taskId: string, args: Record<string, string> }}
 */
export const commandDescriptor = (op, taskId, args = {}) => ({ op, taskId, args });

/**
 * What makes a value unsafe as a bare shell word: nothing in it at all, whitespace or a control character, a character
 * the shell acts on anywhere in a word, a brace list (`{a,b}`, `{1..3}`), or a leading `#` (comment) or `~` (home
 * directory). Everything else is written exactly as given, in any script and with any other punctuation, so a
 * command that was already correct keeps its text.
 */
const SHELL_ACTIVE_CHARACTER = /[\s\u0000-\u001f\u007f|&;<>()$`\\"'*?[\]]/u;
const SHELL_BRACE_LIST = /\{[^{}]*(?:,|\.\.)[^{}]*\}/;
const SHELL_ACTIVE_FIRST_CHARACTER = /^[#~]/;
const needsQuoting = (
  /** @type {string} */ word
) => word === "" || SHELL_ACTIVE_CHARACTER.test(word) || SHELL_BRACE_LIST.test(word) || SHELL_ACTIVE_FIRST_CHARACTER.test(word);

/**
 * Characters a POSIX shell still expands inside double quotes once `JSON.stringify` has escaped `"` and `\`.
 * A backslash is deliberately absent, so a Windows path keeps the double-quoted form it always had, and so is `!`,
 * which only an interactive shell with history expansion treats specially.
 */
const DOUBLE_QUOTE_UNSAFE = /[$`]/;
const SINGLE_QUOTE = "'";
/** A single quote inside a single-quoted shell word: close the quote, add an escaped quote, reopen. */
const ESCAPED_SINGLE_QUOTE = `'\\''`;
/** Placeholders are shown as written (`<reason>`): the reader replaces them before running the command. */
const PLACEHOLDER_VALUES = /** @type {Set<string>} */ (new Set(Object.values(COMMAND_PLACEHOLDER)));
/** Argument that names a build item; it is recorded data, so it is never treated as a placeholder. */
const ITEM_ARGUMENT = "itemId";

const singleQuoted = (/** @type {any} */ value) => `${SINGLE_QUOTE}${value.replaceAll(SINGLE_QUOTE, ESCAPED_SINGLE_QUOTE)}${SINGLE_QUOTE}`;

/**
 * One shell word for `value`. A value the shell would pass through untouched is written as is, so commands that
 * already worked are unchanged; anything else is single-quoted, which stops the shell from interpreting it.
 */
const shellWord = (/** @type {any} */ value, { placeholderAllowed = true } = {}) => {
  const word = String(value);
  if (!needsQuoting(word) || (placeholderAllowed && PLACEHOLDER_VALUES.has(word))) return word;
  return singleQuoted(word);
};

/** A filesystem path as one shell word: double-quoted as before unless it holds a character double quotes do not neutralise. */
const shellPath = (/** @type {string} */ path) => DOUBLE_QUOTE_UNSAFE.test(path) ? singleQuoted(path) : JSON.stringify(path);

const scriptPrefix = (/** @type {string} */ scriptName, /** @type {string | undefined} */ root) => root === undefined
  ? `node ${SCRIPTS_DIR}/${scriptName}`
  : `node ${shellPath(join(resolve(root), SCRIPTS_DIR, scriptName))}`;

const flagText = (/** @type {{ flags: string[][] }} */ shape, /** @type {Record<string, string>} */ args) => shape.flags
  .filter(([key]) => args[key] !== undefined)
  .map(([key, flag]) => ` ${flag} ${shellWord(args[key], { placeholderAllowed: key !== ITEM_ARGUMENT })}`)
  .join("");

const rootSuffix = (/** @type {string | undefined} */ root) => root === undefined ? "" : ` --root ${shellPath(resolve(root))}`;

/**
 * Format a descriptor as a local CLI command; `root` qualifies the script path and adds `--root`.
 * @param {{ op: string, taskId: string, args: Record<string, string> }} descriptor
 * @param {{ root?: string }} [context]
 * @returns {string}
 */
export const formatCommand = (descriptor, { root } = {}) => {
  const shape = /** @type {Record<string, { script: string, words: string, flags: string[][] }>} */ (COMMAND_SHAPE)[descriptor.op];
  return `${scriptPrefix(shape.script, root)}${shape.words} ${shellWord(descriptor.taskId)}${flagText(shape, descriptor.args)}${rootSuffix(root)}`;
};

/**
 * Format a descriptor as a fleet CLI command: the fleet script replaces the local one and `--root` is dropped.
 * @param {{ op: string, taskId: string, args: Record<string, string> }} descriptor
 * @param {{ root?: string }} [context] `root` only locates the scripts directory.
 * @returns {string}
 */
export const formatRemoteCommand = (descriptor, { root } = {}) => {
  const shape = /** @type {Record<string, { script: string, words: string, flags: string[][] }>} */ (COMMAND_SHAPE)[descriptor.op];
  const remote = /** @type {Record<string, { script: string, suffix: string }>} */ (REMOTE_SCRIPT_MAP)[shape.script];
  return `${scriptPrefix(remote.script, root)}${remote.suffix}${shape.words} ${shellWord(descriptor.taskId)}${flagText(shape, descriptor.args)}`;
};

const escapeForRegExp = (/** @type {any} */ value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A script path as `formatCommand` writes it: double-quoted, single-quoted (see `shellPath`), or bare. */
const localScriptPattern = (/** @type {string} */ scriptName) => new RegExp(
  `node (?:"([^"]*\\/)${escapeForRegExp(scriptName)}"|'((?:[^']|'\\\\'')*\\/)${escapeForRegExp(scriptName)}'|([^\\s"']*\\/)${escapeForRegExp(scriptName)})`,
  "g"
);

const ROOT_FLAG_PATTERN = / --root (?:"[^"]*"|'(?:[^']|'\\'')*'|[^\s]+)/g;

/**
 * Text transformation of DOCUMENTATION (markdown phase contracts), not of structured commands: rewrite every mention of
 * a local lifecycle script into its fleet counterpart using `REMOTE_SCRIPT_MAP`, and strip ` --root ...`.
 * @param {unknown} value Text to rewrite; non-strings are returned unchanged.
 * @returns {unknown}
 */
export const rewriteLocalCommandsInText = (value) => {
  if (typeof value !== "string") return value;
  const rewritten = Object.entries(REMOTE_SCRIPT_MAP).reduce((text, [local, remote]) => text.replace(
    localScriptPattern(local),
    (_match, quoted, singleQuotedDirectory, bare) => {
      if (quoted !== undefined) return `node "${quoted}${remote.script}"${remote.suffix}`;
      if (singleQuotedDirectory !== undefined) return `node '${singleQuotedDirectory}${remote.script}'${remote.suffix}`;
      return `node ${bare}${remote.script}${remote.suffix}`;
    }
  ), value);
  return rewritten.replace(ROOT_FLAG_PATTERN, "");
};
