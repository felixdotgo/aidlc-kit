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
  nextAction,
  option,
  promoteAgenticMemory,
  rebuildLessonIndex,
  recordLesson,
  recordNoLessons,
  renderViews,
  reopenTask,
  retireAgenticMemory,
  saveState,
  searchLessons,
  supersedeTask,
  transitionTask
} from "./runtime.mjs";
import { readLiveLease } from "./loop-lease.mjs";
import { listFeatures, loadFeature, readyFeatureTasks, saveFeature } from "./feature-store.mjs";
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
  splitCsv
} from "./store.mjs";
import { headCommit } from "./repo-head.mjs";
import {
  CLI_ACTION,
  CLI_GROUP,
  DEFAULT_LESSON_PROMOTION,
  DIAGNOSTIC_CODE,
  EVIDENCE_KIND,
  EVIDENCE_RESULT,
  PHASE,
  TASK_COMMIT_FIELD,
  TRANSITION_MODE
} from "./constants/index.mjs";

/** Usage text printed for an unknown command. */
export const USAGE =
  "Usage: state.mjs state migrate | task create|show|list|find|next|ready|status|item|transition|archive|handoff|close|supersede|reopen | " +
  "feature create|show|ready|link | decision set | evidence add | lesson record|none|search|rebuild | memory list|promote|retire | gate approve";

/** Evidence source recorded by the local CLI when `evidence add` gets no --source. */
const LOCAL_EVIDENCE_SOURCE = "local Node.js script";
const FEATURE_SCHEMA_VERSION = 1;
const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_SEARCH_LIMIT = 5;
const DEFAULT_CURSOR = 0;
const DEFAULT_MEMORY_SCOPE = "*";
const DEFAULT_MEMORY_PRIORITY = 50;
const STALE_LESSON_INDEX_HINT = "restore the damaged archive record from git history, then run state.mjs lesson rebuild";
const RENDER_FAILED_HINT = "fix the reported path, then run render.mjs <task-id>";

/** Command table key for a group and action. */
export const commandKey = (group, action) => `${group ?? ""} ${action ?? ""}`;

/** Splits a comma-separated option value into trimmed, non-empty items. */
const csvList = (value) => value.split(",").map((item) => item.trim()).filter(Boolean);

/**
 * Builds the context handed to command handlers: parsed arguments plus the output and persistence helpers.
 * `warnings` collects non-fatal derived-step failures that `emit` prints.
 */
export const createCommandContext = ({ root, state, parsed }) => {
  const args = parsed.positionals;
  const warnings = [];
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
  const derivedStep = (code, hint, step) => {
    try {
      step();
    } catch (error) {
      warnings.push({ code, message: error instanceof Error ? error.message : String(error), hint });
    }
  };
  const persist = (tasks, rebuildLessons = false) => {
    const archived = saveState(root, state);
    if (rebuildLessons || archived.length) {
      derivedStep(DIAGNOSTIC_CODE.LESSON_INDEX_STALE, STALE_LESSON_INDEX_HINT, () => rebuildLessonIndex(root, state));
    }
    derivedStep(DIAGNOSTIC_CODE.RENDER_FAILED, RENDER_FAILED_HINT, () => renderViews(root, state, tasks.filter(Boolean)));
  };
  const emit = (result, task) => {
    const output = {
      ok: true,
      ...(result === undefined ? {} : { result }),
      ...(warnings.length ? { warnings } : {}),
      ...(task ? { nextAction: nextAction(task, root) } : {})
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
    parsed,
    args,
    id: args[2],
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

const loadRequiredTask = ({ root, state, id }) => {
  const task = loadTask(root, id, state);
  if (!task) throw new Error(`Unknown task: ${id}`);
  return task;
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

const nextTask = (context) => {
  const task = loadRequiredTask(context);
  context.emit({ id: task.id, phase: task.phase, gate: task.gate, status: task.status }, task);
};

const readyTask = (context) => {
  const task = loadRequiredTask(context);
  context.emit({ id: context.id, ...readyTaskItems(task) }, task);
};

const createFeature = ({ root, state, parsed, id, emit }) => {
  if (loadFeature(root, id, state)) throw new Error(`Feature already exists: ${id}`);
  emit(saveFeature(root, { schemaVersion: FEATURE_SCHEMA_VERSION, id, integrationBranch: option(parsed, "--branch"), tasks: [] }, state));
};

const linkFeature = ({ root, state, parsed, args, id, now, persist, respond }) => {
  const taskId = args[3];
  const feature = loadFeature(root, id, state);
  const task = state.tasks[taskId];
  const link = { featureId: id, taskId, dependsOn: splitCsv(option(parsed, "--depends-on")) ?? [] };
  linkFeatureTask(feature, task, () => listFeatures(root, state), link, now());
  saveFeature(root, feature, state);
  persist([task]);
  respond(task, { feature });
};

const createTaskCommand = ({ root, state, parsed, id, now, persist, respond }) => {
  const featureId = option(parsed, "--feature");
  const feature = featureId ? loadFeature(root, featureId, state) : undefined;
  loadTask(root, id, state); // an unreadable archived record is reported before the duplicate-id check, as before
  const { task, acknowledged } = createTask(state, {
    id,
    title: option(parsed, "--title"),
    type: option(parsed, "--type"),
    language: option(parsed, "--language"),
    risk: option(parsed, "--risk"),
    areas: splitCsv(option(parsed, "--area")),
    featureId,
    featureExists: featureId ? Boolean(feature) : undefined,
    baseCommit: option(parsed, "--base-commit") ?? headCommit(root),
    switchFrom: splitCsv(option(parsed, "--switch-from"))
  }, now());
  if (feature) {
    feature.tasks.push({ id, dependsOn: splitCsv(option(parsed, "--depends-on")) ?? [] });
    saveFeature(root, feature, state);
  }
  persist([task, ...acknowledged]);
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
  const from = state.tasks[id]?.phase;
  const target = option(parsed, "--to");
  if (target === PHASE.DONE) requireFeaturePrerequisites(state.tasks[id]);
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
  requireFeaturePrerequisites(state.tasks[id]);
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
  const successor = state.tasks[task.successorTaskId];
  persist([task, successor]);
  respond(task, { successor });
};

const reopenCommand = ({ state, parsed, id, persist, respond }) => {
  const task = reopenTask(state, id, option(parsed, "--to"), option(parsed, "--reason"), option(parsed, "--source"));
  persist([task]);
  respond(task);
};

const statusCommand = ({ root, state, parsed, id, now, persist, respond }) => {
  const task = setTaskStatus(state, id, {
    status: option(parsed, "--status"),
    mode: option(parsed, "--mode"),
    reason: option(parsed, "--reason"),
    source: option(parsed, "--source"),
    root
  }, now());
  persist([task]);
  respond(task);
};

const itemCommand = ({ state, parsed, args, id, now, persist, respond }) => {
  const input = {
    status: option(parsed, "--status"),
    label: option(parsed, "--label"),
    dependsOn: splitCsv(option(parsed, "--depends-on")),
    ownedPaths: splitCsv(option(parsed, "--owns"))
  };
  const task = setItem(state.tasks[id], args[3], input, now());
  persist([task]);
  respond(task);
};

const decisionCommand = ({ state, parsed, args, id, now, persist, respond }) => {
  const input = { status: option(parsed, "--status"), label: option(parsed, "--label"), resolution: option(parsed, "--resolution") };
  const task = setDecision(state.tasks[id], args[3], input, now());
  persist([task]);
  respond(task);
};

const evidenceCommand = ({ state, parsed, id, now, persist, respond }) => {
  const task = addEvidence(state.tasks[id], {
    kind: option(parsed, "--kind"),
    result: option(parsed, "--result"),
    gate: option(parsed, "--gate"),
    area: option(parsed, "--area"),
    source: option(parsed, "--source") ?? LOCAL_EVIDENCE_SOURCE,
    detail: option(parsed, "--detail")
  }, now());
  persist([task]);
  respond(task);
};

const recordLessonCommand = ({ state, parsed, args, id, persist, respond }) => {
  const lessonId = args[3];
  const task = state.tasks[id];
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
  const task = state.tasks[id];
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
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.NEXT)]: { schema: { minPositionals: 3 }, lock: true, run: nextTask },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.READY)]: { schema: { minPositionals: 3 }, lock: true, run: readyTask },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.CREATE)]: {
    schema: {
      minPositionals: 3,
      valueOptions: ["--title", "--type", "--language", "--risk", "--area", "--switch-from", "--feature", "--depends-on", "--base-commit"],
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
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.STATUS)]: {
    schema: { minPositionals: 3, valueOptions: ["--status", "--mode", "--reason", "--source"], requiredOptions: ["--status"] },
    lock: true,
    run: statusCommand
  },
  [commandKey(CLI_GROUP.TASK, CLI_ACTION.ITEM)]: {
    schema: { minPositionals: 4, valueOptions: ["--status", "--label", "--depends-on", "--owns"], requiredOptions: ["--status"] },
    lock: true,
    run: itemCommand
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
    run: decisionCommand
  },
  [commandKey(CLI_GROUP.EVIDENCE, CLI_ACTION.ADD)]: {
    schema: {
      minPositionals: 3,
      valueOptions: ["--kind", "--result", "--gate", "--area", "--source", "--detail"],
      requiredOptions: ["--kind", "--result"]
    },
    lock: true,
    run: evidenceCommand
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
  }
};
