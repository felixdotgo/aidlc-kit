/**
 * Responsibility: task mutations (create, status, items, decisions, evidence, commits, feature links) as pure rules over
 * in-memory state. Persistence, argument parsing and git lookups stay in the wrappers.
 */
import {
  ARTIFACTS, DECISION_STATUSES, DIAGNOSTIC_LEVEL, EVIDENCE_KIND, EVIDENCE_KINDS, EVIDENCE_RESULT, EVIDENCE_RESULTS, GATE, ITEM_STATUS,
  ITEM_STATUSES, LANGUAGE, NEXT_ACTION, PHASE, RISK_LEVEL, TASK_COMMIT_FIELD, TASK_COMMIT_FIELDS, TASK_STATUS, TASK_TRACK, TASK_TYPE,
  TRANSITION_MODE, VERIFICATION_EVIDENCE_KINDS
} from "../constants/index.mjs";
import { checkGate } from "./gates.mjs";
import { readyTaskItems } from "./items.mjs";
import { nextAction } from "./next-action.mjs";
import { COMMIT_PATTERN, ownEntry, setOwnEntry, terminal, text } from "./shared.mjs";
import { isSmallTrack, smallTrackCreationBlockers, smallTrackIneligibility } from "./small-change.mjs";

/** Title used when a requirement reduces to nothing usable. */
const FALLBACK_TITLE = "Loop task";
/** Default maximum title length. */
const TITLE_LIMIT = 100;
const LEADING_MARKDOWN_MARKER = /^(?:#{1,6}(?:\s+|$)|[-*+]\s+|\d+[.)]\s+|>\s*)/;
const INLINE_MARKDOWN_MARKERS = /(\*\*|`)/g;
const MARKER_RESIDUE = /^[\s*_-]+$/;

/** Normalize a requirement's first non-empty line into a single-line task title:
 * strips a leading markdown marker (heading/list/quote) and bold/code markers, then
 * cuts at the last word boundary at or below `limit` characters. Never throws and
 * never rejects: empty input, or text reduced to marker residue (only whitespace,
 * `*`, `-`, `_` — e.g. a horizontal rule like `***`), falls back to "Loop task". */
export const normalizeTitle = (text, limit = TITLE_LIMIT) => {
  const line = typeof text === "string"
    ? text.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => entry.length > 0) ?? ""
    : "";
  const cleaned = line
    .replace(LEADING_MARKDOWN_MARKER, "")
    .replace(INLINE_MARKDOWN_MARKERS, "")
    .trim();
  if (!cleaned || MARKER_RESIDUE.test(cleaned)) return FALLBACK_TITLE;
  if (cleaned.length <= limit) return cleaned;
  const cut = cleaned.slice(0, limit);
  const boundary = cut.lastIndexOf(" ");
  return boundary > 0 ? cut.slice(0, boundary) : cut;
};

/** Record a git SHA on a task. Wrappers resolve the SHA (lib/repo-head.mjs); this function never runs git. */
export const recordTaskCommit = (task, field, sha) => {
  if (!task || typeof task !== "object") throw new Error("recordTaskCommit requires a task");
  if (!TASK_COMMIT_FIELDS.includes(field)) throw new Error(`Unknown task commit field: ${field}`);
  if (typeof sha !== "string" || !COMMIT_PATTERN.test(sha)) {
    throw new Error(`Invalid ${field}: expected a lowercase hex git SHA (7-64 chars)`);
  }
  task[field] = sha;
  task.updatedAt = new Date().toISOString();
  return task;
};

/* Task mutations: pure business rules shared by the local CLI, the fleet CLI and the fleet runner.
 * They take in-memory state/tasks and plain input objects, mutate in place, and throw Error with the CLI message texts.
 * Persistence, argument parsing and git lookups stay in the wrappers; the clock is the `recordedAt` parameter. */
const DEFAULT_TASK_AREA = "root";
const DEFAULT_TASK_BRANCH = "—";
const SETTABLE_TASK_STATUSES = Object.freeze([TASK_STATUS.ACTIVE, TASK_STATUS.BLOCKED_ON_USER, TASK_STATUS.PAUSED]);
const ADDABLE_EVIDENCE_KINDS = Object.freeze(EVIDENCE_KINDS.filter((kind) => kind !== EVIDENCE_KIND.APPROVAL));
const taskArtifactPath = (id, name) => `.agents/data/tasks/${id}/${name}.md`;
const auditedInput = (input) => input.mode === TRANSITION_MODE.AUDITED && text(input.reason?.trim()) && text(input.source?.trim());
const diagnosticEvidence = (source, detail, recordedAt) => ({ kind: EVIDENCE_KIND.DIAGNOSTIC, result: EVIDENCE_RESULT.PASS, source, detail, recordedAt });

/** Split a comma-separated option into trimmed non-empty entries; `undefined` stays `undefined`. */
export const splitCsv = (value) => value === undefined ? undefined : value.split(",").map((entry) => entry.trim()).filter(Boolean);

/** Validate `--switch-from` tokens (case-insensitive) against the actionable tasks; returns the canonical ids, de-duplicated. */
export const acknowledgeSwitch = (state, tokens = []) => {
  const actionable = Object.values(state.tasks)
    .filter((existing) => nextAction(existing).classification === NEXT_ACTION.RUN_PHASE)
    .map((existing) => existing.id)
    .sort();
  const actionableByLowercase = new Map(actionable.map((existing) => [existing.toLowerCase(), existing]));
  const acknowledgedTokens = [...new Set(tokens.map((item) => item.trim()).filter(Boolean))];
  const unknown = acknowledgedTokens.filter((token) => !actionableByLowercase.has(token.toLowerCase()));
  if (unknown.length) throw new Error(`--switch-from must name only actionable task(s); not actionable: ${unknown.join(", ")}`);
  return [...new Set(acknowledgedTokens.map((token) => actionableByLowercase.get(token.toLowerCase())))];
};

/** Create a task in `state`: normalises the title, rejects duplicate and case-colliding ids, validates the switch acknowledgement.
 * input: id, title, type, language, risk, areas[], featureId, featureExists (false rejects; may be a function, called only after the id and switch checks),
 * baseCommit, switchFrom[], small (true requests the small track; `root` is the project root its eligibility is read from).
 * Returns { task, acknowledged } where `acknowledged` are the prior tasks that received the resume diagnostic. */
export const createTask = (state, input, recordedAt = new Date().toISOString()) => {
  const { id, featureId } = input;
  if (!id || !input.title) throw new Error("task create requires <task-id> and --title");
  const title = normalizeTitle(input.title);
  if (ownEntry(state.tasks, id) || ownEntry(state.archive, id)) throw new Error(`Task already exists: ${id}; use task next ${id} to resume it`);
  const collision = [...Object.keys(state.tasks), ...Object.keys(state.archive ?? {})].find((existing) => existing.toLowerCase() === id.toLowerCase());
  if (collision) throw new Error(`Task id collides case-insensitively with existing task: ${collision}`);
  const acknowledgedIds = acknowledgeSwitch(state, input.switchFrom);
  const featureExists = typeof input.featureExists === "function" ? input.featureExists() : input.featureExists;
  if (featureId && featureExists === false) throw new Error(`Unknown feature: ${featureId}`);
  const risk = input.risk ?? RISK_LEVEL.NORMAL;
  if (input.small === true) assertSmallTrackAllowed(input.root, risk, input.baseCommit);
  const task = {
    id,
    title,
    ...(featureId ? { featureId } : {}),
    type: input.type ?? TASK_TYPE.INFRA,
    phase: PHASE.CLARIFY,
    gate: GATE.G0_CONFIRM,
    status: TASK_STATUS.ACTIVE,
    language: input.language === LANGUAGE.EN ? LANGUAGE.EN : LANGUAGE.VI,
    risk,
    ...(input.small === true ? { track: TASK_TRACK.SMALL } : {}),
    areas: input.areas ?? [DEFAULT_TASK_AREA],
    branch: DEFAULT_TASK_BRANCH,
    artifacts: Object.fromEntries(ARTIFACTS.map((name) => [name, taskArtifactPath(id, name)])),
    decisions: [],
    tasks: [],
    evidence: [],
    createdAt: recordedAt,
    updatedAt: recordedAt
  };
  if (input.baseCommit !== undefined) recordTaskCommit(task, TASK_COMMIT_FIELD.BASECOMMIT, input.baseCommit);
  const acknowledged = acknowledgedIds.map((ack) => ownEntry(state.tasks, ack));
  for (const prior of acknowledged) {
    const detail = `Switch acknowledged: created ${id} while ${prior.id} was actionable; ${prior.id} keeps its state — resume with task next ${prior.id}`;
    prior.evidence.push(diagnosticEvidence(`task create ${id}`, detail, recordedAt));
    prior.updatedAt = recordedAt;
  }
  setOwnEntry(state.tasks, id, task);
  return { task, acknowledged };
};

/** Refuse `task create --small` with every unmet condition; the git checks run only for a small-track request. */
const assertSmallTrackAllowed = (root, risk, baseCommit) => {
  const reasons = [...smallTrackIneligibility(root, risk), ...smallTrackCreationBlockers(root, baseCommit)];
  if (reasons.length) throw new Error(`task create --small is not allowed: ${reasons.join("; ")}`);
};

/** Move a small-track task to the standard track (separate Confirm requirements and Approve plan); only while in clarify.
 * Records a diagnostic evidence entry; a task already on the standard track is returned unchanged. */
export const setTaskTrackStandard = (state, id, source, recordedAt = new Date().toISOString()) => {
  const task = ownEntry(state.tasks, id);
  if (!task || terminal(task) || task.handoff) throw new Error(`task track requires an active task without a handoff: ${id}`);
  if (!isSmallTrack(task)) return task;
  if (task.phase !== PHASE.CLARIFY) throw new Error(`task track --standard is allowed only in ${PHASE.CLARIFY}; ${id} is in ${task.phase}`);
  delete task.track;
  task.evidence.push(diagnosticEvidence(source, `Converted to the ${TASK_TRACK.STANDARD} track`, recordedAt));
  task.updatedAt = recordedAt;
  return task;
};

/** Set an active task's status (active | blocked_on_user | paused) with the audit, gate and pause rules.
 * input: status, mode, reason, source, root (project root for the gate check). Returns the task. */
export const setTaskStatus = (state, id, input, recordedAt = new Date().toISOString()) => {
  const task = ownEntry(state.tasks, id);
  const { status } = input;
  if (!task || !SETTABLE_TASK_STATUSES.includes(status)) {
    throw new Error(
      "task status requires an active task id and --status active|blocked_on_user|paused; "
      + "finishing a task uses task transition --to done or task archive"
    );
  }
  const leavingGateWait = task.status === TASK_STATUS.BLOCKED_ON_USER && status !== TASK_STATUS.BLOCKED_ON_USER;
  const recoveringGatelessWrap = leavingGateWait && task.phase === PHASE.WRAP && task.gate === GATE.NONE && status === TASK_STATUS.ACTIVE;
  if (leavingGateWait && !recoveringGatelessWrap) {
    if (!auditedInput(input)) {
      throw new Error("Cancelling a human-gate wait requires --mode audited, --reason, and --source (e.g. the user's rejection message)");
    }
    task.evidence.push(diagnosticEvidence(input.source, `Cancelled gate wait at ${task.gate}: ${input.reason}`, recordedAt));
  }
  if (status === TASK_STATUS.PAUSED && task.status === TASK_STATUS.ACTIVE) {
    if (!auditedInput(input)) throw new Error("Pausing an active task requires --mode audited, --reason, and --source");
    task.evidence.push(diagnosticEvidence(input.source, `Paused while active: ${input.reason}`, recordedAt));
  }
  if (status === TASK_STATUS.BLOCKED_ON_USER) {
    if (task.gate === GATE.NONE) throw new Error("Phase wrap has no human gate; continue wrap and finish with task transition --to done or task archive");
    const errors = checkGate(input.root, state, id, task.gate).filter((item) => item.level === DIAGNOSTIC_LEVEL.ERROR);
    if (errors.length) throw new Error(`Gate is not ready: ${errors.map((item) => `${item.code}: ${item.message}`).join("; ")}`);
  }
  if (leavingGateWait) delete task.legacyG2Wait;
  task.status = status;
  task.updatedAt = recordedAt;
  return task;
};

const ENTRY_ID_DISALLOWED_RUN = /[^A-Za-z0-9._-]+/g;
const ENTRY_ID_LEADING_NON_ALPHANUMERIC = /^[^A-Za-z0-9]+/;
const ENTRY_ID_SEPARATOR = "-";
const ENTRY_ID_MAX_LENGTH = 128;

/**
 * Normalize an item or decision id supplied by an agent into the canonical id shape instead of rejecting it:
 * every run of characters outside `[A-Za-z0-9._-]` becomes one `-`, leading non-alphanumerics are dropped and the
 * result is cut at 128 characters (`1: setup db` becomes `1-setup-db`). A canonical id is returned unchanged;
 * a value with nothing usable gives an empty string, which callers reject as a missing id.
 */
export const normalizeEntryId = (value) => typeof value === "string"
  ? value.replace(ENTRY_ID_DISALLOWED_RUN, ENTRY_ID_SEPARATOR).replace(ENTRY_ID_LEADING_NON_ALPHANUMERIC, "").slice(0, ENTRY_ID_MAX_LENGTH)
  : "";

/**
 * The id under which `value` is stored in `entries`: the exact id when an entry already has it (records written before
 * normalization keep working), otherwise the normalized id.
 */
export const resolveEntryId = (entries, value) => entries.some((entry) => entry.id === value) ? value : normalizeEntryId(value);

/** Create or update an execution item. input: status, label, dependsOn[], ownedPaths[], requires[] (worker tags;
 * undefined leaves an existing field unchanged, an empty list clears it). The item id and every dependency are
 * normalized (see `normalizeEntryId`), so an id is never rejected for its characters. */
export const setItem = (task, rawItemId, input, recordedAt = new Date().toISOString()) => {
  const { status, label, ownedPaths, requires } = input;
  const itemId = task && rawItemId ? resolveEntryId(task.tasks, rawItemId) : rawItemId;
  if (!task || !itemId || !ITEM_STATUSES.includes(status)) throw new Error("task item requires active task id, item id, and valid --status");
  const dependsOn = input.dependsOn?.map((dependency) => resolveEntryId(task.tasks, dependency) || dependency);
  const item = task.tasks.find((entry) => entry.id === itemId);
  if (item) {
    item.status = status;
    if (label !== undefined) item.label = label;
    if (dependsOn) item.dependsOn = dependsOn;
    if (ownedPaths) item.ownedPaths = ownedPaths;
    if (requires) item.requires = requires;
  } else {
    task.tasks.push({
      id: itemId, label: label ?? itemId, status,
      ...(dependsOn ? { dependsOn } : {}), ...(ownedPaths ? { ownedPaths } : {}), ...(requires ? { requires } : {})
    });
  }
  readyTaskItems(task);
  task.updatedAt = recordedAt;
  return task;
};

/** Mark an execution item done with its integration evidence. input: integrationCommit, commitSha, assignmentId.
 * Returns { task, alreadyDone } and leaves the task untouched when the item was already done. */
export const completeItem = (task, itemId, input, recordedAt = new Date().toISOString()) => {
  const item = task.tasks?.find((entry) => entry.id === itemId);
  if (!item) throw new Error(`Unknown canonical item ${itemId}`);
  if (item.status === ITEM_STATUS.DONE) return { task, alreadyDone: true };
  if (!input?.integrationCommit || !input?.commitSha) throw new Error("Missing verified integration commit");
  item.status = ITEM_STATUS.DONE;
  const source = `Git integration ${input.integrationCommit} for ${input.assignmentId}; worker commit ${input.commitSha}`;
  task.evidence.push({ kind: EVIDENCE_KIND.DIAGNOSTIC, result: EVIDENCE_RESULT.PASS, source, recordedAt });
  task.updatedAt = recordedAt;
  return { task, alreadyDone: false };
};

/** Create or update a decision. input: status, label, resolution (undefined leaves an existing field unchanged).
 * The decision id is normalized like an item id (see `normalizeEntryId`). */
export const setDecision = (task, rawDecisionId, input, recordedAt = new Date().toISOString()) => {
  const { status, label, resolution } = input;
  const decisionId = task && rawDecisionId ? resolveEntryId(task.decisions, rawDecisionId) : rawDecisionId;
  if (!task || !decisionId || !DECISION_STATUSES.includes(status)) throw new Error("decision set requires active task id, decision id, and valid --status");
  const current = task.decisions.find((entry) => entry.id === decisionId);
  if (current) {
    current.status = status;
    if (label !== undefined) current.label = label;
    if (resolution !== undefined) current.resolution = resolution;
  } else task.decisions.push({ id: decisionId, label: label ?? decisionId, status, resolution });
  task.updatedAt = recordedAt;
  return task;
};

/** Append non-approval evidence. input: kind, result, gate, area, source, detail (the wrapper supplies the default source). */
export const addEvidence = (task, input, recordedAt = new Date().toISOString()) => {
  const { kind, result, gate, area, source, detail } = input;
  if (!task || !ADDABLE_EVIDENCE_KINDS.includes(kind) || !EVIDENCE_RESULTS.includes(result)) {
    throw new Error("evidence add requires active task id, non-approval --kind, and valid --result; approvals use gate approve");
  }
  if (area && !task.areas.includes(area)) throw new Error(`Evidence area must belong to task.areas: ${area}`);
  if (VERIFICATION_EVIDENCE_KINDS.includes(kind) && task.areas.length > 1 && !area) {
    throw new Error("Test and lint evidence for multi-area tasks requires --area");
  }
  task.evidence.push({ kind, gate, area, result, source, detail, recordedAt });
  task.updatedAt = recordedAt;
  return task;
};

/** Add or update a task's entry (and its prerequisites) in a feature manifest. */
export const upsertFeatureMember = (feature, taskId, dependsOn) => {
  const entry = feature.tasks.find((item) => item.id === taskId);
  if (entry) entry.dependsOn = dependsOn; else feature.tasks.push({ id: taskId, dependsOn });
  return feature;
};

/** Link an active task to a feature. `listFeatures` lazily returns every feature manifest (for the one-feature-per-task rule).
 * input: featureId, taskId (for the error text), dependsOn[]. Mutates the manifest and the task; returns the task. */
export const linkFeatureTask = (feature, task, listFeatures, input, recordedAt = new Date().toISOString()) => {
  if (!feature || !task) throw new Error(`Unknown feature or active task: ${input.featureId}/${input.taskId}`);
  if (task.featureId && task.featureId !== feature.id) throw new Error(`Task belongs to another feature: ${task.id}`);
  const claimedElsewhere = listFeatures().some((other) => other.id !== feature.id && other.tasks.some((entry) => entry.id === task.id));
  if (claimedElsewhere) throw new Error(`Task belongs to another feature: ${task.id}`);
  upsertFeatureMember(feature, task.id, input.dependsOn ?? []);
  task.featureId = feature.id;
  task.updatedAt = recordedAt;
  return task;
};

/** Reject finishing a task whose feature manifest entry is missing or whose prerequisite tasks are not done. */
export const assertFeaturePrerequisites = (state, task, feature) => {
  if (!task) throw new Error("Unknown active task");
  if (!task.featureId) return;
  const member = feature?.tasks.find((entry) => entry.id === task.id);
  if (!member) throw new Error(`Task is missing from feature manifest: ${task.id}`);
  const statusOf = (dependency) => (ownEntry(state.tasks, dependency) ?? ownEntry(state.archive, dependency))?.status;
  const waitingOn = member.dependsOn.filter((dependency) => statusOf(dependency) !== TASK_STATUS.DONE);
  if (waitingOn.length) throw new Error(`Feature prerequisites incomplete for ${task.id}: ${waitingOn.join(", ")}`);
};
