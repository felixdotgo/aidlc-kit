/**
 * State CLI command table: one entry per `<group> <action>` with its argument schema, lock policy and handler.
 */
import {
  approveAndAdvance,
  closeTask,
  handoffTask,
  listTaskSummaries,
  loadMemoryRegistry,
  loadTask,
  migrateState,
  option,
  promoteAgenticMemory,
  rebuildLessonIndex,
  recordLesson,
  recordNoLessons,
  reopenTask,
  retireAgenticMemory,
  searchLessons,
  supersedeTask,
  transitionTask
} from "./runtime.mjs";
import { ownEntry } from "./store.mjs";
import { readLiveLease } from "./loop-lease.mjs";
import { FEATURE_SCHEMA_VERSION, listFeatures, loadFeature, readyFeatureTasks, saveFeature, validateFeature } from "./feature-store.mjs";
import {
  addEvidence,
  assertFeaturePrerequisites,
  createTask,
  linkFeatureTask,
  readyTaskItems,
  recordTaskCommit,
  setDecision,
  setItem,
  setTaskStatus,
  setTaskTrackStandard,
  checkGate,
  formatGateView,
  splitCsv,
  validateState
} from "./store.mjs";
import { ROOT_OPTION } from "./cli.mjs";
import { LIFECYCLE_ERROR_CODE, LifecycleError } from "./core/errors.mjs";
import { headCommit } from "./repo-head.mjs";
import { recordedTaskDirNames, taskDirStamp } from "./core/paths.mjs";
import { newTaskDirName } from "./core/task-dir.mjs";
import { createLifecycleStore } from "./lifecycle-store.mjs";
import {
  CLI_ACTION,
  CLI_GROUP,
  DEFAULT_LESSON_PROMOTION,
  EVIDENCE_KIND,
  EVIDENCE_RESULT,
  OUTPUT_FORMAT,
  PHASE,
  TASK_COMMIT_FIELD,
  TASK_STATUS,
  TRANSITION_MODE
} from "./constants/index.mjs";

/** Usage text printed for an unknown command. */
export const USAGE =
  "Usage: state.mjs state migrate | task create|show|list|find|next|ready|status|item|transition|archive|handoff|close|supersede|reopen|track | " +
  "feature create|show|ready|link | decision set | evidence add | lesson record|none|search|rebuild | memory list|promote|retire | gate approve";

const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_SEARCH_LIMIT = 5;
const DEFAULT_CURSOR = 0;
const DEFAULT_MEMORY_SCOPE = "*";
const DEFAULT_MEMORY_PRIORITY = 50;
/** `task create` flag requesting the opt-in small track. */
const SMALL_FLAG = "--small";
/** `task track` flag moving a task to the standard track. */
const STANDARD_FLAG = "--standard";
/** Evidence source of a track change when `--source` is absent. */
const TRACK_COMMAND_SOURCE = "task track";

/** Command table key for a group and action. */
export const commandKey = (group, action) => `${group ?? ""} ${action ?? ""}`;

/** Splits a comma-separated option value into trimmed, non-empty items. */
const csvList = (value) => value.split(",").map((item) => item.trim()).filter(Boolean);

/**
 * Builds the context handed to command handlers: parsed arguments plus the output and persistence helpers.
 * The store's `warnings` (non-fatal derived-step failures) are printed by `emit`.
 */
export const createCommandContext = ({ root, state, parsed, store = createLifecycleStore({ root, state }) }) => {
  const args = parsed.positionals;
  const { warnings } = store;
  const now = () => new Date().toISOString();
  const numberOption = (name, fallback) => {
    const rawValue = option(parsed, name);
    if (rawValue === undefined) return fallback;
    const value = Number(rawValue);
    if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
    return value;
  };
  const summaryOptions = (query) => ({
    includeArchive: parsed.flags.has("--include-archive"),
    statuses: option(parsed, "--status")?.split(",").map((item) => item.trim()).filter(Boolean),
    query,
    limit: numberOption("--limit", DEFAULT_LIST_LIMIT),
    cursor: numberOption("--cursor", DEFAULT_CURSOR)
  });
  const recordFinalCommit = (task) => {
    const sha = option(parsed, "--final-commit") ?? headCommit(root);
    if (sha !== undefined) recordTaskCommit(task, TASK_COMMIT_FIELD.FINALCOMMIT, sha);
  };
  const persist = (tasks, rebuildLessons = false) => store.saveTasks(tasks, { rebuildLessons });
  const emit = (result, task, followUp) => {
    const output = {
      ok: true,
      ...(result === undefined ? {} : { result }),
      ...(warnings.length ? { warnings } : {}),
      ...(task ? { nextAction: followUp ?? store.nextAction(task) } : {})
    };
    console.log(JSON.stringify(output, null, 2));
  };
  const respond = (task, result = {}) => emit({ task, ...result }, task);
  const requireFeaturePrerequisites = (task) => {
    const feature = task?.featureId ? loadFeature(root, task.featureId, state) : undefined;
    assertFeaturePrerequisites(state, task, feature);
  };
  return {
    root,
    state,
    store,
    parsed,
    args,
    id: args[2],
    option: (name) => option(parsed, name),
    now,
    numberOption,
    summaryOptions,
    recordFinalCommit,
    persist,
    emit,
    respond,
    requireFeaturePrerequisites
  };
};

const loadRequiredFeature = ({ root, state, id }) => {
  const feature = loadFeature(root, id, state);
  if (!feature) throw new Error(`Unknown feature: ${id}`);
  return feature;
};

const showTask = ({ root, state, parsed, id, emit, summaryOptions }) => {
  if (id) {
    const shown = loadTask(root, id, state) ?? null;
    emit(shown, shown ?? undefined);
  } else {
    emit(listTaskSummaries(state, summaryOptions()));
  }
};

const findTasks = ({ state, parsed, emit, summaryOptions }) => {
  const query = option(parsed, "--query");
  if (!query) throw new Error("task find requires --query");
  emit(listTaskSummaries(state, summaryOptions(query)));
};

/**
 * Persist changed tasks together with the feature manifest that names them. Both are validated before anything is
 * written, so invalid input (an unknown task type, a dependency cycle) leaves no trace. The state is saved first:
 * if the manifest write then fails, the task exists and `feature link` can add it again, whereas a manifest naming a
 * task that was never saved would make every later read of that feature fail.
 */
const persistWithFeature = ({ root, state, feature, persist, tasks }) => {
  // The manifest is checked first, as before: its error for an invalid task id is the one agents already see.
  if (feature) validateFeature(feature, state);
  validateState(structuredClone(state));
  persist(tasks);
  if (feature) saveFeature(root, feature, state);
};

const createFeature = ({ root, state, parsed, id, emit }) => {
  if (loadFeature(root, id, state)) throw new Error(`Feature already exists: ${id}`);
  emit(saveFeature(root, { schemaVersion: FEATURE_SCHEMA_VERSION, id, integrationBranch: option(parsed, "--branch"), tasks: [] }, state));
};

const linkFeature = ({ root, state, parsed, args, id, now, persist, respond }) => {
  const taskId = args[3];
  const feature = loadFeature(root, id, state);
  const task = ownEntry(state.tasks, taskId);
  const link = { featureId: id, taskId, dependsOn: splitCsv(option(parsed, "--depends-on")) ?? [] };
  linkFeatureTask(feature, task, () => listFeatures(root, state), link, now());
  persistWithFeature({ root, state, feature, persist, tasks: [task] });
  respond(task, { feature });
};

const createTaskCommand = ({ root, state, parsed, id, now, persist, respond }) => {
  const featureId = option(parsed, "--feature");
  let feature;
  loadTask(root, id, state); // an unreadable archived record is reported before the duplicate-id check, as before
  const createdAt = now();
  // The local task directory carries the creation time (`<YYYYMMDD-HHmm>-<id>`, local time); fleet tasks never get a name here.
  const dirName = newTaskDirName(root, id, taskDirStamp(createdAt), recordedTaskDirNames(state));
  const { task, acknowledged } = createTask(state, {
    id,
    title: option(parsed, "--title"),
    type: option(parsed, "--type"),
    language: option(parsed, "--language"),
    risk: option(parsed, "--risk"),
    areas: splitCsv(option(parsed, "--area")),
    featureId,
    // The feature is loaded only after the duplicate-id, collision and switch checks, as before the refactor.
    featureExists: featureId ? () => {
      feature = loadFeature(root, featureId, state);
      return Boolean(feature);
    } : undefined,
    baseCommit: option(parsed, "--base-commit") ?? headCommit(root),
    switchFrom: splitCsv(option(parsed, "--switch-from")),
    small: parsed.flags.has(SMALL_FLAG),
    dirName,
    root
  }, createdAt);
  if (feature) feature.tasks.push({ id, dependsOn: splitCsv(option(parsed, "--depends-on")) ?? [] });
  persistWithFeature({ root, state, feature, persist, tasks: [task, ...acknowledged] });
  respond(task);
};

/** `task track <task-id> --standard`: leave the small track while the task is still in clarify. */
const trackCommand = ({ state, parsed, id, now, persist, respond }) => {
  if (!parsed.flags.has(STANDARD_FLAG)) throw new Error(`task track requires ${STANDARD_FLAG}`);
  const task = setTaskTrackStandard(state, id, option(parsed, "--source") ?? TRACK_COMMAND_SOURCE, now());
  persist([task]);
  respond(task);
};

const transitionCommand = (context) => {
  const { state, parsed, id, now, persist, respond, recordFinalCommit, requireFeaturePrerequisites } = context;
  const mode = option(parsed, "--mode");
  const reason = option(parsed, "--reason");
  const source = option(parsed, "--source");
  if (mode !== TRANSITION_MODE.AUDITED || !reason?.trim() || !source?.trim()) {
    throw new Error("task transition requires --mode audited, --reason, and --source");
  }
  const from = ownEntry(state.tasks, id)?.phase;
  const target = option(parsed, "--to");
  if (target === PHASE.DONE) requireFeaturePrerequisites(ownEntry(state.tasks, id));
  if (target !== PHASE.DONE && option(parsed, "--final-commit") !== undefined) {
    throw new Error("--final-commit is only accepted with --to done");
  }
  const task = transitionTask(state, id, target);
  if (target === PHASE.DONE) recordFinalCommit(task);
  task.evidence.push({
    kind: EVIDENCE_KIND.DIAGNOSTIC,
    result: EVIDENCE_RESULT.PASS,
    source,
    detail: `Audited transition ${from} → ${target}: ${reason}`,
    recordedAt: now()
  });
  persist([task]);
  respond(task);
};

const archiveCommand = (context) => {
  const { state, parsed, id, now, persist, respond, recordFinalCommit, requireFeaturePrerequisites } = context;
  const reason = option(parsed, "--reason");
  const source = option(parsed, "--source");
  if (!reason?.trim() || !source?.trim()) throw new Error("task archive requires --reason and --source");
  requireFeaturePrerequisites(ownEntry(state.tasks, id));
  const task = transitionTask(state, id, PHASE.DONE);
  recordFinalCommit(task);
  task.evidence.push({
    kind: EVIDENCE_KIND.DIAGNOSTIC,
    result: EVIDENCE_RESULT.PASS,
    source,
    detail: `Archive to done: ${reason}`,
    recordedAt: now()
  });
  persist([task], true);
  respond(task);
};

const handoffCommand = ({ state, parsed, id, persist, respond }) => {
  const task = handoffTask(state, id, option(parsed, "--kind"), option(parsed, "--reason"), option(parsed, "--source"));
  persist([task]);
  respond(task);
};

const closeCommand = ({ state, parsed, id, persist, respond }) => {
  const task = closeTask(state, id, option(parsed, "--reason"), option(parsed, "--source"));
  persist([task]);
  respond(task);
};

const supersedeCommand = ({ state, parsed, id, persist, respond }) => {
  const task = supersedeTask(state, id, option(parsed, "--successor"), option(parsed, "--reason"), option(parsed, "--source"));
  const successor = ownEntry(state.tasks, task.successorTaskId);
  persist([task, successor]);
  respond(task, { successor });
};

const reopenCommand = ({ state, parsed, id, persist, respond }) => {
  const task = reopenTask(state, id, option(parsed, "--to"), option(parsed, "--reason"), option(parsed, "--source"));
  persist([task]);
  respond(task);
};

/**
 * Shared handlers: written once against `context.store` (the LifecycleStore port), so the local and the fleet CLI run the same code.
 * Argument validation stays with each CLI; each backend keeps its own rules inside its store.
 */
const respondSaved = (context, saved, extras) => {
  const output = saved.output(extras);
  return context.emit(output.result, output.task, output.nextAction);
};

const requireTask = async ({ store, id }) => {
  const task = await store.loadTask(id);
  if (!task) throw new Error(`Unknown task: ${id}`);
  return task;
};

const nextTask = async (context) => {
  const task = await requireTask(context);
  return context.emit({ id: task.id, phase: task.phase, gate: task.gate, status: task.status }, task);
};

const readyTask = async (context) => {
  const task = await requireTask(context);
  return context.emit({ id: context.id, ...readyTaskItems(task) }, task);
};

const statusCommand = async (context) => {
  const { root, store, option: value, id, now } = context;
  const { state } = await store.beginUpdate(id, { allowFrozen: true });
  const task = setTaskStatus(state, id, {
    status: value("--status"),
    mode: value("--mode"),
    reason: value("--reason"),
    source: value("--source"),
    root
  }, now());
  return respondSaved(context, await store.saveTasks([task], { touch: true }));
};

const itemCommand = async (context) => {
  const { store, option: value, args, id, now } = context;
  const input = {
    status: value("--status"),
    label: value("--label"),
    dependsOn: splitCsv(value("--depends-on")),
    ownedPaths: splitCsv(value("--owns")),
    requires: splitCsv(value("--requires"))
  };
  const { task: current } = await store.beginUpdate(id);
  const task = setItem(current, args[3], input, now());
  return respondSaved(context, await store.saveTasks([task], { touch: true }));
};

const decisionCommand = async (context) => {
  const { store, option: value, args, id, now } = context;
  const input = { status: value("--status"), label: value("--label"), resolution: value("--resolution") };
  const { task: current } = await store.beginUpdate(id);
  const task = setDecision(current, args[3], input, now());
  return respondSaved(context, await store.saveTasks([task], { touch: true }));
};

const evidenceCommand = async (context) => {
  const { store, option: value, id, now } = context;
  const { task: current } = await store.beginUpdate(id, { allowFrozen: true });
  const task = addEvidence(current, {
    kind: value("--kind"),
    result: value("--result"),
    gate: value("--gate"),
    area: value("--area"),
    source: value("--source") ?? store.policy.evidenceSource,
    detail: value("--detail")
  }, now());
  return respondSaved(context, await store.saveTasks([task], { touch: true }));
};

/** Handlers that run unchanged for both backends, keyed like the command table. */
export const sharedHandlers = {
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.NEXT)]: nextTask,
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.READY)]: readyTask,
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.STATUS)]: statusCommand,
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.ITEM)]: itemCommand,
  [commandKey(CLI_GROUP.DECISION, CLI_ACTION.SET)]: decisionCommand,
  [commandKey(CLI_GROUP.EVIDENCE, CLI_ACTION.ADD)]: evidenceCommand
};

const recordLessonCommand = ({ state, parsed, args, id, persist, respond }) => {
  const lessonId = args[3];
  const task = ownEntry(state.tasks, id);
  if (!task || !lessonId) throw new Error("lesson record requires active task id and lesson id");
  const source = option(parsed, "--source");
  const lesson = recordLesson(task, {
    id: lessonId,
    areas: csvList(option(parsed, "--area") ?? task.areas.join(",")),
    summary: option(parsed, "--summary"),
    prevention: option(parsed, "--prevention"),
    example: option(parsed, "--example"),
    promotion: option(parsed, "--promotion") ?? DEFAULT_LESSON_PROMOTION,
    source
  });
  persist([task], true);
  respond(task, { lesson });
};

const noLessonsCommand = ({ state, parsed, id, persist, respond }) => {
  const task = ownEntry(state.tasks, id);
  if (!task) throw new Error("lesson none requires active task id");
  recordNoLessons(task, option(parsed, "--reason"), option(parsed, "--source"));
  persist([task], true);
  respond(task, { lessonDisposition: task.lessonDisposition });
};

const searchLessonsCommand = ({ root, state, parsed, numberOption, emit }) => {
  const query = option(parsed, "--query") ?? "";
  const areas = csvList(option(parsed, "--area") ?? "");
  emit(searchLessons(root, state, query, areas, numberOption("--limit", DEFAULT_SEARCH_LIMIT)));
};

const promoteMemoryCommand = ({ root, parsed, args, now, numberOption, emit }) => {
  const entry = promoteAgenticMemory(root, {
    id: args[2],
    summary: option(parsed, "--summary"),
    guidance: option(parsed, "--guidance"),
    areas: csvList(option(parsed, "--area") ?? DEFAULT_MEMORY_SCOPE),
    phases: csvList(option(parsed, "--phase") ?? DEFAULT_MEMORY_SCOPE),
    priority: numberOption("--priority", DEFAULT_MEMORY_PRIORITY),
    sourceTaskId: option(parsed, "--source-task"),
    sourceLessonId: option(parsed, "--source-lesson"),
    approvedBy: option(parsed, "--approved-by"),
    approvedAt: now()
  });
  emit(entry);
};

const retireMemoryCommand = ({ root, parsed, args, emit }) => {
  emit(retireAgenticMemory(root, args[2], option(parsed, "--reason"), option(parsed, "--approved-by")));
};

const runnerOwnsMessage = (id, runner) => {
  const host = runner.host ? ` on ${runner.host}` : "";
  const activity = runner.activity ? `, activity ${runner.activity}` : "";
  const expires = runner.expiresAt ? `, expires ${runner.expiresAt}` : "";
  return `Gate approval is unavailable while loop runner owns ${id}; wait for the runner to stop at the human gate ` +
    `(task lease held by pid ${runner.pid}${host}${activity}${expires}; inspect: node .agents/aidlc/scripts/loop-entry.mjs leases ${id})`;
};

const approveGateCommand = ({ root, state, parsed, id, persist, emit }) => {
  const gate = option(parsed, "--gate");
  const source = option(parsed, "--source");
  if (!id || !gate || !source) throw new Error("gate approve requires active task id, --gate, and explicit --source");
  const runner = readLiveLease(root, id);
  if (runner) throw new Error(runnerOwnsMessage(id, runner));
  const outcome = approveAndAdvance(root, state, id, gate, source);
  persist([outcome.task]);
  emit({ task: outcome.task, idempotent: outcome.idempotent }, outcome.task);
};

/**
 * `gate present <task-id>`: everything a lead does to present a human gate, in one command and under one lock —
 * check the gate, set the validated wait, refresh the review artifact, and print the gate view to relay verbatim
 * (the same Markdown `gate-view.mjs` prints by default; other formats stay with `gate-view.mjs --format`). It replaces no existing command: `gate-check.mjs`, `task status` and
 * `gate-view.mjs` keep working unchanged. A gate that is not ready fails with the same message `task status` gives.
 */
const presentGateCommand = ({ root, state, store, id, now, persist }) => {
  const task = ownEntry(state.tasks, id);
  if (!task) throw new LifecycleError(LIFECYCLE_ERROR_CODE.UNKNOWN_TASK, `Unknown active task: ${id}`);
  if (task.status !== TASK_STATUS.BLOCKED_ON_USER) {
    try {
      setTaskStatus(state, id, { status: TASK_STATUS.BLOCKED_ON_USER, root }, now());
    } catch (error) {
      // Only the gate's own refusal gets the code; a programming error (TypeError and the like) must surface as itself.
      if (!(error instanceof Error) || error.name !== PLAIN_ERROR_NAME) throw error;
      throw new LifecycleError(LIFECYCLE_ERROR_CODE.GATE_NOT_READY, error.message, { cause: error });
    }
  }
  persist([task]);
  // A failed artifact refresh must not pass unnoticed; stdout stays the gate view alone, so warnings go to stderr.
  if (store.warnings.length) console.error(JSON.stringify({ warnings: store.warnings }));
  console.log(formatGateView(task, checkGate(root, state, id, task.gate), OUTPUT_FORMAT.MARKDOWN).trimEnd());
};

/** `name` of an expected failure raised with `new Error(...)`, as opposed to TypeError, RangeError and other programming errors. */
const PLAIN_ERROR_NAME = "Error";

/** Action name of `gate present`; it is deliberately absent from `USAGE`, whose text agents already rely on. */
const GATE_PRESENT_ACTION = "present";

/**
 * Command table. `schema` feeds validateArguments, `lock` says whether the command takes the state write lock
 * (every command does: even reads can import the JSON catalog into SQLite), `run` receives the command context.
 */
export const commands = {
  [commandKey(CLI_GROUP.STATE, CLI_ACTION.MIGRATE)]: {
    schema: { minPositionals: 2 },
    lock: true,
    run: ({ root, state, emit }) => emit(migrateState(root, state))
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.SHOW)]: {
    schema: { minPositionals: 2, maxPositionals: 3, valueOptions: ["--status", "--limit", "--cursor"], booleanOptions: ["--include-archive"] },
    lock: true,
    run: showTask
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.LIST)]: {
    schema: { minPositionals: 2, valueOptions: ["--status", "--limit", "--cursor"], booleanOptions: ["--include-archive"] },
    lock: true,
    run: ({ state, emit, summaryOptions }) => emit(listTaskSummaries(state, summaryOptions()))
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.FIND)]: {
    schema: {
      minPositionals: 2,
      valueOptions: ["--query", "--status", "--limit", "--cursor"],
      booleanOptions: ["--include-archive"],
      requiredOptions: ["--query"]
    },
    lock: true,
    run: findTasks
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.NEXT)]: { schema: { minPositionals: 3 }, lock: true, run: sharedHandlers[commandKey(CLI_GROUP.TASK, CLI_ACTION.NEXT)] },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.READY)]: { schema: { minPositionals: 3 }, lock: true, run: sharedHandlers[commandKey(CLI_GROUP.TASK, CLI_ACTION.READY)] },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.CREATE)]: {
    schema: {
      minPositionals: 3,
      valueOptions: ["--title", "--type", "--language", "--risk", "--area", "--switch-from", "--feature", "--depends-on", "--base-commit"],
      booleanOptions: [SMALL_FLAG],
      requiredOptions: ["--title"]
    },
    lock: true,
    run: createTaskCommand
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.TRANSITION)]: {
    schema: {
      minPositionals: 3,
      valueOptions: ["--mode", "--reason", "--source", "--to", "--final-commit"],
      requiredOptions: ["--mode", "--reason", "--source", "--to"],
      usage: "task transition requires --mode audited, --reason, --source, and --to"
    },
    lock: true,
    run: transitionCommand
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.ARCHIVE)]: {
    schema: {
      minPositionals: 3,
      valueOptions: ["--reason", "--source", "--final-commit"],
      requiredOptions: ["--reason", "--source"]
    },
    lock: true,
    run: archiveCommand
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.HANDOFF)]: {
    schema: { minPositionals: 3, valueOptions: ["--kind", "--reason", "--source"], requiredOptions: ["--kind", "--reason", "--source"] },
    lock: true,
    run: handoffCommand
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.CLOSE)]: {
    schema: { minPositionals: 3, valueOptions: ["--reason", "--source"], requiredOptions: ["--reason", "--source"] },
    lock: true,
    run: closeCommand
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.SUPERSEDE)]: {
    schema: {
      minPositionals: 3,
      valueOptions: ["--successor", "--reason", "--source"],
      requiredOptions: ["--successor", "--reason", "--source"]
    },
    lock: true,
    run: supersedeCommand
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.REOPEN)]: {
    schema: { minPositionals: 3, valueOptions: ["--to", "--reason", "--source"], requiredOptions: ["--to", "--reason", "--source"] },
    lock: true,
    run: reopenCommand
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.TRACK)]: {
    schema: { minPositionals: 3, maxPositionals: 3, valueOptions: ["--source"], booleanOptions: [STANDARD_FLAG], usage: "task track requires <task-id> --standard" },
    lock: true,
    run: trackCommand
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.STATUS)]: {
    schema: { minPositionals: 3, valueOptions: ["--status", "--mode", "--reason", "--source"], requiredOptions: ["--status"] },
    lock: true,
    run: sharedHandlers[commandKey(CLI_GROUP.TASK, CLI_ACTION.STATUS)]
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.ITEM)]: {
    schema: { minPositionals: 4, valueOptions: ["--status", "--label", "--depends-on", "--owns", "--requires"], requiredOptions: ["--status"] },
    lock: true,
    run: sharedHandlers[commandKey(CLI_GROUP.TASK, CLI_ACTION.ITEM)]
  },
  [commandKey(CLI_GROUP.FEATURE, CLI_ACTION.CREATE)]: {
    schema: { minPositionals: 3, valueOptions: ["--branch"], requiredOptions: ["--branch"] },
    lock: true,
    run: createFeature
  },
  [commandKey(CLI_GROUP.FEATURE, CLI_ACTION.SHOW)]: {
    schema: { minPositionals: 3 },
    lock: true,
    run: (context) => context.emit(loadRequiredFeature(context))
  },
  [commandKey(CLI_GROUP.FEATURE, CLI_ACTION.READY)]: {
    schema: { minPositionals: 3 },
    lock: true,
    run: (context) => context.emit(readyFeatureTasks(loadRequiredFeature(context), context.state))
  },
  [commandKey(CLI_GROUP.FEATURE, CLI_ACTION.LINK)]: {
    schema: { minPositionals: 4, valueOptions: ["--depends-on"] },
    lock: true,
    run: linkFeature
  },
  [commandKey(CLI_GROUP.DECISION, CLI_ACTION.SET)]: {
    schema: { minPositionals: 4, valueOptions: ["--status", "--label", "--resolution"], requiredOptions: ["--status"] },
    lock: true,
    run: sharedHandlers[commandKey(CLI_GROUP.DECISION, CLI_ACTION.SET)]
  },
  [commandKey(CLI_GROUP.EVIDENCE, CLI_ACTION.ADD)]: {
    schema: {
      minPositionals: 3,
      valueOptions: ["--kind", "--result", "--gate", "--area", "--source", "--detail"],
      requiredOptions: ["--kind", "--result"]
    },
    lock: true,
    run: sharedHandlers[commandKey(CLI_GROUP.EVIDENCE, CLI_ACTION.ADD)]
  },
  [commandKey(CLI_GROUP.LESSON, CLI_ACTION.RECORD)]: {
    schema: { minPositionals: 4, valueOptions: ["--area", "--summary", "--prevention", "--example", "--promotion", "--source"] },
    lock: true,
    run: recordLessonCommand
  },
  [commandKey(CLI_GROUP.LESSON, CLI_ACTION.NONE)]: {
    schema: { minPositionals: 3, valueOptions: ["--reason", "--source"], requiredOptions: ["--reason", "--source"] },
    lock: true,
    run: noLessonsCommand
  },
  [commandKey(CLI_GROUP.LESSON, CLI_ACTION.REBUILD)]: {
    schema: { minPositionals: 2 },
    lock: true,
    run: ({ root, state, emit }) => emit(rebuildLessonIndex(root, state))
  },
  [commandKey(CLI_GROUP.LESSON, CLI_ACTION.SEARCH)]: {
    schema: { minPositionals: 2, valueOptions: ["--query", "--area", "--limit"] },
    lock: true,
    run: searchLessonsCommand
  },
  [commandKey(CLI_GROUP.MEMORY, CLI_ACTION.LIST)]: {
    schema: { minPositionals: 2 },
    lock: true,
    run: ({ root, emit }) => emit(loadMemoryRegistry(root))
  },
  [commandKey(CLI_GROUP.MEMORY, CLI_ACTION.PROMOTE)]: {
    schema: {
      minPositionals: 3,
      valueOptions: ["--summary", "--guidance", "--area", "--phase", "--priority", "--source-task", "--source-lesson", "--approved-by"],
      requiredOptions: ["--summary", "--guidance", "--source-task", "--source-lesson", "--approved-by"]
    },
    lock: true,
    run: promoteMemoryCommand
  },
  [commandKey(CLI_GROUP.MEMORY, CLI_ACTION.RETIRE)]: {
    schema: { minPositionals: 3, valueOptions: ["--reason", "--approved-by"], requiredOptions: ["--reason", "--approved-by"] },
    lock: true,
    run: retireMemoryCommand
  },
  [commandKey(CLI_GROUP.GATE, CLI_ACTION.APPROVE)]: {
    schema: { minPositionals: 3, valueOptions: ["--gate", "--source"], requiredOptions: ["--gate", "--source"] },
    lock: true,
    run: approveGateCommand
  },
  [commandKey(CLI_GROUP.GATE, GATE_PRESENT_ACTION)]: {
    schema: { minPositionals: 3 },
    lock: true,
    run: presentGateCommand
  }
};

/**
 * Every option name the command table knows, for the one argument parse that happens before the command is selected:
 * the union of all command schemas plus `--root`. Declaring an option in a command's schema is all it takes to add it.
 */
export const commandOptionNames = (table = commands) => {
  const valueOptions = new Set([ROOT_OPTION]);
  const booleanOptions = new Set();
  for (const { schema } of Object.values(table)) {
    for (const name of schema.valueOptions ?? []) valueOptions.add(name);
    for (const name of schema.booleanOptions ?? []) booleanOptions.add(name);
  }
  return { valueOptions: [...valueOptions], booleanOptions: [...booleanOptions] };
};
