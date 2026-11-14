#!/usr/bin/env node
/**
 * AI-DLC lifecycle CLI. Parses argv, dispatches to the canonical state module,
 * and emits the JSON result with the nextAction for the lead.
 */
import { acquireStateLock, approveAndAdvance, closeTask, failEntry, handoffTask, listTaskSummaries, loadMemoryRegistry, loadState, loadTask, migrateState, nextAction, option, parseArguments, promoteAgenticMemory, rebuildLessonIndex, recordLesson, recordNoLessons, renderViews, reopenTask, retireAgenticMemory, rootOption, saveState, searchLessons, supersedeTask, transitionTask, validateArguments } from "./lib/runtime.mjs";
import { readLiveLease } from "./lib/loop-lease.mjs";
import { listFeatures, loadFeature, readyFeatureTasks, saveFeature } from "./lib/feature-store.mjs";
import { addEvidence, assertFeaturePrerequisites, createTask, linkFeatureTask, readyTaskItems, recordTaskCommit, setDecision, setItem, setTaskStatus, splitCsv } from "./lib/store.mjs";
import { headCommit } from "./lib/repo-head.mjs";
import { requireLocalAuthority } from "./lib/authority.mjs";
import { CLI_ACTION, CLI_GROUP, DEFAULT_LESSON_PROMOTION, DIAGNOSTIC_CODE, EVIDENCE_KIND, EVIDENCE_RESULT, PHASE, TASK_COMMIT_FIELD, TRANSITION_MODE } from "./lib/constants/index.mjs";

try {
requireLocalAuthority();
const raw = process.argv.slice(2);
const valueOptions = ["--root", "--status", "--limit", "--cursor", "--query", "--title", "--type", "--language", "--risk", "--area", "--mode", "--reason", "--source", "--to", "--kind", "--successor", "--label", "--resolution", "--result", "--gate", "--detail", "--summary", "--prevention", "--example", "--promotion", "--guidance", "--phase", "--priority", "--source-task", "--source-lesson", "--approved-by", "--switch-from", "--feature", "--depends-on", "--branch", "--owns", "--base-commit", "--final-commit"];
const parsed = parseArguments(raw, { valueOptions, booleanOptions: ["--include-archive"] });
const args = parsed.positionals;
const [group, action, rawId] = args;
const id = rawId;
const schemas = {
  "state migrate": { minPositionals: 2 },
  "task show": { minPositionals: 2, maxPositionals: 3, valueOptions: ["--status", "--limit", "--cursor"], booleanOptions: ["--include-archive"] },
  "task list": { minPositionals: 2, valueOptions: ["--status", "--limit", "--cursor"], booleanOptions: ["--include-archive"] },
  "task find": { minPositionals: 2, valueOptions: ["--query", "--status", "--limit", "--cursor"], booleanOptions: ["--include-archive"], requiredOptions: ["--query"] },
  "task next": { minPositionals: 3 },
  "task ready": { minPositionals: 3 },
  "task create": { minPositionals: 3, valueOptions: ["--title", "--type", "--language", "--risk", "--area", "--switch-from", "--feature", "--depends-on", "--base-commit"], requiredOptions: ["--title"] },
  "task transition": { minPositionals: 3, valueOptions: ["--mode", "--reason", "--source", "--to", "--final-commit"], requiredOptions: ["--mode", "--reason", "--source", "--to"], usage: "task transition requires --mode audited, --reason, --source, and --to" },
  "task archive": { minPositionals: 3, valueOptions: ["--reason", "--source", "--final-commit"], requiredOptions: ["--reason", "--source"] },
  "task handoff": { minPositionals: 3, valueOptions: ["--kind", "--reason", "--source"], requiredOptions: ["--kind", "--reason", "--source"] },
  "task close": { minPositionals: 3, valueOptions: ["--reason", "--source"], requiredOptions: ["--reason", "--source"] },
  "task supersede": { minPositionals: 3, valueOptions: ["--successor", "--reason", "--source"], requiredOptions: ["--successor", "--reason", "--source"] },
  "task reopen": { minPositionals: 3, valueOptions: ["--to", "--reason", "--source"], requiredOptions: ["--to", "--reason", "--source"] },
  "task status": { minPositionals: 3, valueOptions: ["--status", "--mode", "--reason", "--source"], requiredOptions: ["--status"] },
  "task item": { minPositionals: 4, valueOptions: ["--status", "--label", "--depends-on", "--owns"], requiredOptions: ["--status"] },
  "feature create": { minPositionals: 3, valueOptions: ["--branch"], requiredOptions: ["--branch"] },
  "feature show": { minPositionals: 3 },
  "feature ready": { minPositionals: 3 },
  "feature link": { minPositionals: 4, valueOptions: ["--depends-on"] },
  "decision set": { minPositionals: 4, valueOptions: ["--status", "--label", "--resolution"], requiredOptions: ["--status"] },
  "evidence add": { minPositionals: 3, valueOptions: ["--kind", "--result", "--gate", "--area", "--source", "--detail"], requiredOptions: ["--kind", "--result"] },
  "lesson record": { minPositionals: 4, valueOptions: ["--area", "--summary", "--prevention", "--example", "--promotion", "--source"] },
  "lesson none": { minPositionals: 3, valueOptions: ["--reason", "--source"], requiredOptions: ["--reason", "--source"] },
  "lesson rebuild": { minPositionals: 2 },
  "lesson search": { minPositionals: 2, valueOptions: ["--query", "--area", "--limit"] },
  "memory list": { minPositionals: 2 },
  "memory promote": { minPositionals: 3, valueOptions: ["--summary", "--guidance", "--area", "--phase", "--priority", "--source-task", "--source-lesson", "--approved-by"], requiredOptions: ["--summary", "--guidance", "--source-task", "--source-lesson", "--approved-by"] },
  "memory retire": { minPositionals: 3, valueOptions: ["--reason", "--approved-by"], requiredOptions: ["--reason", "--approved-by"] },
  "gate approve": { minPositionals: 3, valueOptions: ["--gate", "--source"], requiredOptions: ["--gate", "--source"] }
};
/** Evidence source recorded by the local CLI when `evidence add` gets no --source. */
const LOCAL_EVIDENCE_SOURCE = "local Node.js script";
const usage = "Usage: state.mjs state migrate | task create|show|list|find|next|ready|status|item|transition|archive|handoff|close|supersede|reopen | feature create|show|ready|link | decision set | evidence add | lesson record|none|search|rebuild | memory list|promote|retire | gate approve";
const schema = schemas[`${group ?? ""} ${action ?? ""}`];
if (!schema) throw new Error(usage);
validateArguments(parsed, { ...schema, maxPositionals: schema.maxPositionals ?? schema.minPositionals, usage: schema.usage ?? usage });
const root = rootOption(parsed);
const releaseStateLock = acquireStateLock(root);
let released = false;
const releaseOnce = () => { if (!released) { releaseStateLock(); released = true; } };
process.once("exit", releaseOnce);
try {
const state = loadState(root);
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
  limit: numberOption("--limit", 20),
  cursor: numberOption("--cursor", 0)
});
const warnings = [];
const recordFinalCommit = (task) => { const sha = option(parsed, "--final-commit") ?? headCommit(root); if (sha !== undefined) recordTaskCommit(task, TASK_COMMIT_FIELD.FINALCOMMIT, sha); };
const derivedStep = (code, hint, step) => { try { step(); } catch (error) { warnings.push({ code, message: error instanceof Error ? error.message : String(error), hint }); } };
const persist = (tasks, rebuildLessons = false) => {
  const archived = saveState(root, state);
  if (rebuildLessons || archived.length) derivedStep(DIAGNOSTIC_CODE.LESSON_INDEX_STALE, "restore the damaged archive record from git history, then run state.mjs lesson rebuild", () => rebuildLessonIndex(root, state));
  derivedStep(DIAGNOSTIC_CODE.RENDER_FAILED, "fix the reported path, then run render.mjs <task-id>", () => renderViews(root, state, tasks.filter(Boolean)));
};
const emit = (result, task) => console.log(JSON.stringify({ ok: true, ...(result === undefined ? {} : { result }), ...(warnings.length ? { warnings } : {}), ...(task ? { nextAction: nextAction(task, root) } : {}) }, null, 2));
const respond = (task, result = {}) => emit({ task, ...result }, task);
const requireFeaturePrerequisites = (task) => {
  const feature = task?.featureId ? loadFeature(root, task.featureId, state) : undefined;
  assertFeaturePrerequisites(state, task, feature);
};

if (group === CLI_GROUP.STATE && action === CLI_ACTION.MIGRATE) {
  emit(migrateState(root, state));
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.SHOW) {
  if (id) { const shown = loadTask(root, id, state) ?? null; emit(shown, shown ?? undefined); }
  else emit(listTaskSummaries(state, summaryOptions()));
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.LIST) {
  emit(listTaskSummaries(state, summaryOptions()));
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.FIND) {
  const query = option(parsed, "--query");
  if (!query) throw new Error("task find requires --query");
  emit(listTaskSummaries(state, summaryOptions(query)));
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.NEXT) {
  const task = loadTask(root, id, state);
  if (!task) throw new Error(`Unknown task: ${id}`);
  emit({ id: task.id, phase: task.phase, gate: task.gate, status: task.status }, task);
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.READY) {
  const task = loadTask(root, id, state);
  if (!task) throw new Error(`Unknown task: ${id}`);
  emit({ id, ...readyTaskItems(task) }, task);
} else if (group === CLI_GROUP.FEATURE && action === CLI_ACTION.CREATE) {
  if (loadFeature(root, id, state)) throw new Error(`Feature already exists: ${id}`);
  emit(saveFeature(root, { schemaVersion: 1, id, integrationBranch: option(parsed, "--branch"), tasks: [] }, state));
} else if (group === CLI_GROUP.FEATURE && action === CLI_ACTION.SHOW) {
  const feature = loadFeature(root, id, state);
  if (!feature) throw new Error(`Unknown feature: ${id}`);
  emit(feature);
} else if (group === CLI_GROUP.FEATURE && action === CLI_ACTION.READY) {
  const feature = loadFeature(root, id, state);
  if (!feature) throw new Error(`Unknown feature: ${id}`);
  emit(readyFeatureTasks(feature, state));
} else if (group === CLI_GROUP.FEATURE && action === CLI_ACTION.LINK) {
  const taskId = args[3];
  const feature = loadFeature(root, id, state);
  const task = state.tasks[taskId];
  const link = { featureId: id, taskId, dependsOn: splitCsv(option(parsed, "--depends-on")) ?? [] };
  linkFeatureTask(feature, task, () => listFeatures(root, state), link, now());
  saveFeature(root, feature, state);
  persist([task]); respond(task, { feature });
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.CREATE) {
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
  persist([task, ...acknowledged]); respond(task);
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.TRANSITION) {
  const mode = option(parsed, "--mode"); const reason = option(parsed, "--reason"); const source = option(parsed, "--source");
  if (mode !== TRANSITION_MODE.AUDITED || !reason?.trim() || !source?.trim()) throw new Error("task transition requires --mode audited, --reason, and --source");
  const from = state.tasks[id]?.phase; const target = option(parsed, "--to"); if (target === PHASE.DONE) requireFeaturePrerequisites(state.tasks[id]);
  if (target !== PHASE.DONE && option(parsed, "--final-commit") !== undefined) throw new Error("--final-commit is only accepted with --to done");
  const task = transitionTask(state, id, target);
  if (target === PHASE.DONE) recordFinalCommit(task);
  task.evidence.push({ kind: EVIDENCE_KIND.DIAGNOSTIC, result: EVIDENCE_RESULT.PASS, source, detail: `Audited transition ${from} → ${target}: ${reason}`, recordedAt: now() });
  persist([task]); respond(task);
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.ARCHIVE) {
  const reason = option(parsed, "--reason"); const source = option(parsed, "--source");
  if (!reason?.trim() || !source?.trim()) throw new Error("task archive requires --reason and --source");
  requireFeaturePrerequisites(state.tasks[id]); const task = transitionTask(state, id, PHASE.DONE); recordFinalCommit(task);
  task.evidence.push({ kind: EVIDENCE_KIND.DIAGNOSTIC, result: EVIDENCE_RESULT.PASS, source, detail: `Archive to done: ${reason}`, recordedAt: now() });
  persist([task], true); respond(task);
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.HANDOFF) {
  const task = handoffTask(state, id, option(parsed, "--kind"), option(parsed, "--reason"), option(parsed, "--source"));
  persist([task]); respond(task);
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.CLOSE) {
  const task = closeTask(state, id, option(parsed, "--reason"), option(parsed, "--source"));
  persist([task]); respond(task);
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.SUPERSEDE) {
  const task = supersedeTask(state, id, option(parsed, "--successor"), option(parsed, "--reason"), option(parsed, "--source")); const successor = state.tasks[task.successorTaskId];
  persist([task, successor]); respond(task, { successor });
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.REOPEN) {
  const task = reopenTask(state, id, option(parsed, "--to"), option(parsed, "--reason"), option(parsed, "--source"));
  persist([task]); respond(task);
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.STATUS) {
  const task = setTaskStatus(state, id, {
    status: option(parsed, "--status"),
    mode: option(parsed, "--mode"),
    reason: option(parsed, "--reason"),
    source: option(parsed, "--source"),
    root
  }, now());
  persist([task]); respond(task);
} else if (group === CLI_GROUP.TASK && action === CLI_ACTION.ITEM) {
  const input = {
    status: option(parsed, "--status"),
    label: option(parsed, "--label"),
    dependsOn: splitCsv(option(parsed, "--depends-on")),
    ownedPaths: splitCsv(option(parsed, "--owns"))
  };
  const task = setItem(state.tasks[id], args[3], input, now());
  persist([task]); respond(task);
} else if (group === CLI_GROUP.DECISION && action === CLI_ACTION.SET) {
  const input = { status: option(parsed, "--status"), label: option(parsed, "--label"), resolution: option(parsed, "--resolution") };
  const task = setDecision(state.tasks[id], args[3], input, now());
  persist([task]); respond(task);
} else if (group === CLI_GROUP.EVIDENCE && action === CLI_ACTION.ADD) {
  const task = addEvidence(state.tasks[id], {
    kind: option(parsed, "--kind"),
    result: option(parsed, "--result"),
    gate: option(parsed, "--gate"),
    area: option(parsed, "--area"),
    source: option(parsed, "--source") ?? LOCAL_EVIDENCE_SOURCE,
    detail: option(parsed, "--detail")
  }, now());
  persist([task]); respond(task);
} else if (group === CLI_GROUP.LESSON && action === CLI_ACTION.RECORD) {
  const lessonId = args[3]; const task = state.tasks[id];
  if (!task || !lessonId) throw new Error("lesson record requires active task id and lesson id");
  const source = option(parsed, "--source");
  const lesson = recordLesson(task, { id: lessonId, areas: (option(parsed, "--area") ?? task.areas.join(",")).split(",").map((item) => item.trim()).filter(Boolean), summary: option(parsed, "--summary"), prevention: option(parsed, "--prevention"), example: option(parsed, "--example"), promotion: option(parsed, "--promotion") ?? DEFAULT_LESSON_PROMOTION, source });
  persist([task], true); respond(task, { lesson });
} else if (group === CLI_GROUP.LESSON && action === CLI_ACTION.NONE) {
  const task = state.tasks[id]; if (!task) throw new Error("lesson none requires active task id");
  recordNoLessons(task, option(parsed, "--reason"), option(parsed, "--source")); persist([task], true); respond(task, { lessonDisposition: task.lessonDisposition });
} else if (group === CLI_GROUP.LESSON && action === CLI_ACTION.REBUILD) {
  emit(rebuildLessonIndex(root, state));
} else if (group === CLI_GROUP.LESSON && action === CLI_ACTION.SEARCH) {
  emit(searchLessons(root, state, option(parsed, "--query") ?? "", (option(parsed, "--area") ?? "").split(",").map((item) => item.trim()).filter(Boolean), numberOption("--limit", 5)));
} else if (group === CLI_GROUP.MEMORY && action === CLI_ACTION.LIST) {
  emit(loadMemoryRegistry(root));
} else if (group === CLI_GROUP.MEMORY && action === CLI_ACTION.PROMOTE) {
  const entry = promoteAgenticMemory(root, {
    id: args[2], summary: option(parsed, "--summary"), guidance: option(parsed, "--guidance"),
    areas: (option(parsed, "--area") ?? "*").split(",").map((item) => item.trim()).filter(Boolean),
    phases: (option(parsed, "--phase") ?? "*").split(",").map((item) => item.trim()).filter(Boolean),
    priority: numberOption("--priority", 50), sourceTaskId: option(parsed, "--source-task"), sourceLessonId: option(parsed, "--source-lesson"), approvedBy: option(parsed, "--approved-by"), approvedAt: now()
  });
  emit(entry);
} else if (group === CLI_GROUP.MEMORY && action === CLI_ACTION.RETIRE) {
  const entry = retireAgenticMemory(root, args[2], option(parsed, "--reason"), option(parsed, "--approved-by"));
  emit(entry);
} else if (group === CLI_GROUP.GATE && action === CLI_ACTION.APPROVE) {
  const gate = option(parsed, "--gate"); const source = option(parsed, "--source");
  if (!id || !gate || !source) throw new Error("gate approve requires active task id, --gate, and explicit --source");
  const runner = readLiveLease(root, id);
  if (runner) throw new Error(`Gate approval is unavailable while loop runner owns ${id}; wait for the runner to stop at the human gate (task lease held by pid ${runner.pid}${runner.host ? ` on ${runner.host}` : ""}${runner.activity ? `, activity ${runner.activity}` : ""}${runner.expiresAt ? `, expires ${runner.expiresAt}` : ""}; inspect: node .agents/aidlc/scripts/loop-entry.mjs leases ${id})`);
  const outcome = approveAndAdvance(root, state, id, gate, source); persist([outcome.task]); emit({ task: outcome.task, idempotent: outcome.idempotent }, outcome.task);
} else {
  throw new Error(usage);
}
} finally {
  process.off("exit", releaseOnce);
  releaseOnce();
}
} catch (error) { failEntry(error); }
