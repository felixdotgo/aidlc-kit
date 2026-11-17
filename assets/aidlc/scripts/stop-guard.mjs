/**
 * Claude Code Stop hook: runs the continuation guard for the task this conversation is driving.
 *
 * Reads the hook input JSON on stdin. The conversation's task is the one named by the latest lifecycle invocation in the
 * transcript, decided before its status is looked at. When that task still has a `run_phase` next action and is not
 * loop-owned, it writes the continuation command to stderr and exits 2, which Claude Code feeds back to the model
 * instead of stopping; in every other case it exits 0 and never falls back to an earlier-mentioned task. Only one
 * forced continuation per stop attempt (`stop_hook_active`). Fail-open everywhere: no task, unreadable input or
 * transcript, corrupt state, fleet authority, or any error exits 0 so the hook never traps the user.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

/* Every workflow module is imported inside the fail-open boundary below, so even a broken install exits 0. */
const STDIN_FD = 0;
/** EXIT_CODE.OK, kept local because a failure to load the constants module must still fail open. */
const FAIL_OPEN_EXIT = 0;
const ID_TOKEN = /[A-Za-z0-9._-]+/g;
/** Runtime files whose pre-runtime (legacy) location still marks a task as loop-owned: the intake record and the run record. */
const LEGACY_OWNERSHIP_FILES = Object.freeze(["intake.json", "run.json"]);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * A lifecycle script invocation: `node`, an optional (possibly quoted, possibly JSON-escaped) path ending in the script
 * name, then its command text up to an unescaped quote, a newline, or a JSON `\n` escape. A bare script name with no
 * `node` in front (prose, file listings) is not an invocation.
 */
const lifecycleInvocationPattern = (scripts) => new RegExp(
  `(?<![A-Za-z0-9_-])node\\s+(?:\\\\?["'])?(?:[^\\s"'\\\\]*/)?(?:${scripts.map(escapeRegExp).join("|")})(?![A-Za-z0-9_.-])(?:\\\\?["'])?((?:[^"\\\\\\n]|\\\\[^n])*)`,
  "g"
);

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

/**
 * The task the conversation is driving: the subject (first known task ID) of the latest lifecycle invocation that
 * names any known task, whatever that task's status. Plain-text search; undefined when no invocation names one.
 */
const drivenTaskId = (transcript, taskIds, scan) => {
  const known = new Set(taskIds);
  let latest;
  for (const command of transcript.matchAll(lifecycleInvocationPattern(scan.LIFECYCLE_SCRIPTS))) {
    const span = command[1].slice(0, scan.COMMAND_SPAN_CHARS);
    const subject = [...span.matchAll(ID_TOKEN)].find((token) => known.has(token[0]));
    if (subject) latest = subject[0];
  }
  return latest;
};

/** Loop-owned for the hook: the loop authority says so, or a pre-runtime intake/run record still exists (the hook never migrates it). */
const loopOwned = async (root, id) => {
  const [{ isLocalLoopOwned }, { isRegularFile, legacyTaskRuntimePath }] = await Promise.all([
    import("./lib/loop-authority-local.mjs"), import("./lib/task-runtime.mjs")
  ]);
  return isLocalLoopOwned(root, id) || LEGACY_OWNERSHIP_FILES.some((name) => isRegularFile(legacyTaskRuntimePath(root, id, name)));
};

/** The driven task with its next action when it must keep running in this conversation; never an earlier-mentioned task. */
const conversationTask = async (root, transcript, scan) => {
  const [{ loadState, nextAction }, { NEXT_ACTION }] = await Promise.all([import("./lib/store.mjs"), import("./lib/constants/index.mjs")]);
  const state = loadState(root);
  const id = drivenTaskId(transcript, [...Object.keys(state.tasks), ...Object.keys(state.archive ?? {})], scan);
  if (id === undefined || !Object.hasOwn(state.tasks, id)) return undefined;
  const action = nextAction(state.tasks[id], root);
  if (action.classification !== NEXT_ACTION.RUN_PHASE || await loopOwned(root, id)) return undefined;
  return { id, action };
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
