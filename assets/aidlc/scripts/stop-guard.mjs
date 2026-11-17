/**
 * Claude Code Stop hook: runs the continuation guard for the task this conversation is driving.
 *
 * Reads the hook input JSON on stdin. When the conversation's task still has a `run_phase` next action, it writes the
 * continuation command to stderr and exits 2, which Claude Code feeds back to the model instead of stopping. Only one
 * forced continuation per stop attempt (`stop_hook_active`). Fail-open everywhere: no task, unreadable input or
 * transcript, corrupt state, fleet authority, or any error exits 0 so the hook never traps the user.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

/* Every workflow module is imported inside the fail-open boundary below, so even a broken install exits 0. */
const STDIN_FD = 0;
/** EXIT_CODE.OK, kept local because a failure to load the constants module must still fail open. */
const FAIL_OPEN_EXIT = 0;
const ID_TOKEN = /[A-Za-z0-9._-]+/g;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A lifecycle script name (not part of a longer name), then its command text up to an unescaped quote, a newline, or a JSON `\n` escape. */
const lifecycleCommandPattern = (scripts) => new RegExp(`(?<![A-Za-z0-9_-])(?:${scripts.map(escapeRegExp).join("|")})((?:[^"\\\\\\n]|\\\\[^n])*)`, "g");

/** Parses the hook input; anything that is not a JSON object reads as undefined. */
const readHookInput = () => {
  const value = JSON.parse(readFileSync(STDIN_FD, "utf8"));
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
};

/** The transcript text, or only its tail when the file is larger than `capBytes`. */
const readTranscriptTail = (path, capBytes) => {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, capBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally { closeSync(fd); }
};

/** Task IDs named by lifecycle commands in the transcript (plain-text search), ordered from the latest mention to the earliest. */
const mentionedTaskIds = (transcript, taskIds, scan) => {
  const known = new Set(taskIds);
  const lastSeen = new Map();
  for (const command of transcript.matchAll(lifecycleCommandPattern(scan.LIFECYCLE_SCRIPTS))) {
    const span = command[1].slice(0, scan.COMMAND_SPAN_CHARS);
    for (const token of span.matchAll(ID_TOKEN)) if (known.has(token[0])) lastSeen.set(token[0], command.index + token.index);
  }
  return [...lastSeen.entries()].sort((left, right) => right[1] - left[1]).map(([id]) => id);
};

/** The latest-mentioned task that must keep running in this conversation (not loop-owned), with its next action. */
const conversationTask = async (root, transcript, scan) => {
  const [{ loadState, nextAction }, { isLocalLoopOwned }, { NEXT_ACTION }] = await Promise.all([
    import("./lib/store.mjs"), import("./lib/loop-authority-local.mjs"), import("./lib/constants/index.mjs")
  ]);
  const state = loadState(root);
  for (const id of mentionedTaskIds(transcript, Object.keys(state.tasks), scan)) {
    const action = nextAction(state.tasks[id], root);
    if (action.classification === NEXT_ACTION.RUN_PHASE && !isLocalLoopOwned(root, id)) return { id, action };
  }
  return undefined;
};

/** Returns the exit code: CONTINUATION_REQUIRED with the guard message on stderr, or OK to let Claude stop. */
const guard = async () => {
  const [{ isFleetConfigured }, { parseArguments, rootOption }, { DIAGNOSTIC_CODE, EXIT_CODE, STOP_GUARD_SCAN }] = await Promise.all([
    import("./lib/authority.mjs"), import("./lib/cli.mjs"), import("./lib/constants/index.mjs")
  ]);
  if (isFleetConfigured()) return EXIT_CODE.OK;
  const input = readHookInput();
  if (!input || input.stop_hook_active === true || typeof input.transcript_path !== "string") return EXIT_CODE.OK;
  const root = rootOption(parseArguments(process.argv.slice(2), { valueOptions: ["--root"] }));
  const found = await conversationTask(root, readTranscriptTail(input.transcript_path, STOP_GUARD_SCAN.TRANSCRIPT_TAIL_BYTES), STOP_GUARD_SCAN);
  if (!found) return EXIT_CODE.OK;
  process.stderr.write(`${DIAGNOSTIC_CODE.CONTINUATION_REQUIRED}: ${JSON.stringify({ taskId: found.id, command: found.action.command, reason: found.action.reason })}\n`);
  process.stderr.write(`AI-DLC task ${found.id} is not at a stop point: execute the command above and keep advancing until a human gate, blocker, terminal action, or completion.\n`);
  return EXIT_CODE.CONTINUATION_REQUIRED;
};

/* intentional: the Stop hook fails open (exit 0) on any error; it must never trap the user */
process.exitCode = await guard().catch(() => FAIL_OPEN_EXIT);
